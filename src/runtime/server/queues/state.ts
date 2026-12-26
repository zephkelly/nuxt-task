import { AsyncResource } from "node:async_hooks";

import { QueueNotFoundError } from "./errors";
import type { QueueConsumer } from "./consumer";
import type { QueueConfig, QueueDefinition } from "./types";

export type QueueLoader = () => Promise<{ default: unknown }>;

export interface QueueState {
    /** Each queue file, by name. Loaded on first use, not at boot. */
    loaders: Map<string, QueueLoader>;
    definitions: Map<string, QueueDefinition<any>>;
    config: QueueConfig | undefined;
    consumer: QueueConsumer | undefined;
    /**
     * Runs a function outside the caller's async context. A wake-up can come
     * from inside a request, and a claim made in that request's context would
     * join its open transaction.
     */
    outside: <T>(fn: () => T) => T;
}

// On globalThis for the same reason as the run state: one registry, however
// many copies of this module a bundler ends up with.
const STATE_KEY: unique symbol = Symbol.for("nuxt-task:queues");
const holder = globalThis as { [STATE_KEY]?: QueueState };

function createOutside(): QueueState["outside"] {
    try {
        const resource = new AsyncResource("nuxt-task:queues");
        return (fn) => resource.runInAsyncScope(fn);
    } catch {
        return (fn) => fn();
    }
}

function createState(): QueueState {
    return {
        loaders: new Map(),
        definitions: new Map(),
        config: undefined,
        consumer: undefined,
        outside: createOutside(),
    };
}

export function getQueueState(): QueueState {
    return (holder[STATE_KEY] ??= createState());
}

/** Drops all queue state. For tests; stop the consumer first. */
export function resetQueueState(): void {
    holder[STATE_KEY] = createState();
}

/**
 * Called by nuxt-task's server plugin with the queue files found at build
 * time.
 *
 * @param {Record<string, QueueLoader>} loaders - Each file's import, by name
 */
export function attachQueues(loaders: Record<string, QueueLoader>): void {
    const state = getQueueState();

    for (const [name, load] of Object.entries(loaders)) {
        state.loaders.set(name, load);
    }

    state.consumer?.wake();
}

export function queueNames(): string[] {
    const { loaders, definitions } = getQueueState();
    return [...new Set([...loaders.keys(), ...definitions.keys()])];
}

function isDefinition(value: unknown): value is QueueDefinition<any> {
    return (
        typeof value === "object"
        && value !== null
        && "name" in value
        && typeof value.name === "string"
        && "handler" in value
        && typeof value.handler === "function"
    );
}

/**
 * A queue's definition, importing its file the first time.
 *
 * @param {string} name - Queue name
 * @returns {Promise<QueueDefinition>} The definition
 * @throws {QueueNotFoundError} When no such queue exists
 */
export async function loadQueue(name: string): Promise<QueueDefinition<any>> {
    const state = getQueueState();
    const known = state.definitions.get(name);
    if (known) return known;

    const load = state.loaders.get(name);
    if (!load) throw new QueueNotFoundError(name);

    const definition = (await load()).default;

    if (!isDefinition(definition) || definition.name !== name) {
        throw new Error(
            `[ nuxt-task ] The queue file "${name}" must default-export `
            + `defineQueue("${name}", ...).`
        );
    }

    state.definitions.set(name, definition);
    return definition;
}
