import { createMemoryQueueDriver } from 'nuxt-task/runtime'

export default defineNitroPlugin(() => {
    configureQueues({ driver: createMemoryQueueDriver() })
})
