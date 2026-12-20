import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
    configureTaskRetry,
    resolveRetryPolicy,
    retryDeadline,
    retryDelayMs,
    type TaskRetryPolicy,
} from '../../../src/runtime/server/runs/retry'
import { createRetryGate } from '../../../src/runtime/server/runs/gate'
import { TaskRetryGateTimeoutError } from '../../../src/runtime/server/runs/errors'
import { resetTaskRuntime } from '../../../src/runtime/server/runs/state'
import { moduleConfiguration, DEFAULT_MODULE_OPTIONS } from '../../../src/runtime/config'
import { createHarness, finishEvents, type Harness, type Mode } from './helpers'

class Transient extends Error {
    constructor() {
        super('connection refused')
        this.name = 'Transient'
    }
}

const isTransient = (error: unknown) => error instanceof Transient

// A schedule whose next occurrence is months away, so the next-tick deadline never bites.
const FAR = '0 0 1 1 *'

describe('retryDelayMs', () => {
    it('grows exponentially, jittered between 1 and the ceiling', () => {
        const backoff = { baseMs: 100, maxMs: 10_000, factor: 2 }
        expect(retryDelayMs(1, backoff, () => 0.999999)).toBe(100)
        expect(retryDelayMs(3, backoff, () => 0.999999)).toBe(400)
        expect(retryDelayMs(3, backoff, () => 0.5)).toBe(200)
        expect(retryDelayMs(3, backoff, () => 0)).toBe(1)
    })

    it('never exceeds maxMs', () => {
        expect(retryDelayMs(20, { baseMs: 1000, maxMs: 30_000 }, () => 0.999999)).toBe(30_000)
    })
})

describe('retryDeadline', () => {
    const startedAt = new Date('2026-12-15T22:49:00.100Z')

    it('ends a scheduled run marginMs before its next tick', () => {
        const deadline = retryDeadline({ startedAt, schedule: '* * * * *', trigger: 'schedule' }, { marginMs: 5000 })
        expect(new Date(deadline).toISOString()).toBe('2026-12-15T22:49:55.000Z')
    })

    it('caps a scheduled run with a distant next tick at maxMs', () => {
        const deadline = retryDeadline({ startedAt, schedule: '0 3 * * *', trigger: 'schedule' }, { maxMs: 600_000 })
        expect(deadline).toBe(startedAt.getTime() + 600_000)
    })

    it('gives a manual run only the cap', () => {
        const deadline = retryDeadline({ startedAt, schedule: '* * * * *', trigger: 'manual' }, { maxMs: 120_000 })
        expect(deadline).toBe(startedAt.getTime() + 120_000)
    })

    it('falls back to the cap for a schedule croner rejects', () => {
        const deadline = retryDeadline({ startedAt, schedule: 'not a cron', trigger: 'schedule' }, { maxMs: 1000 })
        expect(deadline).toBe(startedAt.getTime() + 1000)
    })
})

describe('resolveRetryPolicy', () => {
    const policy: TaskRetryPolicy = { retryIf: () => true, enabled: task => task === 'yes' }

    it('follows enabled when the task says nothing', () => {
        expect(resolveRetryPolicy('yes', {}, policy)).toBe(policy)
        expect(resolveRetryPolicy('no', {}, policy)).toBeUndefined()
    })

    it('lets the task opt in or out', () => {
        expect(resolveRetryPolicy('no', { retry: true }, policy)).toBe(policy)
        expect(resolveRetryPolicy('yes', { retry: false }, policy)).toBeUndefined()
    })

    it('covers every task when enabled is absent, and none without a policy', () => {
        expect(resolveRetryPolicy('any', {}, { retryIf: () => true })).toBeDefined()
        expect(resolveRetryPolicy('any', {}, undefined)).toBeUndefined()
    })

    it('treats a throwing enabled as disabled', () => {
        expect(resolveRetryPolicy('any', {}, { retryIf: () => true, enabled: () => { throw new Error('x') } })).toBeUndefined()
    })
})

