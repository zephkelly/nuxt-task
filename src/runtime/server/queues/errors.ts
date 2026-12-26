/** Thrown by `useQueue()` calls made before `configureQueues()`. */
export class QueuesNotConfiguredError extends Error {
    constructor() {
        super("Queues are not configured. Call configureQueues() in a server plugin first.");
        this.name = "QueuesNotConfiguredError";
    }
}

/** Thrown when no file in `server/queues` has this name. */
export class QueueNotFoundError extends Error {
    readonly queue: string;

    constructor(queue: string) {
        super(`Queue "${queue}" is not registered.`);
        this.name = "QueueNotFoundError";
        this.queue = queue;
    }
}

/**
 * A payload that is too large, does not survive being stored as JSON, or
 * cannot be read back. Never carries the payload or the schema's own error,
 * since either can hold private data.
 */
export class QueuePayloadError extends Error {
    readonly queue: string;

    constructor(queue: string, reason: string) {
        super(`A payload of queue "${queue}" ${reason}.`);
        this.name = "QueuePayloadError";
        this.queue = queue;
    }
}

/** What `onDead` gets when a job's process stopped on its last attempt. */
export class QueueJobLostError extends Error {
    constructor() {
        super("The process running this job stopped before it finished.");
        this.name = "QueueJobLostError";
    }
}

/**
 * Stands in for the error of a `sealed` queue's job wherever the run is
 * reported, since the real message can hold what the payload does.
 */
export class SealedQueueJobError extends Error {
    constructor(description: string) {
        super(description);
        this.name = "SealedQueueJobError";
    }
}

const SAFE = /^[\w.:-]{1,80}$/;

function safeText(value: unknown): string | undefined {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const text = String(value);
    return SAFE.test(text) ? text : undefined;
}

/**
 * An error as its name and code (`FetchError 503`), which can be stored.
 * Its message never is: it can quote an address or a payload.
 *
 * @param {unknown} error - Anything thrown
 * @returns {string} Name and code
 */
export function describeError(error: unknown): string {
    if (!error || typeof error !== "object") return "Error";

    const { name, code, statusCode } = error as Record<string, unknown>;
    const detail = safeText(code) ?? safeText(statusCode);

    return [safeText(name) ?? "Error", detail].filter(Boolean).join(" ");
}
