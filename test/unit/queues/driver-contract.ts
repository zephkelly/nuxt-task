import { beforeEach, describe, expect, it } from 'vitest'
import type { ClaimedJob, NewQueueJob, QueueDriver } from '../../../src/runtime/server/queues/drivers/types'

/**
 * The rules every driver keeps. Both drivers run the same cases, so what a
 * test on the memory driver shows holds for Postgres.
 */
export interface ContractDriver {
    driver: QueueDriver
    /** Lets the clock move on by this much, really or not. */
    pass: (ms: number) => Promise<void>
    /** Rows as they stand: state, attempts, whether a payload is kept. */
    rows: () => Promise<Array<{ state: string, attempts: number, hasPayload: boolean, lastError: string | null }>>
}

export function describeDriver(name: string, open: () => Promise<ContractDriver> | ContractDriver) {
    describe(`${name}: the rules of a driver`, () => {
        let t: ContractDriver

        beforeEach(async () => {
            t = await open()
        })

        const send = (job: Partial<NewQueueJob> = {}) => t.driver.send({
            queue: 'mail',
            scope: 'here',
            payload: { data: { n: 1 } },
            dedupeKey: null,
            delayMs: 0,
            expiresInMs: null,
            ...job,
        })
        const claim = async (over: Partial<Parameters<QueueDriver['claim']>[0]> = {}): Promise<ClaimedJob[]> =>
            (await t.driver.claim({ queue: 'mail', scope: 'here', limit: 10, maxAttempts: 3, leaseMs: 60_000, ...over })).jobs

        it('hands out a sent job once, with its payload and first attempt', async () => {
            const { id } = await send()

            const [job] = await claim()
            expect(job).toMatchObject({ id, payload: { data: { n: 1 } }, attempts: 1, lost: false, dedupeKey: null })
            expect(await claim()).toEqual([])
        })

        it('removes a completed job', async () => {
            await send()
            const [job] = await claim()
            await t.driver.complete(job!)
            expect(await t.rows()).toEqual([])
        })

        it('keeps scopes and queues apart', async () => {
            await send({ scope: 'elsewhere' })
            await send({ queue: 'other' })

            expect(await claim()).toEqual([])
            expect((await t.driver.look('here', ['mail', 'other'])).due).toEqual(['other'])
        })

        it('takes no more than the limit, oldest first', async () => {
            const first = await send()
            await t.pass(5)
            const second = await send()
            await t.pass(5)
            await send()

            expect((await claim({ limit: 2 })).map(j => j.id)).toEqual([first.id, second.id])
        })

        it('holds back a delayed job, and says how long is left', async () => {
            await send({ delayMs: 60_000 })

            const { jobs, nextInMs } = await t.driver.claim({ queue: 'mail', scope: 'here', limit: 1, maxAttempts: 3, leaseMs: 60_000 })
            expect(jobs).toEqual([])
            expect(nextInMs).toBeGreaterThan(50_000)
            expect(nextInMs).toBeLessThanOrEqual(60_000)

            const seen = await t.driver.look('here', ['mail'])
            expect(seen.due).toEqual([])
            expect(seen.nextInMs).toBeGreaterThan(50_000)
        })

        it('replaces a waiting job with the same key', async () => {
            const first = await send({ dedupeKey: 'k' })
            const second = await send({ dedupeKey: 'k', payload: { data: { n: 2 } } })

            expect(second.id).toBe(first.id)
            const jobs = await claim()
            expect(jobs).toHaveLength(1)
            expect(jobs[0]!.payload).toEqual({ data: { n: 2 } })
        })

        it('runs one job of a key at a time', async () => {
            await send({ dedupeKey: 'k' })
            const [running] = await claim()
            await send({ dedupeKey: 'k', payload: { data: { n: 2 } } })

            expect(await claim()).toEqual([])
            await t.driver.complete(running!)
            expect((await claim())[0]!.payload).toEqual({ data: { n: 2 } })
        })

        it('drops a job on request when a newer one with its key is waiting', async () => {
            await send({ dedupeKey: 'k' })
            const [running] = await claim()
            expect(await t.driver.dropIfReplaced(running!)).toBe(false)

            await send({ dedupeKey: 'k' })
            expect(await t.driver.dropIfReplaced(running!)).toBe(true)
            expect((await t.rows()).map(r => r.state)).toEqual(['queued'])
        })

        it('never has two waiting jobs of a key, even when one is put back late', async () => {
            await send({ dedupeKey: 'k' })
            const [running] = await claim()
            await send({ dedupeKey: 'k', payload: { data: { n: 2 } } })

            await t.driver.requeue(running!, { delayMs: 0, countAttempt: true, lastError: 'Error' })

            const jobs = await claim()
            expect(jobs).toHaveLength(1)
            expect(jobs[0]!.payload).toEqual({ data: { n: 2 } })
        })

        it('counts an attempt on a retry and gives it back for a wait', async () => {
            await send()
            const [one] = await claim()
            await t.driver.requeue(one!, { delayMs: 0, countAttempt: true, lastError: 'FetchError 503' })
            expect(await t.rows()).toEqual([{ state: 'queued', attempts: 1, hasPayload: true, lastError: 'FetchError 503' }])

            const [two] = await claim()
            expect(two!.attempts).toBe(2)
            await t.driver.requeue(two!, { delayMs: 0, countAttempt: false, lastError: null })

            expect((await claim())[0]!.attempts).toBe(2)
        })

        it('gives a job whose lease ran out to the next claimer, and the first loses its hold', async () => {
            await send()
            const [first] = await claim({ leaseMs: 40 })
            await t.pass(80)

            expect((await t.driver.look('here', ['mail'])).due).toEqual(['mail'])
            const [second] = await claim()
            expect(second).toMatchObject({ id: first!.id, attempts: 2, lost: false })

            expect(await t.driver.renew(first!, 60_000)).toBe(false)
            await t.driver.complete(first!)
            await t.driver.bury(first!, { lastError: 'Error', keepPayload: true })
            expect((await t.rows()).map(r => r.state)).toEqual(['running'])
        })

        it('keeps a renewed lease', async () => {
            await send()
            const [job] = await claim({ leaseMs: 40 })
            expect(await t.driver.renew(job!, 60_000)).toBe(true)
            await t.pass(80)
            expect(await claim()).toEqual([])
        })

        it('marks a job lost when its process died on the last attempt', async () => {
            await send()
            await claim({ leaseMs: 40, maxAttempts: 1 })
            await t.pass(80)

            const [job] = await claim({ maxAttempts: 1 })
            expect(job).toMatchObject({ attempts: 1, lost: true })
        })

        it('drops a lost job when a newer one with its key is waiting', async () => {
            await send({ dedupeKey: 'k' })
            await claim({ leaseMs: 40 })
            await send({ dedupeKey: 'k', payload: { data: { n: 2 } } })
            await t.pass(80)

            expect((await t.driver.look('here', ['mail'])).due).toEqual(['mail'])
            const jobs = await claim()
            expect(jobs).toHaveLength(1)
            expect(jobs[0]).toMatchObject({ payload: { data: { n: 2 } }, attempts: 1 })
        })

        it('never hands out an expired job, and removes it at the next look', async () => {
            await send({ expiresInMs: 40 })
            await t.pass(80)

            expect(await claim()).toEqual([])
            expect((await t.driver.look('here', ['mail'])).due).toEqual([])
            expect(await t.rows()).toEqual([])
        })

        it('buries a job with or without its payload, and leaves it alone after', async () => {
            await send()
            await send()
            const [keep, clear] = await claim()
            await t.driver.bury(keep!, { lastError: 'Error', keepPayload: true })
            await t.driver.bury(clear!, { lastError: 'Error', keepPayload: false })

            const rows = await t.rows()
            expect(rows.map(r => r.state)).toEqual(['dead', 'dead'])
            expect(rows.map(r => r.hasPayload).sort()).toEqual([false, true])
            expect(await claim()).toEqual([])
            expect((await t.driver.look('here', ['mail'])).due).toEqual([])
        })

        it('lets a dead job\'s key be sent again', async () => {
            await send({ dedupeKey: 'k' })
            const [job] = await claim()
            await t.driver.bury(job!, { lastError: 'Error', keepPayload: true })
            await send({ dedupeKey: 'k' })
            expect(await claim()).toHaveLength(1)
        })

        it('cancels a waiting job by key, and not a running one', async () => {
            await send({ dedupeKey: 'k' })
            expect(await t.driver.cancel({ queue: 'mail', scope: 'here' }, 'k')).toBe(true)
            expect(await t.driver.cancel({ queue: 'mail', scope: 'here' }, 'k')).toBe(false)

            await send({ dedupeKey: 'k' })
            await claim()
            expect(await t.driver.cancel({ queue: 'mail', scope: 'here' }, 'k')).toBe(false)
        })
    })
}
