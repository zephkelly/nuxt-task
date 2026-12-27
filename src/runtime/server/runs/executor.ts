import {
    createRunId,
    createRunView,
    getRunState,
    snapshotRun,
    type Reservation,
    type RunOutcome,
    type RunRecord,
    type RunState,
} from "./state";
import { emitRunHook } from "./hooks";
import { cronerPreviousRun } from "./schedule";
import { TaskRetryGateTimeoutError, TaskTimeoutError } from "./errors";
import {
    RETRY_DEFAULTS,
    resolveRetryPolicy,
    retryDeadline,
    retryDelayMs,
    shouldRetry,
    type TaskRetryPolicy,
} from "./retry";
import type { TaskRunStatus, TaskTrigger } from "./types";

export interface RunExecutionOptions {
    timeout?: number;
    maxRetries?: number | null;
    retryDelay?: number;
    /** Opts this task in to (true) or out of (false) the retry policy. */
    retry?: boolean;
}

export interface ExecuteTaskRunInput<T> {
    /** Path name. */
    name: string;
    metaName: string | undefined;
    /** The definition's own schedule, used when the registry has no entry. */
    schedule: string | undefined;
    /**
     * Set only by the custom scheduler, which knows the tick it is running.
     * Its presence marks the run as scheduled.
     */
    scheduled?: { scheduledFor: Date | null };
    /**
     * Set only by the queue consumer. The run is then one attempt of a job:
     * the queue does the retrying, and the run reports the job's own count.
     */
    queue?: { attempt: number; maxAttempts: number };
    options: RunExecutionOptions;
    /** Runs once before the first attempt; a throw fails the run, no retry. */
    preflight?: () => void;
    /** Calls the handler for one attempt. */
    invoke: () => Promise<T> | T;
}

/**
 * Attempts allowed for one run: the initial attempt plus retries. An unset
 * `maxRetries` means one attempt, and `maxRetries: 0` means "do not retry",
 * never "do not run".
 *
 * @param {number | undefined | null} maxRetries - Configured retry count
 * @returns {number} Attempts allowed, at least one
 */
export function resolveMaxAttempts(maxRetries?: number | null): number {
    if (maxRetries === undefined || maxRetries === null) {
        return 1;
    }

    return Math.max(0, maxRetries) + 1;
}

/**
 * Races an attempt against its timeout, only when one is configured.
 *
 * Racing against an already-resolved promise would resolve every untimed
 * task instantly, before its handler had finished.
 *
 * @param {Promise<T>} execution - The in-flight attempt
 * @param {number | undefined} timeout - Timeout in milliseconds
 * @returns {Promise<T>} The attempt's result
 */
async function withTimeout<T>(
    execution: Promise<T>,
    timeout?: number
): Promise<T> {
    if (!timeout) {
        return await execution;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            execution,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new TaskTimeoutError()),
                    timeout
                );
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Attempts one run allows. Under a policy the task's own `maxRetries` wins,
 * then the policy's `maxAttempts`.
 */
function attemptsFor(
    options: RunExecutionOptions,
    policy: TaskRetryPolicy | undefined
): number {
    if (!policy || (options.maxRetries !== undefined && options.maxRetries !== null)) {
        return resolveMaxAttempts(options.maxRetries);
    }

    return Math.max(1, Math.floor(policy.maxAttempts ?? RETRY_DEFAULTS.maxAttempts));
}

