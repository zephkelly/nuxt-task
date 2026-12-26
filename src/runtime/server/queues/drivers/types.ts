/** A payload as stored. The wrapper says which form it is in. */
export type StoredPayload = { data: unknown } | { sealed: string };

export interface QueueAddress {
    queue: string;
    scope: string;
}

export interface NewQueueJob extends QueueAddress {
    payload: StoredPayload;
    dedupeKey: string | null;
    delayMs: number;
    expiresInMs: number | null;
}

/** Proof of holding a job. Every write about a running job names it. */
export interface QueueLease {
    id: string;
    token: string;
}

export interface ClaimedJob extends QueueLease {
    payload: StoredPayload | null;
    dedupeKey: string | null;
    /** Attempts including this one. */
    attempts: number;
    /**
     * Its process died on the last attempt allowed. The claim is only for
     * giving the job up: its handler must not run.
     */
    lost: boolean;
}

export interface ClaimInput extends QueueAddress {
    limit: number;
    maxAttempts: number;
    leaseMs: number;
}

export interface RequeueInput {
    delayMs: number;
    /** False gives the attempt back: the handler asked for the wait. */
    countAttempt: boolean;
    lastError: string | null;
}

export interface BuryInput {
    lastError: string;
    keepPayload: boolean;
}

/**
 * Where jobs are kept. The consumer owns every rule about retries and
 * concurrency; a driver only has to make each of these one atomic step.
 *
 * All times are the driver's own clock, so callers pass durations.
 */
export interface QueueDriver {
    /** Adds a job, or replaces the waiting job with the same key. */
    send: (job: NewQueueJob) => Promise<{ id: string }>;
    /** Drops the waiting job with this key. True when there was one. */
    cancel: (address: QueueAddress, dedupeKey: string) => Promise<boolean>;
    /**
     * Which of these queues have work now, and how long until the next job
     * that is not due yet. Also removes expired jobs, and lost jobs whose key
     * has a newer one waiting.
     */
    look: (
        scope: string,
        queues: string[]
    ) => Promise<{ due: string[]; nextInMs: number | null }>;
    /**
     * Takes up to `limit` jobs that are due, or whose lease ran out. Never two
     * jobs of one key, and never one another claimer holds.
     */
    claim: (
        input: ClaimInput
    ) => Promise<{ jobs: ClaimedJob[]; nextInMs: number | null }>;
    /** Extends the lease. False when the job is no longer held under it. */
    renew: (lease: QueueLease, leaseMs: number) => Promise<boolean>;
    /** Removes a finished job. */
    complete: (lease: QueueLease) => Promise<void>;
    /** Removes the job if a newer one with its key is waiting. */
    dropIfReplaced: (lease: QueueLease) => Promise<boolean>;
    /** Puts the job back to run again later. */
    requeue: (lease: QueueLease, input: RequeueInput) => Promise<void>;
    /** Marks the job dead. */
    bury: (lease: QueueLease, input: BuryInput) => Promise<void>;
    /**
     * For a driver that knows when a job was sent in this process. One whose
     * send joins a transaction must not use it: the job is not there yet.
     */
    onSend?: (wake: (queue: string) => void) => void;
}
