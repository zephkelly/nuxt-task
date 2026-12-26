import { defineNitroPlugin } from "nitropack/dist/runtime/plugin";
import { queueLoaders } from "#nuxt-task/queues";

import { attachQueues, getQueueState } from "../queues/state";
import { flushTaskRunHooks } from "../runs/hooks";

/**
 * Registers the queue files found at build time. Synchronous, and ahead of
 * the app's own plugins, so a queue exists by the time one calls
 * `configureQueues()`.
 */
export default defineNitroPlugin((nitroApp) => {
    attachQueues(queueLoaders);

    nitroApp.hooks.hook("close", async () => {
        await getQueueState().consumer?.stop();
        // The runs that just ended, whose hooks no earlier flush saw.
        await flushTaskRunHooks();
    });
});
