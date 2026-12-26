// Lives in a Nuxt layer, and is imported only once a job is sent to it.
export default defineQueue<{ invoice: string }>('send-invoice', {
    concurrency: 1,
    maxAttempts: 2,
    handler: payload => ({ message: `sent ${payload.invoice}` }),
})
