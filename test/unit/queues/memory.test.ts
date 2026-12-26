import { afterEach, beforeEach, vi } from 'vitest'
import { createMemoryQueueDriver } from '../../../src/runtime/server/queues/drivers/memory'
import { describeDriver } from './driver-contract'

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
})

describeDriver('memory', () => {
    const driver = createMemoryQueueDriver()

    return {
        driver,
        pass: async (ms) => {
            vi.advanceTimersByTime(ms)
        },
        rows: async () => driver.jobs.map(job => ({
            state: job.state,
            attempts: job.attempts,
            hasPayload: job.payload !== null,
            lastError: job.lastError,
        })),
    }
})