function scheduleOf(
    input: ExecuteTaskRunInput<unknown>,
    state: RunState
): string | undefined {
    const registered = state.registry?.find((t) => t.name === input.name);
    return registered ? registered.schedule : input.schedule;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isSkipped(result: unknown): boolean {
    return (
        typeof result === "object"
        && result !== null
        && (result as { skipped?: unknown }).skipped === true
    );
}

interface ResolvedTrigger {
    trigger: TaskTrigger;
    runId: string;
    triggeredBy: string | undefined;
    scheduledFor: Date | null;
    reservation: Reservation | undefined;
}

/**
 * Decides how a run was started from the call path alone. Payload contents
 * play no part, so no payload key can make a run look manual or scheduled.
 */
function resolveTrigger(
    input: ExecuteTaskRunInput<unknown>,
    state: RunState
): ResolvedTrigger {
    if (input.queue) {
        return {
            trigger: "queue",
            runId: createRunId(),
            triggeredBy: undefined,
            scheduledFor: null,
            reservation: undefined,
        };
    }

    // 1. Started by triggerTask(): its reservation travels in async context.
    //    Without AsyncLocalStorage, fall back to the reservation map, which
    //    only triggerTask() writes.
    const reservation = state.triggerStore
        ? state.triggerStore.getStore()
        : state.reservations.get(input.name);

    if (
        reservation
        && reservation.name === input.name
        && !reservation.claimed
    ) {
        return {
            trigger: "manual",
            runId: reservation.runId,
            triggeredBy: reservation.triggeredBy,
            scheduledFor: null,
            reservation,
        };
    }

    const base = {
        runId: createRunId(),
        triggeredBy: undefined,
        reservation: undefined,
    };

    // 2. Started from inside another run's handler: code started it.
    if (state.runStore?.getStore()) {
        return { ...base, trigger: "manual", scheduledFor: null };
    }

    // 3. The custom scheduler says which tick this is.
    if (input.scheduled) {
        return {
            ...base,
            trigger: "schedule",
            scheduledFor: input.scheduled.scheduledFor,
        };
    }

    // 4. Native mode, or an unattributed call. A task with no schedule
    //    cannot have been fired by a scheduler.
    const schedule = scheduleOf(input, state);

    if (!schedule) {
        return { ...base, trigger: "manual", scheduledFor: null };
    }

    // Nitro's payload carries the boot time, so compute the tick instead:
    // the latest occurrence at or before now, in the zone croner fires in.
    let scheduledFor: Date | null = null;

    try {
        scheduledFor = cronerPreviousRun(schedule, new Date());
    } catch {
        scheduledFor = null;
    }

    return { ...base, trigger: "schedule", scheduledFor };
}

function invokeInContext<T>(
    state: RunState,
    record: RunRecord,
    invoke: () => Promise<T> | T
): Promise<T> {
    const call = async () => await invoke();

    // The handler runs inside this run's context and outside any trigger
    // context, so a nested triggerTask()/runTask() cannot claim this run's
    // reservation.
    const inRun = state.runStore
        ? () => state.runStore!.run(record, call)
        : call;

    return state.triggerStore
        ? state.triggerStore.run(undefined, inRun)
        : inRun();
}

/**
 * Runs one task run: opens it, calls the handler with retries and timeout,
 * closes it with a status, emits hooks, and rethrows a failure.
 *
 * Every run in both modes goes through here. Bookkeeping is synchronous and
 * in memory, and the run is registered before the first await, so it is
 * visible to getRunningTasks() by the time Nitro records it as running.
 *
 * @param {ExecuteTaskRunInput<T>} input - The run to execute
 * @returns {Promise<T>} The handler's raw result
 */
export async function executeTaskRun<T>(
    input: ExecuteTaskRunInput<T>
): Promise<T> {
    const state = getRunState();
    const resolved = resolveTrigger(input, state);
    const policy = resolveRetryPolicy(input.name, input.options, state.retryPolicy);
    const attemptsAllowed = input.queue ? 1 : attemptsFor(input.options, policy);

    let settle!: (outcome: RunOutcome) => void;
    const record = {
        runId: resolved.runId,
        name: input.name,
        metaName: input.metaName,
        trigger: resolved.trigger,
        triggeredBy: resolved.triggeredBy,
        scheduledFor: resolved.scheduledFor,
        startedAt: new Date(),
        finishedAt: null,
        attempt: input.queue?.attempt ?? 1,
        maxAttempts: input.queue?.maxAttempts ?? attemptsAllowed,
        status: "running",
        meta: {},
        done: new Promise<RunOutcome>((resolve) => {
            settle = resolve;
        }),
        hookChain: Promise.resolve(),
    } as unknown as RunRecord;
    record.view = createRunView(record);

    state.openRuns.set(record.runId, record);

    if (resolved.reservation) {
        resolved.reservation.claimed = true;
        resolved.reservation.record = record;
        resolved.reservation.markStarted(record);
    }

    emitRunHook(record, "task:run:start", { run: snapshotRun(record) });

    let result: T | undefined;
    let lastError: unknown;
    let status: Exclude<TaskRunStatus, "running"> | undefined;
    let endTurn: (() => void) | undefined;

    // Under a policy: the epoch ms after which no new attempt starts.
    const deadline = policy
        ? retryDeadline(
            {
                startedAt: record.startedAt,
                schedule: scheduleOf(input, state),
                trigger: record.trigger,
            },
            policy.deadline
        )
        : null;

    try {
        input.preflight?.();

        // A run starting while the gate is open waits for it rather than adding
        // one more failure against a dependency already known to be down.
        if (policy?.gate?.isOpen && !(await policy.gate.pass(deadline!))) {
            throw new TaskRetryGateTimeoutError(input.name, policy.gate.lastError);
        }

        // Only a run its schedule started: one inside another run would wait on its own parent.
        if (state.slots && record.trigger === "schedule") endTurn = await state.slots.take();

        for (let attempt = 1; ; attempt++) {
            if (!input.queue) record.attempt = attempt;

            try {
                result = await withTimeout(
                    invokeInContext(state, record, input.invoke),
                    input.options.timeout
                );
                status = isSkipped(result) ? "skipped" : "succeeded";
                break;
            } catch (error) {
                lastError = error;

                if (attempt >= attemptsAllowed) break;

                if (policy) {
                    if (!shouldRetry(policy, error, { task: input.name, attempt })) break;

                    policy.gate?.trip(error);
                    const retryInMs = retryDelayMs(attempt, policy.backoff);
                    // The whole wait must end before the deadline, or the run would swallow its next tick.
                    if (Date.now() + retryInMs >= deadline!) break;

                    emitRunHook(record, "task:run:attempt-failed", {
                        run: snapshotRun(record),
                        attempt,
                        error,
                        retryInMs,
                        deadline: new Date(deadline!),
                    });

                    await sleep(retryInMs);
                    // lastError stays the attempt's own error, the real reason.
                    if (policy.gate && !(await policy.gate.pass(deadline!))) break;
                    continue;
                }

                const retryInMs = input.options.retryDelay ?? 1000;

                emitRunHook(record, "task:run:attempt-failed", {
                    run: snapshotRun(record),
                    attempt,
                    error,
                    retryInMs,
                    deadline: null,
                });

                await sleep(retryInMs);
            }
        }
    } catch (error) {
        // preflight threw, or the gate held the run past its deadline
        lastError = error;
    } finally {
        endTurn?.();
    }

    const failed = status === undefined;
    const finalStatus: Exclude<TaskRunStatus, "running"> = status
        ?? (lastError instanceof TaskTimeoutError ? "timed-out" : "failed");

    // Rethrown exactly as before: an Error as is, anything else wrapped.
    const thrown = failed
        ? lastError instanceof Error
            ? lastError
            : new Error("Unknown error in task execution")
        : undefined;

    record.status = finalStatus;
    record.finishedAt = new Date();
    state.openRuns.delete(record.runId);

    emitRunHook(record, "task:run:finish", {
        run: snapshotRun(record),
        status: finalStatus,
        result: failed ? undefined : result,
        error: thrown,
        durationMs: record.finishedAt.getTime() - record.startedAt.getTime(),
    });

    if (failed) {
        console.error(
            `[ nuxt-task ] Task "${record.name}" failed:`,
            lastError
        );
        settle({ ok: false, error: thrown });
        throw thrown;
    }

    settle({ ok: true, result });
    return result as T;
}
