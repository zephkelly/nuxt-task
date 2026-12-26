import { emitHook } from "../runs/hooks";
import { executeTaskRun } from "../runs/executor";
import {
    describeError,
    QueueJobLostError,
    QueuePayloadError,
    SealedQueueJobError,
} from "./errors";
import { getQueueState, loadQueue, queueNames } from "./state";
import type { ClaimedJob } from "./drivers/types";
import type { QueueConfig, QueueDefinition, QueueJob } from "./types";

const POLL_MS = 30_000;
const LEASE_MS = 60_000;
const STOP_MS = 5000;
/** A timer can fire a little before the time the driver's clock is waiting for. */
const TIMER_MARGIN_MS = 10;
const MIN_WAIT_SECONDS = 1;
const MAX_WAIT_SECONDS = 12 * 60 * 60;
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** Pauses between tries at recording how a job ended. Shorter in all than a lease. */
const RECORD_RETRY_MS = [1000, 5000, 15_000];

export interface QueueConsumer {
    /** Looks for work now: in one queue, or in all of them. */
    wake: (name?: string) => void;
    /** Takes no more jobs, and waits a while for the running ones. */
    stop: (timeoutMs?: number) => Promise<void>;
}

/**
 * Delay before the attempt that follows failed attempt `attempt`: 5 to 10
 * seconds after the first, doubling up to 5 minutes. The random half keeps
 * jobs that failed together from retrying together.
 *
 * @param {number} attempt - The attempt that failed, starting at 1
 * @param {() => number} [random] - Source in [0, 1), for tests
 * @returns {number} Milliseconds
 */
export function queueRetryDelayMs(
    attempt: number,
    random: () => number = Math.random
): number {
    const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms) as { unref?: () => void };
        timer.unref?.();
    });
}

function logError(error: unknown, doing: string): void {
    console.error(`[ nuxt-task ] Queues: ${doing} failed:`, error);
}

/**
 * Works through the configured driver's jobs in this process: claims up to
 * each queue's concurrency, runs every attempt as a nuxt-task run named
 * `queue:<name>`, and retries, delays or buries what does not succeed.
 *
 * @param {QueueConfig} config - Driver and settings
 * @returns {QueueConsumer} The consumer, idle until its first `wake()`
 */
