import { getRunState } from "./state";

/** How many scheduled runs work at once. Installed with `configureTaskConcurrency()`. */
export interface TaskConcurrency {
    /** Scheduled runs whose handlers may be working at the same moment. At least 1. */
    maxScheduled: number;
    /**
     * Longest a run waits for its turn. After that it starts anyway, so
     * handlers that never return cannot stop every other task. Default 30000.
     */
    maxWaitMs?: number;
}

export const DEFAULT_MAX_WAIT_MS = 30_000;

export interface TaskSlots {
    /** Resolves at this run's turn, with the call that ends it. */
    take: () => Promise<() => void>;
}

/**
 * A first-come, first-served limit. A run that waited too long starts over
 * the limit, and the next waiting run then holds off until the count is back
 * under it.
 *
 * @param {TaskConcurrency} limit - The limit
 * @returns {TaskSlots} The slots
 */
export function createTaskSlots(limit: TaskConcurrency): TaskSlots {
    if (!(limit.maxScheduled >= 1)) {
        throw new Error(`[ nuxt-task ] maxScheduled must be 1 or more, not ${limit.maxScheduled}.`);
    }

    const maxWaitMs = limit.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const waiting = new Set<() => void>();
    let working = 0;

    const hasRoom = () => working + 1 <= limit.maxScheduled;

    const begin = (): (() => void) => {
        working++;
        let ended = false;

        return () => {
            if (ended) return;
            ended = true;
            working--;

            if (!hasRoom()) return;
            const [next] = waiting;
            next?.();
        };
    };

    return {
        take() {
            if (hasRoom()) return Promise.resolve(begin());

            return new Promise((resolve) => {
                const start = () => {
                    clearTimeout(timer);
                    waiting.delete(start);
                    resolve(begin());
                };
                const timer = setTimeout(start, maxWaitMs);
                waiting.add(start);
            });
        },
    };
}

/**
 * Limits how many scheduled runs work at once in this process, or lifts the
 * limit with `null`. Runs started by `triggerTask()` or from inside another
 * run, and queue jobs, neither wait nor count.
 *
 * @param {TaskConcurrency | null} limit - The limit, or null to lift it
 */
export function configureTaskConcurrency(limit: TaskConcurrency | null): void {
    getRunState().slots = limit ? createTaskSlots(limit) : undefined;
}
