import { defineTaskHandler } from '#nuxt-task'

// Lives in a Nuxt layer. Nitro registers it by itself but knows no schedule,
// so it only fires if nuxt-task scanned the layer too.
export default defineTaskHandler({
    meta: {
        name: 'billing-reconcile',
        description: 'Scheduled task inside a layer',
    },
    schedule: '* * * * * *',
    handler: async () => {
        return { ok: true }
    },
})
