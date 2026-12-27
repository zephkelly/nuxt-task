import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { configureTaskConcurrency, createTaskSlots } from '../../../src/runtime/server/runs/slots'
import { configureTaskRetry } from '../../../src/runtime/server/runs/retry'
import { resetTaskRuntime } from '../../../src/runtime/server/runs/state'
import { triggerTask } from '../../../src/runtime/server/runs/trigger'
import { getRunningTasks } from '../../../src/runtime/server/runs/registry'
import { moduleConfiguration, DEFAULT_MODULE_OPTIONS } from '../../../src/runtime/config'
import { createHarness, deferred, finishEvents, type Harness, type Mode } from './helpers'

const settle = () => new Promise(resolve => setImmediate(resolve))

describe('createTaskSlots', () => {
    afterEach(() => { vi.useRealTimers() })

    it('lets the waiting in first come, first served', async () => {
        const slots = createTaskSlots({ maxScheduled: 1 })
        const order: string[] = []
        const end = await slots.take()
        const second = slots.take().then((done) => { order.push('second'); return done })
        const third = slots.take().then((done) => { order.push('third'); return done })
        await settle()
        expect(order).toEqual([])

        end()
        const endSecond = await second
        endSecond()
        await third
        expect(order).toEqual(['second', 'third'])
    })

    it('starts a run that has waited too long, and counts it', async () => {
        vi.useFakeTimers()
        const slots = createTaskSlots({ maxScheduled: 1, maxWaitMs: 100 })
        const endFirst = await slots.take()
        const late = slots.take()
        await vi.advanceTimersByTimeAsync(100)
        const endLate = await late

        // Two are working where one is allowed: the next waits for both.
        const next = vi.fn()
        void slots.take().then(next)
        endFirst()
        await vi.advanceTimersByTimeAsync(0)
        expect(next).not.toHaveBeenCalled()
        endLate()
        await vi.advanceTimersByTimeAsync(0)
        expect(next).toHaveBeenCalledOnce()
    })

    it('counts a turn ended twice once', async () => {
        const slots = createTaskSlots({ maxScheduled: 1 })
        const end = await slots.take()
        end()
        end()
        await slots.take()
        const next = vi.fn()
        void slots.take().then(next)
        await settle()
        expect(next).not.toHaveBeenCalled()
    })

    it('refuses a limit that would stop every task', () => {
        for (const maxScheduled of [0, -1, Number.NaN]) {
            expect(() => createTaskSlots({ maxScheduled })).toThrow('maxScheduled must be 1 or more')
        }
    })
})

describe.each<Mode>(['native', 'custom'])('runs under a concurrency limit (%s mode)', (mode) => {
    let h: Harness
    let working = 0
    let most = 0

    /** A task that works until its gate opens, and counts how many work beside it. */
    const work = (name: string, gate: Promise<unknown>, extra: object = {}) => h.define(name, {
        ...extra,
        handler: async () => {
            most = Math.max(most, ++working)
            try {
                await gate
            }
            finally {
                working--
            }
            return { done: name }
        },
    })

    beforeEach(() => {
        h = createHarness(mode)
        working = 0
        most = 0
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        vi.restoreAllMocks()
        resetTaskRuntime()
        moduleConfiguration.setModuleOptions(DEFAULT_MODULE_OPTIONS)
    })

    it('works on so many at once, and gets through all of them', async () => {
        configureTaskConcurrency({ maxScheduled: 4 })
        const names = Array.from({ length: 9 }, (_, i) => `task${i}`)
        const gate = deferred()
        for (const name of names) work(name, gate.promise)

        const runs = names.map(name => h.fire(name))
        await settle()
        expect(working).toBe(4)
        // The waiting are open runs already, so nothing starts one of them twice.
        expect(getRunningTasks()).toHaveLength(9)

        gate.resolve()
        await Promise.all(runs)
        await h.flush()
        expect(most).toBe(4)
        expect(finishEvents(h).map(e => e.status)).toEqual(names.map(() => 'succeeded'))
    })

    it('gives the turn on when a run fails or times out', async () => {
        configureTaskConcurrency({ maxScheduled: 1 })
        h.define('broken', { handler: async () => { throw new Error('broken') } })
        work('stuck', new Promise(() => {}), { options: { timeout: 5 } })
        work('last', Promise.resolve())

        const [broken, stuck, last] = await Promise.allSettled([h.fire('broken'), h.fire('stuck'), h.fire('last')])

        expect([broken.status, stuck.status, last.status]).toEqual(['rejected', 'rejected', 'fulfilled'])
    })

    it('keeps its turn through its own retries', async () => {
        configureTaskConcurrency({ maxScheduled: 1 })
        configureTaskRetry({ retryIf: () => true, backoff: { baseMs: 1, maxMs: 1 } })
        const order: string[] = []
        h.define('flaky', {
            schedule: '0 0 1 1 *',
            handler: async () => {
                order.push('flaky')
                if (order.length < 3) throw new Error('again')
                return {}
            },
        })
        h.define('other', { schedule: '0 0 1 1 *', handler: async () => { order.push('other'); return {} } })

        await Promise.all([h.fire('flaky'), h.fire('other')])

        expect(order).toEqual(['flaky', 'flaky', 'flaky', 'other'])
    })

    it('never holds a run somebody started, or one inside another run', async () => {
        configureTaskConcurrency({ maxScheduled: 1 })
        const gate = deferred()
        const ran: string[] = []
        work('scheduled', gate.promise)
        h.define('child', { handler: async () => { ran.push('child'); return {} } })
        h.define('parent', { handler: async () => { ran.push('parent'); await triggerTask('child'); return {} } })

        const scheduled = h.fire('scheduled')
        await settle()
        await triggerTask('parent')
        expect(ran).toEqual(['parent', 'child'])
        expect(working).toBe(1)

        gate.resolve()
        await scheduled
    })

    it('runs everything at once with no limit, and again once one is lifted', async () => {
        for (const lifted of [false, true]) {
            if (lifted) {
                configureTaskConcurrency({ maxScheduled: 1 })
                configureTaskConcurrency(null)
            }
            const gate = deferred()
            const names = Array.from({ length: 6 }, (_, i) => `task${i}-${lifted}`)
            for (const name of names) work(name, gate.promise)
            const runs = names.map(name => h.fire(name))
            await settle()
            expect(working).toBe(6)
            gate.resolve()
            await Promise.all(runs)
        }
    })
})
