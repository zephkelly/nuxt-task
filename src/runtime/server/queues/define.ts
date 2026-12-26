import { createQueueConsumer } from "./consumer";
import { QueuePayloadError, QueuesNotConfiguredError } from "./errors";
import { getQueueState, loadQueue, queueNames } from "./state";
import type { StoredPayload } from "./drivers/types";
import type {
    QueueConfig,
    QueueDefinition,
    QueueHandle,
    QueueInfo,
    QueueOptions,
    SendOptions,
} from "./types";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_KEY_LENGTH = 500;
// SQS's limits, so a hosted broker can be a driver later with no change to callers.
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_DELAY_SECONDS = 15 * 60;

function assertCount(queue: string, option: string, value: number): void {
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`[ nuxt-task ] Queue "${queue}": ${option} must be a whole number of at least 1.`);
    }
}

/**
 * Defines a queue. Default-export it from `server/queues/<name>.ts`, in the
 * app or in any Nuxt layer.
 *
 * @param {string} name - The file's name: lower-case words joined by dashes
 * @param {QueueOptions<T>} options - Limits and the handler
 * @returns {QueueDefinition<T>} The definition
 */
export function defineQueue<T = unknown>(
    name: string,
    options: QueueOptions<T>
): QueueDefinition<T> {
    if (!NAME.test(name)) {
        throw new Error(`[ nuxt-task ] "${name}" is not a queue name: use lower-case words joined by dashes.`);
    }

    assertCount(name, "concurrency", options.concurrency);
    assertCount(name, "maxAttempts", options.maxAttempts);

    return Object.freeze({ ...options, name, sealed: options.sealed === true });
}

/**
 * Turns a checked payload into its stored form.
 *
 * What the schema returned is stored, not what was sent, so fields it strips
 * never reach the database. It has to read back, which rules out a schema
 * that turns its input into another type: better to hear that here than from
 * a job that fails every attempt.
 */
async function toStored(
    queue: QueueDefinition<any>,
    payload: unknown,
    codec: QueueConfig["codec"]
): Promise<StoredPayload> {
    const checked = queue.schema ? queue.schema.parse(payload) : payload;
    const plain = JSON.stringify(checked ?? null);

    if (plain === undefined) {
        throw new QueuePayloadError(queue.name, "cannot be stored as JSON");
    }

    const data = JSON.parse(plain);

    try {
        queue.schema?.parse(data);
    } catch {
        throw new QueuePayloadError(queue.name, "does not pass its own schema once stored as JSON");
    }

    if (!queue.sealed) return { data };
    if (!codec) {
        throw new Error(`[ nuxt-task ] Queue "${queue.name}" is sealed, and configureQueues() was given no codec.`);
    }

    return { sealed: await codec.seal(plain) };
}

function checkOptions(queue: string, options: SendOptions): void {
    const { dedupeKey, delaySeconds = 0, expiresInSeconds } = options;

    if (dedupeKey !== undefined && (!dedupeKey || dedupeKey.length > MAX_KEY_LENGTH)) {
        throw new Error(`[ nuxt-task ] Queue "${queue}": dedupeKey must have 1 to ${MAX_KEY_LENGTH} characters.`);
    }
    if (!(delaySeconds >= 0 && delaySeconds <= MAX_DELAY_SECONDS)) {
        throw new Error(`[ nuxt-task ] Queue "${queue}": delaySeconds must be 0 to ${MAX_DELAY_SECONDS}.`);
    }
    if (expiresInSeconds !== undefined && !(expiresInSeconds > 0 && Number.isFinite(expiresInSeconds))) {
        throw new Error(`[ nuxt-task ] Queue "${queue}": expiresInSeconds must be more than 0.`);
    }
}

/**
 * Sends jobs to a queue, or drops one that is waiting.
 *
 * @param {string} name - Queue name
 * @returns {QueueHandle<T>} The queue's send and cancel
 */
export function useQueue<T = unknown>(name: string): QueueHandle<T> {
    async function open() {
        const { config } = getQueueState();
        if (!config) throw new QueuesNotConfiguredError();

        const queue = await loadQueue(name);
        return { config, queue, address: { queue: name, scope: config.scope ?? "default" } };
    }

    return {
        async send(payload, options = {}) {
            const { config, queue, address } = await open();
            checkOptions(name, options);
            const stored = await toStored(queue, payload, config.codec);

            if (new TextEncoder().encode(JSON.stringify(stored)).length > MAX_PAYLOAD_BYTES) {
                throw new QueuePayloadError(name, "is over 256 KB; store the content and send its key");
            }

            return config.driver.send({
                ...address,
                payload: stored,
                dedupeKey: options.dedupeKey ?? null,
                delayMs: (options.delaySeconds ?? 0) * 1000,
                expiresInMs: options.expiresInSeconds === undefined
                    ? null
                    : options.expiresInSeconds * 1000,
            });
        },

        async cancel(dedupeKey) {
            const { config, address } = await open();
            return config.driver.cancel(address, dedupeKey);
        },
    };
}

/**
 * Connects the queues to where their jobs are kept, and starts working
 * through them. Call it once, in a server plugin. Calling it again replaces
 * the configuration; `null` stops this process taking jobs.
 *
 * @param {QueueConfig | null} config - Driver and settings
 */
export function configureQueues(config: QueueConfig | null): void {
    const state = getQueueState();

    void state.consumer?.stop();
    state.consumer = undefined;
    state.config = config ?? undefined;
    if (!config) return;

    for (const queue of config.queues ?? []) {
        state.definitions.set(queue.name, queue);
    }

    const consumer = createQueueConsumer(config);
    state.consumer = consumer;
    config.driver.onSend?.((queue) => consumer.wake(queue));
    consumer.wake();
}

/**
 * Looks for work now rather than at the next poll. Call it with a queue's
 * name when the driver's notice arrives, and with none after a gap in which
 * notices may have been missed.
 *
 * @param {string} [name] - Only this queue
 */
export function wakeQueues(name?: string): void {
    getQueueState().consumer?.wake(name);
}

/**
 * Every queue found in `server/queues`. A queue's runs are named
 * `queue:<name>`.
 *
 * @returns {QueueInfo[]} The queues
 */
export function listQueues(): QueueInfo[] {
    return queueNames().map((name) => ({ name }));
}
