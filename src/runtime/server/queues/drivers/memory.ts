import { createRunId } from "../../runs/state";
import type { QueueDriver, QueueLease, StoredPayload } from "./types";

export interface MemoryQueueJob {
    id: string;
    queue: string;
    scope: string;
    dedupeKey: string | null;
    payload: StoredPayload | null;
    state: "queued" | "running" | "dead";
    attempts: number;
    runAt: number;
    expiresAt: number | null;
    leaseToken: string | null;
    leaseUntil: number;
    lastError: string | null;
}

export interface MemoryQueueDriver extends QueueDriver {
    /** Every job held, dead ones included. For assertions. */
    readonly jobs: readonly MemoryQueueJob[];
}

/**
 * Keeps jobs in this process, and loses them with it. For tests and local
 * work; it follows the same rules as the Postgres driver, except that a send
 * joins no transaction.
 *
 * @returns {MemoryQueueDriver} The driver
 */
export function createMemoryQueueDriver(): MemoryQueueDriver {
    const jobs: MemoryQueueJob[] = [];
    let wake: ((queue: string) => void) | undefined;

    const remove = (job: MemoryQueueJob) => {
        jobs.splice(jobs.indexOf(job), 1);
    };
    const held = (lease: QueueLease) =>
        jobs.find((j) => j.id === lease.id && j.leaseToken === lease.token);
    const sameKey = (job: MemoryQueueJob, state: MemoryQueueJob["state"]) =>
        job.dedupeKey === null
            ? undefined
            : jobs.find((j) =>
                j !== job
                && j.queue === job.queue
                && j.scope === job.scope
                && j.dedupeKey === job.dedupeKey
                && j.state === state);
    const leaseRanOut = (job: MemoryQueueJob) =>
        job.state === "running" && job.leaseUntil < Date.now();
    const expired = (job: MemoryQueueJob) =>
        job.expiresAt !== null && job.expiresAt <= Date.now();
    const nextInMs = (scope: string, queues: string[]) => {
        const waiting = jobs
            .filter((j) =>
                j.scope === scope
                && queues.includes(j.queue)
                && j.state === "queued"
                && j.runAt > Date.now())
            .map((j) => j.runAt - Date.now());
        return waiting.length > 0 ? Math.min(...waiting) : null;
    };

    return {
        jobs,

        async send({ queue, scope, payload, dedupeKey, delayMs, expiresInMs }) {
            const values = {
                payload,
                attempts: 0,
                runAt: Date.now() + delayMs,
                expiresAt: expiresInMs === null ? null : Date.now() + expiresInMs,
                lastError: null,
            };
            let job = dedupeKey === null
                ? undefined
                : jobs.find((j) =>
                    j.queue === queue
                    && j.scope === scope
                    && j.dedupeKey === dedupeKey
                    && j.state === "queued");

            if (job) {
                Object.assign(job, values);
            } else {
                job = {
                    id: createRunId(),
                    queue,
                    scope,
                    dedupeKey,
                    state: "queued",
                    leaseToken: null,
                    leaseUntil: 0,
                    ...values,
                };
                jobs.push(job);
            }

            wake?.(queue);
            return { id: job.id };
        },

        async cancel({ queue, scope }, dedupeKey) {
            const job = jobs.find((j) =>
                j.queue === queue
                && j.scope === scope
                && j.dedupeKey === dedupeKey
                && j.state === "queued");
            if (job) remove(job);
            return job !== undefined;
        },

        async look(scope, queues) {
            const ours = jobs.filter((j) => j.scope === scope && queues.includes(j.queue));

            for (const job of ours) {
                const idle = job.state === "queued" || leaseRanOut(job);
                if (idle && (expired(job) || (leaseRanOut(job) && sameKey(job, "queued")))) {
                    remove(job);
                }
            }

            const due = queues.filter((name) => jobs.some((j) =>
                j.scope === scope
                && j.queue === name
                && ((j.state === "queued" && j.runAt <= Date.now()) || leaseRanOut(j))));

            return { due, nextInMs: nextInMs(scope, queues) };
        },

        async claim({ queue, scope, limit, maxAttempts, leaseMs }) {
            const picked = jobs
                .filter((j) => j.queue === queue && j.scope === scope && !expired(j))
                .filter((j) =>
                    (j.state === "queued" && j.runAt <= Date.now() && !sameKey(j, "running"))
                    || (leaseRanOut(j) && !sameKey(j, "queued")))
                .sort((a, b) => a.runAt - b.runAt)
                .slice(0, limit);

            const claimed = picked.map((job) => {
                const lost = job.state === "running" && job.attempts >= maxAttempts;
                const token = createRunId();

                job.state = "running";
                job.attempts += lost ? 0 : 1;
                job.leaseToken = token;
                job.leaseUntil = Date.now() + leaseMs;

                return {
                    id: job.id,
                    token,
                    payload: job.payload,
                    dedupeKey: job.dedupeKey,
                    attempts: job.attempts,
                    lost,
                };
            });

            return { jobs: claimed, nextInMs: nextInMs(scope, [queue]) };
        },

        async renew(lease, leaseMs) {
            const job = held(lease);
            if (job) job.leaseUntil = Date.now() + leaseMs;
            return job !== undefined;
        },

        async complete(lease) {
            const job = held(lease);
            if (job) remove(job);
        },

        async dropIfReplaced(lease) {
            const job = held(lease);
            if (!job || !sameKey(job, "queued")) return false;
            remove(job);
            return true;
        },

        async requeue(lease, { delayMs, countAttempt, lastError }) {
            const job = held(lease);
            if (!job) return;
            if (sameKey(job, "queued")) {
                remove(job);
                return;
            }

            job.state = "queued";
            job.attempts -= countAttempt ? 0 : 1;
            job.runAt = Date.now() + delayMs;
            job.leaseToken = null;
            job.lastError = lastError;
        },

        async bury(lease, { lastError, keepPayload }) {
            const job = held(lease);
            if (!job) return;

            job.state = "dead";
            job.leaseToken = null;
            job.lastError = lastError;
            if (!keepPayload) job.payload = null;
        },

        onSend(callback) {
            wake = callback;
        },
    };
}