export function createQueueConsumer(config: QueueConfig): QueueConsumer {
    const { driver, codec } = config;
    const scope = config.scope ?? "default";
    const pollMs = config.pollMs ?? POLL_MS;
    const leaseMs = config.leaseMs ?? LEASE_MS;
    const { outside } = getQueueState();

    function report(error: unknown, doing: string): void {
        try {
            (config.onError ?? logError)(error, doing);
        } catch {
            logError(error, doing);
        }
    }

    const running = new Map<string, number>();
    const active = new Set<Promise<void>>();
    const woken = new Set<string>();
    let lookAll = false;
    let working = false;
    let work = Promise.resolve();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerAt = Number.POSITIVE_INFINITY;

    /** Looks at every queue again in `ms`, unless that is already due sooner. */
    function lookAgainIn(ms: number): void {
        const wait = Math.min(ms + TIMER_MARGIN_MS, pollMs);
        const at = Date.now() + wait;
        if (stopped || (timer && timerAt <= at)) return;

        if (timer) clearTimeout(timer);
        timerAt = at;
        timer = setTimeout(() => {
            timer = undefined;
            wake();
        }, wait);
        (timer as { unref?: () => void }).unref?.();
    }

    function wake(name?: string): void {
        if (stopped) return;
        if (name === undefined) lookAll = true;
        else woken.add(name);

        if (working) return;
        working = true;
        work = outside(workThrough);
    }

    async function workThrough(): Promise<void> {
        while (!stopped && (lookAll || woken.size > 0)) {
            if (lookAll) {
                lookAll = false;
                await look();
                continue;
            }

            const [name] = woken;
            woken.delete(name!);
            await claim(name!);
        }

        working = false;
    }

    async function look(): Promise<void> {
        const names = queueNames();
        let nextInMs: number | null = null;

        try {
            if (names.length > 0) {
                const found = await driver.look(scope, names);
                nextInMs = found.nextInMs;
                for (const name of found.due) woken.add(name);
            }
        } catch (error) {
            report(error, "looking for jobs");
        }

        lookAgainIn(nextInMs ?? pollMs);
    }

    async function claim(name: string): Promise<void> {
        // Another process on the same database can announce a queue this build does not have.
        if (!queueNames().includes(name)) return;

        try {
            const queue = await loadQueue(name);
            const free = queue.concurrency - (running.get(name) ?? 0);
            // Full: a job that finishes wakes its queue again.
            if (free < 1 || stopped) return;

            const { jobs, nextInMs } = await driver.claim({
                queue: name,
                scope,
                limit: free,
                maxAttempts: queue.maxAttempts,
                leaseMs,
            });

            if (stopped) {
                // Claimed as the process began to stop: hand them back unstarted.
                await Promise.all(jobs.filter((job) => !job.lost).map((job) =>
                    driver.requeue(job, { delayMs: 0, countAttempt: false, lastError: null })
                ));
                return;
            }

            if (nextInMs !== null) lookAgainIn(nextInMs);
            for (const job of jobs) start(queue, job);
        } catch (error) {
            report(error, `claiming from "${name}"`);
        }
    }

    function start(queue: QueueDefinition<any>, job: ClaimedJob): void {
        running.set(queue.name, (running.get(queue.name) ?? 0) + 1);

        // Its own scope: a handler that enters an async context leaves it there.
        const done = outside(() => run(queue, job))
            .catch((error) => report(error, `finishing a job of "${queue.name}"`))
            .then(() => {
                active.delete(done);
                running.set(queue.name, running.get(queue.name)! - 1);
                wake(queue.name);
            });
        active.add(done);
    }

    /** The payload as the handler gets it. Fails without quoting it. */
    async function readPayload(queue: QueueDefinition<any>, job: ClaimedJob): Promise<unknown> {
        try {
            const stored = job.payload;
            if (!stored) throw new Error("no payload");

            const data = "sealed" in stored
                ? JSON.parse(await codec!.open(stored.sealed))
                : stored.data;

            return queue.schema ? queue.schema.parse(data) : data;
        } catch {
            throw new QueuePayloadError(queue.name, "could not be read");
        }
    }

    async function run(queue: QueueDefinition<any>, job: ClaimedJob): Promise<void> {
        const lease = { id: job.id, token: job.token };
        const abort = new AbortController();
        let ours = true;

        const renewal = setInterval(async () => {
            try {
                if (await driver.renew(lease, leaseMs)) return;
                ours = false;
                clearInterval(renewal);
                abort.abort(new QueueJobLostError());
            } catch (error) {
                report(error, `renewing a job of "${queue.name}"`);
            }
        }, leaseMs / 3);
        (renewal as { unref?: () => void }).unref?.();

        try {
            const outcome = job.lost
                ? { error: new QueueJobLostError() }
                : await attempt(queue, job, abort);

            // Another process has it now, and what happens to it is theirs to record.
            if (!ours) return;

            if (!("error" in outcome) && outcome.waitMs === undefined) {
                await record(() => driver.complete(lease));
                return;
            }

            if (job.dedupeKey !== null && await record(() => driver.dropIfReplaced(lease))) {
                return;
            }

            if (!("error" in outcome)) {
                await record(() => driver.requeue(lease, {
                    delayMs: outcome.waitMs!,
                    countAttempt: false,
                    lastError: null,
                }));
                return;
            }

            const lastError = describeError(outcome.error);

            if (job.attempts < queue.maxAttempts) {
                await record(() => driver.requeue(lease, {
                    delayMs: queueRetryDelayMs(job.attempts),
                    countAttempt: true,
                    lastError,
                }));
                return;
            }

            // Before the job is marked, so a crash here gives it up again rather than silently.
            await giveUp(queue, job, outcome.error);
            await record(() => driver.bury(lease, { lastError, keepPayload: !queue.sealed }));
            emitHook("queue:job:dead", `job ${job.id}`, {
                queue: queue.name,
                jobId: job.id,
                attempts: job.attempts,
                lastError,
            });
        } finally {
            clearInterval(renewal);
        }
    }

    /** Runs the handler once, as a nuxt-task run. Never throws. */
    async function attempt(
        queue: QueueDefinition<any>,
        job: ClaimedJob,
        abort: AbortController
    ): Promise<{ waitMs?: number } | { error: unknown }> {
        let waitMs: number | undefined;
        let failure: { error: unknown } | undefined;

        const view: QueueJob = {
            id: job.id,
            queue: queue.name,
            attempt: job.attempts,
            maxAttempts: queue.maxAttempts,
            dedupeKey: job.dedupeKey ?? undefined,
            signal: abort.signal,
            runAgainIn(seconds) {
                if (!(seconds >= 0)) {
                    throw new Error(`[ nuxt-task ] runAgainIn(${seconds}) is not a number of seconds.`);
                }
                // Never none at all: a missing reset time reads as 0, and no attempt limit would end that loop.
                waitMs = Math.min(Math.max(seconds, MIN_WAIT_SECONDS), MAX_WAIT_SECONDS) * 1000;
            },
        };

        try {
            await executeTaskRun({
                name: `queue:${queue.name}`,
                metaName: undefined,
                schedule: undefined,
                queue: { attempt: job.attempts, maxAttempts: queue.maxAttempts },
                options: { timeout: queue.timeout, retry: false },
                invoke: async () => {
                    try {
                        const result = await queue.handler(await readPayload(queue, job), view);
                        return waitMs === undefined
                            ? result
                            : { skipped: true, runAgainInSeconds: waitMs / 1000 };
                    } catch (error) {
                        failure = { error };
                        throw queue.sealed ? new SealedQueueJobError(describeError(error)) : error;
                    }
                },
            });
            return { waitMs };
        } catch (error) {
            // A timeout is the run's own, and leaves the handler going.
            if (!failure) abort.abort(error);
            return failure ?? { error };
        }
    }

    async function giveUp(queue: QueueDefinition<any>, job: ClaimedJob, error: unknown): Promise<void> {
        if (!queue.onDead) return;

        try {
            await queue.onDead(await readPayload(queue, job), {
                id: job.id,
                queue: queue.name,
                attempts: job.attempts,
                dedupeKey: job.dedupeKey ?? undefined,
                error,
            });
        } catch (failed) {
            report(
                queue.sealed ? new SealedQueueJobError(describeError(failed)) : failed,
                `onDead of "${queue.name}"`
            );
        }
    }

    /**
     * Records how a job ended, trying again over a short outage. A job whose
     * end is never recorded runs again once its lease runs out.
     */
    async function record<T>(write: () => Promise<T>): Promise<T> {
        for (const ms of RECORD_RETRY_MS) {
            try {
                return await write();
            } catch {
                await pause(ms);
            }
        }

        return write();
    }

    async function stop(timeoutMs = STOP_MS): Promise<void> {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = undefined;

        await Promise.race([
            work.then(() => Promise.all(active)),
            pause(timeoutMs),
        ]);
    }

    return { wake, stop };
}
