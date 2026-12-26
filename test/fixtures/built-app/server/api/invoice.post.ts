export default defineEventHandler(async () => {
    const { id } = await useQueue<{ invoice: string }>('send-invoice').send({ invoice: 'INV-1' })
    return { id, queues: listQueues() }
})
