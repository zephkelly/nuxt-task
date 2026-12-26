// Written by the module at build time, from the app's and its layers' server/queues.
declare module "#nuxt-task/queues" {
    export const queueLoaders: Record<string, () => Promise<{ default: unknown }>>;
}
