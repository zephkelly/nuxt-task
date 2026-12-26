import type { QueueDriver } from "./drivers/types";

/** Anything with `parse`. A zod schema fits, and nuxt-task depends on none. */
export interface QueueSchema<T> {
    parse: (input: unknown) => T;
}

/** What a handler is told about the job it is running. */
export interface QueueJob {
    /** The same on every attempt, so it can name what the job writes. */
    readonly id: string;
    readonly queue: string;
    /** The current attempt, starting at 1. */
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly dedupeKey: string | undefined;
    /**
     * Aborts when the attempt runs past `timeout`, or when another process
     * has taken the job over. Pass it to anything slow: nothing else stops a
     * handler that has been given up on.
     */
    readonly signal: AbortSignal;
    /**
     * Puts the job back to run again after this many seconds, without using
     * up an attempt. For a wait the other side has named, such as a 429 with
     * a reset time. Call it, then return; a throw after it is a failure like
     * any other. From 1 second to 12 hours.
     */
    runAgainIn: (seconds: number) => void;
}

/** What `onDead` is told about the job that was given up on. */
export interface DeadQueueJob {
    readonly id: string;
    readonly queue: string;
    readonly attempts: number;
    readonly dedupeKey: string | undefined;
    /** The last attempt's error, or `QueueJobLostError` when its process died. */
    readonly error: unknown;
}

export interface QueueOptions<T> {
    /** Checked when a job is sent and again when it runs. */
    schema?: QueueSchema<T>;
    /** Jobs of this queue one process runs at once. */
    concurrency: number;
    /** Attempts before the job is dead, the first included. */
    maxAttempts: number;
    /**
     * Encrypts the stored payload with the configured codec, keeps no payload
     * on a dead job, and keeps error messages out of the run's hooks and log.
     */
    sealed?: boolean;
    /** Longest one attempt may take, in milliseconds. Default: no limit. */
    timeout?: number;
    /**
     * Does the job. Returning finishes it, throwing retries it. A job can run
     * twice (its process died after the work and before the job was removed),
     * so a handler must be safe to run again.
     */
    handler: (payload: T, job: QueueJob) => unknown;
    /**
     * Called once a job is given up on, before it is marked dead. Like the
     * handler, it can run twice. Not called for a payload that cannot be
     * read, or for a job that expired.
     */
    onDead?: (payload: T, job: DeadQueueJob) => unknown;
}

export interface QueueDefinition<T = unknown> extends QueueOptions<T> {
    readonly name: string;
    readonly sealed: boolean;
}

export interface SendOptions {
    /**
     * One job per key waits at a time and one runs at a time. Sending a key
     * that is already waiting replaces that job.
     */
    dedupeKey?: string;
    /** Runs no sooner than this. Up to 15 minutes. */
    delaySeconds?: number;
    /** A job that has not run by then is dropped. */
    expiresInSeconds?: number;
}

export interface QueueHandle<T> {
    /**
     * Sends a job. With the Postgres driver it joins the caller's open
     * transaction, so the job exists only if that transaction commits.
     */
    send: (payload: T, options?: SendOptions) => Promise<{ id: string }>;
    /**
     * Drops the waiting job with this key. A job already running is left to
     * finish.
     *
     * @returns True when a job was dropped
     */
    cancel: (dedupeKey: string) => Promise<boolean>;
}

/** Encrypts and decrypts the payloads of `sealed` queues. */
export interface QueueCodec {
    seal: (plain: string) => string | Promise<string>;
    open: (sealed: string) => string | Promise<string>;
}

export interface QueueConfig {
    driver: QueueDriver;
    /**
     * A process claims only jobs sent under its own scope. Give each
     * environment sharing a database its own. Default `default`.
     */
    scope?: string;
    /** Required by any queue that is `sealed`. */
    codec?: QueueCodec;
    /** How often to look for work no wake-up announced. Default 30000. */
    pollMs?: number;
    /**
     * How long a job stays claimed without word from its process. Renewed
     * while the handler runs. Default 60000.
     */
    leaseMs?: number;
    /** Definitions to add to those found in `server/queues`. For tests. */
    queues?: QueueDefinition<any>[];
    /** Told when the queue's own work fails, such as a claim. Default: console. */
    onError?: (error: unknown, doing: string) => void;
}

export interface QueueInfo {
    name: string;
}

/** Sent on the `queue:job:dead` hook. */
export interface QueueJobDeadEvent {
    queue: string;
    jobId: string;
    attempts: number;
    /** The last error's name and code. Never its message. */
    lastError: string;
}

export type QueueHooks = {
    "queue:job:dead": (event: QueueJobDeadEvent) => void | Promise<void>;
};

declare module "nitropack" {
    interface NitroRuntimeHooks extends QueueHooks {}
}

declare module "nitropack/types" {
    interface NitroRuntimeHooks extends QueueHooks {}
}
