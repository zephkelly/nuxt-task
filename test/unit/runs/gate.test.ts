import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { createRetryGate } from '../../../src/runtime/server/runs/gate'

const down = () => Promise.reject(new Error('refused'))

describe('createRetryGate', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('passes at once while closed, without probing', async () => {
        const probe = vi.fn(async () => {})
        const gate = createRetryGate({ probe })

        await expect(gate.pass(Date.now() + 1000)).resolves.toBe(true)
        expect(probe).not.toHaveBeenCalled()
    })

    it('runs one probe at a time for many waiters', async () => {
        let inFlight = 0
        let peak = 0
        let calls = 0
        const gate = createRetryGate({
            probe: async () => {
                calls++
                inFlight++
                peak = Math.max(peak, inFlight)
                await new Promise(resolve => setTimeout(resolve, 20))
                inFlight--
                if (calls < 3) throw new Error('refused')
            },
            backoff: { baseMs: 10, maxMs: 10 },
            random: () => 1,
            release: { concurrency: 10, staggerMs: 0 },
        })
        gate.trip(new Error('refused'))

        const passes = Array.from({ length: 8 }, () => gate.pass(Date.now() + 10_000))
        await vi.advanceTimersByTimeAsync(200)

        await expect(Promise.all(passes)).resolves.toEqual(Array(8).fill(true))
        expect(calls).toBe(3)
        expect(peak).toBe(1)
        expect(gate.isOpen).toBe(false)
    })

    it('releases waiters in staggered batches once the probe passes', async () => {
        const gate = createRetryGate({
            probe: async () => {},
            release: { concurrency: 2, staggerMs: 100 },
        })
        gate.trip(new Error('refused'))

        const passedAt: number[] = []
        const start = Date.now()
        const passes = Array.from({ length: 5 }, () =>
            gate.pass(start + 10_000).then(() => passedAt.push(Date.now() - start)))

        await vi.advanceTimersByTimeAsync(500)
        await Promise.all(passes)

        expect(passedAt).toEqual([0, 0, 100, 100, 200])
    })

    it('answers false at the deadline while the dependency stays down', async () => {
        const gate = createRetryGate({ probe: down, backoff: { baseMs: 10, maxMs: 10 } })
        gate.trip(new Error('refused'))

        const pass = gate.pass(Date.now() + 100)
        await vi.advanceTimersByTimeAsync(150)

        await expect(pass).resolves.toBe(false)
        expect(gate.isOpen).toBe(true)
        expect(gate.waiting).toBe(0)
    })

    it('answers false at once for a deadline already past', async () => {
        const gate = createRetryGate({ probe: down })
        gate.trip(new Error('refused'))

        await expect(gate.pass(Date.now() - 1)).resolves.toBe(false)
    })

    it('stops probing when nobody is waiting, and restarts on the next pass', async () => {
        const probe = vi.fn<() => Promise<unknown>>(down)
        const gate = createRetryGate({ probe, backoff: { baseMs: 10, maxMs: 10 }, random: () => 1 })
        gate.trip(new Error('refused'))

        const first = gate.pass(Date.now() + 25)
        await vi.advanceTimersByTimeAsync(100)
        await expect(first).resolves.toBe(false)
        const afterDeadline = probe.mock.calls.length

        await vi.advanceTimersByTimeAsync(1000)
        expect(probe.mock.calls.length).toBe(afterDeadline)

        probe.mockImplementation(async () => {})
        const second = gate.pass(Date.now() + 1000)
        await vi.advanceTimersByTimeAsync(10)
        await expect(second).resolves.toBe(true)
    })

    it('counts a hung probe as failed after probeTimeoutMs', async () => {
        let calls = 0
        const gate = createRetryGate({
            probe: () => {
                calls++
                return calls === 1 ? new Promise(() => {}) : Promise.resolve()
            },
            probeTimeoutMs: 50,
            backoff: { baseMs: 10, maxMs: 10 },
        })
        gate.trip(new Error('refused'))

        const pass = gate.pass(Date.now() + 1000)
        await vi.advanceTimersByTimeAsync(100)

        await expect(pass).resolves.toBe(true)
        expect(calls).toBe(2)
        expect((gate.lastError as Error).message).toContain('timed out')
    })

    it('tells onChange when it opens and closes, and survives a throwing listener', async () => {
        const changes: string[] = []
        const gate = createRetryGate({
            probe: async () => {},
            onChange: (state) => {
                changes.push(state)
                throw new Error('listener bug')
            },
        })

        gate.trip(new Error('refused'))
        gate.trip(new Error('refused again'))
        const pass = gate.pass(Date.now() + 1000)
        await vi.advanceTimersByTimeAsync(10)

        await expect(pass).resolves.toBe(true)
        expect(changes).toEqual(['open', 'closed'])
    })
})