describe.each<Mode>(['native', 'custom'])('runs under a retry policy (%s mode)', (mode) => {
    let h: Harness
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        h = createHarness(mode)
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        errorSpy.mockRestore()
        resetTaskRuntime()
        moduleConfiguration.setModuleOptions(DEFAULT_MODULE_OPTIONS)
    })

    const fast = { baseMs: 1, maxMs: 2 }

    it('retries a retryable error within one run and reports the deadline', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: fast })
        let calls = 0
        h.define('flaky', {
            schedule: FAR,
            handler: async () => {
                calls++
                if (calls < 3) throw new Transient()
                return { done: true }
            },
        })

        await h.fire('flaky')
        await h.flush()

        const attempts = h.events.filter(e => e.hook === 'task:run:attempt-failed').map(e => e.event)
        expect(attempts.map(a => a.attempt)).toEqual([1, 2])
        expect(attempts[0].deadline).toBeInstanceOf(Date)
        const [finish] = finishEvents(h)
        expect(finish.status).toBe('succeeded')
        expect(finish.run.attempt).toBe(3)
        expect(finish.run.maxAttempts).toBe(6)
        expect(h.events.filter(e => e.hook === 'task:run:start')).toHaveLength(1)
    })

    it('fails at once on an error retryIf rejects, whatever maxRetries says', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: fast })
        let calls = 0
        h.define('bug', {
            schedule: FAR,
            options: { maxRetries: 4 },
            handler: async () => {
                calls++
                throw new TypeError('a bug')
            },
        })

        await expect(h.fire('bug')).rejects.toThrow('a bug')
        await h.flush()

        expect(calls).toBe(1)
        expect(finishEvents(h)[0].status).toBe('failed')
    })

    it('stops at maxAttempts and fails with the last real error', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: fast, maxAttempts: 3 })
        let calls = 0
        h.define('down', {
            schedule: FAR,
            handler: async () => {
                calls++
                throw new Transient()
            },
        })

        await expect(h.fire('down')).rejects.toBeInstanceOf(Transient)
        await h.flush()

        expect(calls).toBe(3)
        expect(finishEvents(h)[0].run.attempt).toBe(3)
    })

    it('starts no attempt whose backoff would end past the deadline', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: { baseMs: 5000, maxMs: 5000 }, deadline: { maxMs: 50 } })
        let calls = 0
        h.define('tight', {
            schedule: FAR,
            handler: async () => {
                calls++
                throw new Transient()
            },
        })

        await expect(h.fire('tight')).rejects.toBeInstanceOf(Transient)
        expect(calls).toBe(1)
    })

    it('leaves tasks the policy does not cover on the legacy path', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: fast, enabled: () => false })
        let calls = 0
        h.define('legacy', {
            schedule: FAR,
            options: { maxRetries: 1, retryDelay: 1 },
            handler: async () => {
                calls++
                throw new TypeError('any error')
            },
        })

        await expect(h.fire('legacy')).rejects.toThrow('any error')
        await h.flush()

        expect(calls).toBe(2)
        const [attempt] = h.events.filter(e => e.hook === 'task:run:attempt-failed').map(e => e.event)
        expect(attempt.retryInMs).toBe(1)
        expect(attempt.deadline).toBeNull()
    })

    it('honours options.retry: false', async () => {
        configureTaskRetry({ retryIf: isTransient, backoff: fast })
        let calls = 0
        h.define('optout', {
            schedule: FAR,
            options: { retry: false },
            handler: async () => {
                calls++
                throw new Transient()
            },
        })

        await expect(h.fire('optout')).rejects.toBeInstanceOf(Transient)
        expect(calls).toBe(1)
    })

    it('treats a throwing retryIf as no retry', async () => {
        configureTaskRetry({ retryIf: () => { throw new Error('broken classifier') }, backoff: fast })
        let calls = 0
        h.define('classifier', {
            schedule: FAR,
            handler: async () => {
                calls++
                throw new Transient()
            },
        })

        await expect(h.fire('classifier')).rejects.toBeInstanceOf(Transient)
        expect(calls).toBe(1)
    })

    it('trips the gate on a retryable failure and waits for it before retrying', async () => {
        let healthy = false
        let probes = 0
        const gate = createRetryGate({
            probe: async () => {
                probes++
                if (!healthy) throw new Transient()
            },
            backoff: fast,
            release: { concurrency: 1, staggerMs: 0 },
        })
        configureTaskRetry({ retryIf: isTransient, backoff: fast, gate })
        let calls = 0
        h.define('gated', {
            schedule: FAR,
            handler: async () => {
                calls++
                if (calls === 1) {
                    setTimeout(() => { healthy = true }, 30)
                    throw new Transient()
                }
                return { ok: true }
            },
        })

        await h.fire('gated')
        await h.flush()

        expect(calls).toBe(2)
        expect(probes).toBeGreaterThan(1)
        expect(gate.isOpen).toBe(false)
        expect(finishEvents(h)[0].status).toBe('succeeded')
    })

    it('makes a run that starts while the gate is open wait, and fail at its deadline untried', async () => {
        const gate = createRetryGate({ probe: async () => { throw new Transient() }, backoff: fast })
        gate.trip(new Transient())
        configureTaskRetry({ retryIf: isTransient, backoff: fast, gate, deadline: { maxMs: 40 } })
        let calls = 0
        h.define('blocked', {
            schedule: FAR,
            handler: async () => {
                calls++
                return { ok: true }
            },
        })

        const error = await h.fire('blocked').catch(e => e)
        await h.flush()

        expect(calls).toBe(0)
        expect(error).toBeInstanceOf(TaskRetryGateTimeoutError)
        expect(error.cause).toBeInstanceOf(Transient)
        expect(finishEvents(h)[0].status).toBe('failed')
    })
})
