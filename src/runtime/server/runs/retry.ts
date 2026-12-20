import { getRunState } from "./state";
import { cronerNextRun } from "./schedule";
import type { TaskTrigger } from "./types";

/** What `retryIf` is told about the failure it is judging. */
export interface TaskRetryContext {
    /** The task's path name. */
    task: string;
    /** The attempt that just failed, starting at 1. */
    attempt: number;
}

/**
 * Exponential backoff with full jitter: the delay before retry `n` is a
 * random value between 0 and `min(maxMs, baseMs * factor^(n-1))`.
 */
export interface TaskRetryBackoff {
    /** Default 1000. */
    baseMs?: number;
    /** Default 30000. */
    maxMs?: number;
    /** Default 2. */
    factor?: number;
}

/** When a run stops retrying, whatever attempts it has left. */
export interface TaskRetryDeadline {
    /** Longest a run may keep retrying, from its start. Default 600000 (10 minutes). */
    maxMs?: number;
    /**
     * A scheduled run stops this long before the task's next occurrence, so
     * a retrying run never swallows its own next tick. Default 5000.
     */
    marginMs?: number;
}

/**
 * Something every retrying run waits on before its next attempt, shared
 * across tasks: `createRetryGate()` builds one around a health probe.
 */
export interface TaskRetryGate {
    /** A retryable failure was seen: open the gate and start probing. */
    trip: (error: unknown) => void;
    readonly isOpen: boolean;
    /** The last error a trip or a failed probe saw, if any. */
    readonly lastError?: unknown;
    /**
     * Resolves true once the gate is closed and it is this caller's turn,
     * false if `deadline` (epoch milliseconds) comes first.
     */
    pass: (deadline: number) => Promise<boolean>;
}

/**
 * Which failures a run retries, for which tasks, and for how long.
 * Installed once per process with `configureTaskRetry()`.
 */
export interface TaskRetryPolicy {
    /** True for an error worth another attempt. Anything else fails the run at once. */
    retryIf: (error: unknown, context: TaskRetryContext) => boolean;
    /**
     * Which tasks the policy covers, for tasks that set no `options.retry`.
     * Default: every task.
     */
    enabled?: (task: string) => boolean;
    /** Attempts per run, the first included. Default 6. A task's own `maxRetries` wins. */
    maxAttempts?: number;
    backoff?: TaskRetryBackoff;
    deadline?: TaskRetryDeadline;
    gate?: TaskRetryGate;
}

export const RETRY_DEFAULTS = {
    maxAttempts: 6,
    baseMs: 1000,
    maxMs: 30_000,
    factor: 2,
    deadlineMaxMs: 10 * 60_000,
    marginMs: 5000,
} as const;

/**
 * Installs the process-wide retry policy, or removes it with `null`. Without
 * one, `maxRetries`/`retryDelay` retry every error after a fixed delay, as
 * before.
 *
 * @param {TaskRetryPolicy | null} policy - The policy, or null to remove it
 */
export function configureTaskRetry(policy: TaskRetryPolicy | null): void {
    getRunState().retryPolicy = policy ?? undefined;
}

/**
 * Delay before the retry that follows failed attempt `attempt`.
 *
 * @param {number} attempt - The attempt that failed, starting at 1
 * @param {TaskRetryBackoff} [backoff] - Backoff settings
 * @param {() => number} [random] - Source in [0, 1), for tests
 * @returns {number} Milliseconds, at least 1
 */
export function retryDelayMs(
    attempt: number,
    backoff: TaskRetryBackoff = {},
    random: () => number = Math.random
): number {
    const base = backoff.baseMs ?? RETRY_DEFAULTS.baseMs;
    const max = backoff.maxMs ?? RETRY_DEFAULTS.maxMs;
    const factor = backoff.factor ?? RETRY_DEFAULTS.factor;
    const ceiling = Math.min(max, base * factor ** Math.max(0, attempt - 1));

    return Math.max(1, Math.round(random() * ceiling));
}

export interface RetryDeadlineInput {
    startedAt: Date;
    schedule: string | undefined;
    trigger: TaskTrigger;
}

/**
 * The epoch millisecond after which a run starts no new attempt: the
 * earlier of its start plus `maxMs` and, for a scheduled run, its task's
 * next occurrence less `marginMs`. A manual run has only the cap.
 *
 * @param {RetryDeadlineInput} run - The run's start, schedule and trigger
 * @param {TaskRetryDeadline} [deadline] - Deadline settings
 * @returns {number} Epoch milliseconds
 */
export function retryDeadline(
    run: RetryDeadlineInput,
    deadline: TaskRetryDeadline = {}
): number {
    const start = run.startedAt.getTime();
    const cap = start + (deadline.maxMs ?? RETRY_DEFAULTS.deadlineMaxMs);

    if (run.trigger !== "schedule" || !run.schedule) return cap;

    let next: Date | null = null;

    try {
        next = cronerNextRun(run.schedule, run.startedAt);
    } catch {
        return cap;
    }

    if (!next) return cap;

    return Math.min(cap, next.getTime() - (deadline.marginMs ?? RETRY_DEFAULTS.marginMs));
}

/**
 * The policy a task's runs follow, or undefined for the legacy path. A
 * task's `options.retry` wins: false opts out, true opts in; absent asks
 * the policy's `enabled`.
 *
 * @param {string} task - Path name
 * @param {{ retry?: boolean }} options - The task's options
 * @param {TaskRetryPolicy | undefined} policy - The installed policy
 * @returns {TaskRetryPolicy | undefined} The policy, when it applies
 */
export function resolveRetryPolicy(
    task: string,
    options: { retry?: boolean },
    policy: TaskRetryPolicy | undefined
): TaskRetryPolicy | undefined {
    if (!policy || options.retry === false) return undefined;
    if (options.retry === true) return policy;

    try {
        return (policy.enabled?.(task) ?? true) ? policy : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Whether `error` earns another attempt. A classifier that throws earns
 * none: a broken policy must not turn one failure into six.
 *
 * @param {TaskRetryPolicy} policy - The policy
 * @param {unknown} error - The attempt's error
 * @param {TaskRetryContext} context - Task and attempt
 * @returns {boolean} True to retry
 */
export function shouldRetry(
    policy: TaskRetryPolicy,
    error: unknown,
    context: TaskRetryContext
): boolean {
    try {
        return policy.retryIf(error, context) === true;
    } catch {
        return false;
    }
}
