import { retryDelayMs, type TaskRetryBackoff, type TaskRetryGate } from "./retry";

export interface RetryGateOptions {
    /** Resolves when the dependency is healthy again, rejects while it is not. */
    probe: () => Promise<unknown>;
    /** A probe still pending after this long counts as failed. Default 5000. */
    probeTimeoutMs?: number;
    /** Backoff between failed probes. Default 500 ms base, 15 s cap. */
    backoff?: TaskRetryBackoff;
    /**
     * Once a probe passes, waiters go through `concurrency` at a time,
     * `staggerMs` apart, so a recovering dependency is not met by every
     * waiting run at once. Default 3 and 250.
     */
    release?: { concurrency?: number; staggerMs?: number };
    /** Told when the gate opens or closes, for logging. Never awaited. */
    onChange?: (state: "open" | "closed", error?: unknown) => void;
    /** Source in [0, 1), for tests. */
    random?: () => number;
}

export interface RetryGate extends TaskRetryGate {
    /** Runs waiting to pass. */
    readonly waiting: number;
}

interface Waiter {
    settle: (passed: boolean) => void;
    timer: ReturnType<typeof setTimeout> | undefined;
}

const PROBE_BACKOFF: TaskRetryBackoff = { baseMs: 500, maxMs: 15_000, factor: 2 };

class ProbeTimeoutError extends Error {
    constructor(ms: number) {
        super(`retry gate probe timed out after ${ms} ms`);
        this.name = "ProbeTimeoutError";
    }
}

/**
 * A circuit breaker shared by every run that retries against one dependency.
 *
 * A retryable failure trips it open. While open, one probe runs at a time
 * with jittered backoff, whatever the number of waiting runs, and probing
 * stops as soon as nobody is waiting. When a probe passes, the gate closes
 * and releases its waiters in staggered batches. A run arriving while it is
 * open waits too, so new ticks add load only once the dependency answers.
 *
 * @param {RetryGateOptions} options - Probe, timing and release settings
 * @returns {RetryGate} The gate
 */
export function createRetryGate(options: RetryGateOptions): RetryGate {
    const probeTimeoutMs = options.probeTimeoutMs ?? 5000;
    const backoff = options.backoff ?? PROBE_BACKOFF;
    const concurrency = Math.max(1, options.release?.concurrency ?? 3);
    const staggerMs = Math.max(0, options.release?.staggerMs ?? 250);
    const random = options.random ?? Math.random;

    const waiters = new Set<Waiter>();
    let open = false;
    let probing = false;
    let lastError: unknown;

    const notify = (state: "open" | "closed", error?: unknown) => {
        try {
            options.onChange?.(state, error);
        } catch {
            // A listener never breaks the gate.
        }
    };

    const probeOnce = async (): Promise<void> => {
        let timer: ReturnType<typeof setTimeout> | undefined;

        try {
            await Promise.race([
                Promise.resolve().then(() => options.probe()),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new ProbeTimeoutError(probeTimeoutMs)),
                        probeTimeoutMs
                    );
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    const close = () => {
        open = false;
        notify("closed");

        const released = [...waiters];
        waiters.clear();

        released.forEach((waiter, index) => {
            if (waiter.timer) clearTimeout(waiter.timer);
            const delay = Math.floor(index / concurrency) * staggerMs;

            if (delay === 0) waiter.settle(true);
            else setTimeout(() => waiter.settle(true), delay);
        });
    };

    const runProbes = async (): Promise<void> => {
        if (probing) return;
        probing = true;

        try {
            for (let failures = 0; open && waiters.size > 0;) {
                try {
                    await probeOnce();
                    close();
                    return;
                } catch (error) {
                    lastError = error;
                    failures++;
                }

                // Nobody is waiting: stop, and let the next pass() restart probing.
                if (waiters.size === 0) return;

                await new Promise((resolve) =>
                    setTimeout(resolve, retryDelayMs(failures, backoff, random))
                );
            }
        } finally {
            probing = false;
        }
    };

    return {
        get isOpen() {
            return open;
        },
        get lastError() {
            return lastError;
        },
        get waiting() {
            return waiters.size;
        },
        trip(error: unknown) {
            lastError = error;
            if (open) return;
            open = true;
            notify("open", error);
        },
        pass(deadline: number): Promise<boolean> {
            if (!open) return Promise.resolve(true);

            const remaining = deadline - Date.now();
            if (remaining <= 0) return Promise.resolve(false);

            return new Promise<boolean>((resolve) => {
                const waiter: Waiter = {
                    settle: resolve,
                    timer: undefined,
                };

                waiter.timer = setTimeout(() => {
                    waiters.delete(waiter);
                    resolve(false);
                }, remaining);

                waiters.add(waiter);
                void runProbes();
            });
        },
    };
}
