import { AsyncLocalStorage } from 'node:async_hooks'
import { createHooks } from 'hookable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
    configureQueues,
    createMemoryQueueDriver,
    defineQueue,
    listQueues,
    QueueJobLostError,
    QueueNotFoundError,
    QueuesNotConfiguredError,
    useQueue,
    wakeQueues,
    type DeadQueueJob,
    type MemoryQueueDriver,
    type QueueConfig,
    type QueueDefinition,
    type QueueJob,
    type QueueOptions,
} from '../../../src/runtime/server/queues'
import { queueRetryDelayMs } from '../../../src/runtime/server/queues/consumer'
import { describeError } from '../../../src/runtime/server/queues/errors'
import { attachQueues, getQueueState, resetQueueState } from '../../../src/runtime/server/queues/state'
import { attachTaskRuntime, resetTaskRuntime } from '../../../src/runtime/server/runs/state'
import { configureTaskRetry, flushTaskRunHooks, getCurrentTaskRun } from '../../../src/runtime/server/runs'
import type { TaskRunFinishEvent } from '../../../src/runtime/server/runs/types'
import { deferred } from '../runs/helpers'

let driver: MemoryQueueDriver
let finished: TaskRunFinishEvent[]
let dead: any[]
let errorLog: ReturnType<typeof vi.spyOn>

function queue<T>(name: string, options: Partial<QueueOptions<T>> & Pick<QueueOptions<T>, 'handler'>) {
    return defineQueue<T>(name, { concurrency: 1, maxAttempts: 3, ...options })
}

function configure(queues: QueueDefinition<any>[], config: Partial<QueueConfig> = {}) {
    configureQueues({ driver, queues, ...config })
}

/** Lets everything already due run, without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(1)
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    resetTaskRuntime()
    resetQueueState()
    driver = createMemoryQueueDriver()
    finished = []
    dead = []

    const hooks = createHooks<any>()
    hooks.hook('task:run:finish', (event: TaskRunFinishEvent) => {
        finished.push(event)
    })
    hooks.hook('queue:job:dead', (event: any) => {
        dead.push(event)
    })
    attachTaskRuntime({ nitroApp: { hooks } })
})

afterEach(async () => {
    configureQueues(null)
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('running jobs', () => {
    it('runs a sent job and removes it', async () => {
        const handler = vi.fn()
        configure([queue('mail', { handler })])

        const { id } = await useQueue('mail').send({ to: 1 })
        await settle()

        expect(handler).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledWith({ to: 1 }, expect.objectContaining({ id, queue: 'mail', attempt: 1, maxAttempts: 3 }))
        expect(driver.jobs).toEqual([])
    })

    it('never runs more than the queue\'s concurrency, and gets through them all', async () => {
        let open = 0
        let most = 0
        let done = 0
        configure([queue('mail', {
            concurrency: 3,
            handler: async () => {
                most = Math.max(most, ++open)
                await new Promise(resolve => setTimeout(resolve, 100))
                open--
                done++
            },
        })])

        await Promise.all(Array.from({ length: 10 }, () => useQueue('mail').send({})))
        await pass(1000)

        expect(most).toBe(3)
        expect(done).toBe(10)
    })

    it('does not let a full queue hold up another', async () => {
        const stuck = deferred()
        const handler = vi.fn()
        configure([queue('slow', { handler: () => stuck.promise }), queue('quick', { handler })])

        await useQueue('slow').send({})
        await useQueue('slow').send({})
        await useQueue('quick').send({})
        await settle()

        expect(handler).toHaveBeenCalledTimes(1)
        stuck.resolve()
    })

    it('runs one job of a key at a time, and only the newest of those waiting', async () => {
        const first = deferred()
        const seen: unknown[] = []
        configure([queue<number>('sync', {
            concurrency: 5,
            handler: (n) => {
                seen.push(n)
                return n === 1 ? first.promise : undefined
            },
        })])

        await useQueue('sync').send(1, { dedupeKey: 'k' })
        await settle()
        await useQueue('sync').send(2, { dedupeKey: 'k' })
        await useQueue('sync').send(3, { dedupeKey: 'k' })
        await settle()
        expect(seen).toEqual([1])

        first.resolve()
        await settle()
        expect(seen).toEqual([1, 3])
    })

    it('holds a delayed job until its time, not until the next poll', async () => {
        const handler = vi.fn()
        configure([queue('mail', { handler })])

        await useQueue('mail').send({}, { delaySeconds: 12 })
        await pass(11_900)
        expect(handler).not.toHaveBeenCalled()
        await pass(200)
        expect(handler).toHaveBeenCalledTimes(1)
    })

    it('drops a job that expired before it could run', async () => {
        const stuck = deferred()
        const seen: unknown[] = []
        const onDead = vi.fn()
        configure([queue<string>('mail', {
            onDead,
            handler: (what) => {
                seen.push(what)
                return stuck.promise
            },
        })])

        await useQueue('mail').send('first')
        await useQueue('mail').send('code', { expiresInSeconds: 60 })
        await pass(61_000)
        stuck.resolve()
        await pass(30_100)

        expect(seen).toEqual(['first'])
        expect(driver.jobs).toEqual([])
        expect(onDead).not.toHaveBeenCalled()
    })

    it('cancels a waiting job', async () => {
        const handler = vi.fn()
        configure([queue('mail', { handler })])

        await useQueue('mail').send({}, { dedupeKey: 'k', delaySeconds: 5 })
        expect(await useQueue('mail').cancel('k')).toBe(true)
        await pass(60_000)
        expect(handler).not.toHaveBeenCalled()
    })

    it('finds work nothing announced at the next poll', async () => {
        const handler = vi.fn()
        configure([queue('mail', { handler })])
        await settle()

        // As a send from another process with its notice lost.
        driver.onSend!(() => {})
        await useQueue('mail').send({})
        await pass(29_000)
        expect(handler).not.toHaveBeenCalled()
        await pass(1100)
        expect(handler).toHaveBeenCalledTimes(1)
    })

    it('claims only its own scope', async () => {
        const handler = vi.fn()
        configure([queue('mail', { handler })], { scope: 'dev:laptop' })
        await driver.send({ queue: 'mail', scope: 'deployed', payload: { data: 1 }, dedupeKey: null, delayMs: 0, expiresInMs: null })
        await pass(60_000)
        expect(handler).not.toHaveBeenCalled()

        await useQueue('mail').send({})
        await settle()
        expect(handler).toHaveBeenCalledTimes(1)
    })
})

describe('failures', () => {
    it('retries with growing waits from 5 seconds to 5 minutes', () => {
        const waits = (random: number) => [1, 2, 3, 6, 20].map(n => queueRetryDelayMs(n, () => random))
        expect(waits(0)).toEqual([5000, 10_000, 20_000, 150_000, 150_000])
        expect(waits(1)).toEqual([10_000, 20_000, 40_000, 300_000, 300_000])
    })

    it('waits out the backoff, then runs the same job again', async () => {
        const jobs: QueueJob[] = []
        configure([queue('mail', {
            handler: (_, job) => {
                jobs.push(job)
                if (job.attempt === 1) throw new Error('no')
            },
        })])

        await useQueue('mail').send({})
        await settle()
        expect(driver.jobs[0]).toMatchObject({ state: 'queued', attempts: 1, lastError: 'Error' })

        await pass(9900)
        expect(jobs).toHaveLength(1)
        await pass(200)
        expect(jobs.map(j => j.attempt)).toEqual([1, 2])
        expect(jobs[0]!.id).toBe(jobs[1]!.id)
        expect(driver.jobs).toEqual([])
    })

    it('is dead at maxAttempts, and tells onDead and the hook once', async () => {
        const failure = Object.assign(new Error('to a@b.co'), { name: 'FetchError', statusCode: 503 })
        const onDead = vi.fn<(payload: unknown, job: DeadQueueJob) => void>()
        const handler = vi.fn(() => {
            throw failure
        })
        configure([queue('mail', { handler, onDead })])

        const { id } = await useQueue('mail').send({ to: 1 })
        await pass(10 * 60_000)
        await flushTaskRunHooks()

        expect(handler).toHaveBeenCalledTimes(3)
        expect(onDead).toHaveBeenCalledTimes(1)
        expect(onDead).toHaveBeenCalledWith({ to: 1 }, { id, queue: 'mail', attempts: 3, dedupeKey: undefined, error: failure })
        expect(dead).toEqual([{ queue: 'mail', jobId: id, attempts: 3, lastError: 'FetchError 503' }])
        expect(driver.jobs).toMatchObject([{ state: 'dead', payload: { data: { to: 1 } }, lastError: 'FetchError 503' }])
    })

    it('still marks the job dead when onDead throws', async () => {
        configure([queue('mail', {
            maxAttempts: 1,
            handler: () => { throw new Error('no') },
            onDead: () => { throw new Error('nor this') },
        })])
        await useQueue('mail').send({})
        await settle()
        expect(driver.jobs[0]!.state).toBe('dead')
    })

    it('drops a failed job, and does not call onDead, when a newer one has its key', async () => {
        const first = deferred()
        const onDead = vi.fn()
        const seen: unknown[] = []
        configure([queue<number>('image', {
            maxAttempts: 1,
            onDead,
            handler: (n) => {
                seen.push(n)
                return n === 1 ? first.promise : undefined
            },
        })])

        await useQueue('image').send(1, { dedupeKey: 'avatar' })
        await settle()
        await useQueue('image').send(2, { dedupeKey: 'avatar' })
        first.reject(new Error('no'))
        await settle()

        expect(seen).toEqual([1, 2])
        expect(onDead).not.toHaveBeenCalled()
        expect(driver.jobs).toEqual([])
    })

    it('leaves the app\'s retry policy out of it', async () => {
        const retryIf = vi.fn(() => true)
        configureTaskRetry({ retryIf })
        const handler = vi.fn(() => { throw new Error('no') })
        configure([queue('mail', { handler })])

        await useQueue('mail').send({})
        await pass(9000)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(retryIf).not.toHaveBeenCalled()
    })

    it('aborts the signal of an attempt that ran out of time, and retries it', async () => {
        const jobs: QueueJob[] = []
        configure([queue('mail', {
            timeout: 2000,
            handler: (_, job) => {
                jobs.push(job)
                return job.attempt === 1 ? new Promise(() => {}) : undefined
            },
        })])

        await useQueue('mail').send({})
        await pass(2100)
        expect(jobs[0]!.signal.aborted).toBe(true)
        expect(driver.jobs[0]).toMatchObject({ state: 'queued', lastError: 'TaskTimeoutError' })
        await pass(10_100)
        expect(jobs).toHaveLength(2)
        expect(jobs[1]!.signal.aborted).toBe(false)
    })
})

describe('a wait the handler names', () => {
    it('runs again after that long and uses no attempt', async () => {
        const attempts: number[] = []
        const times: number[] = []
        const start = Date.now()
        configure([queue('cliniko', {
            maxAttempts: 1,
            handler: (_, job) => {
                attempts.push(job.attempt)
                times.push(Date.now() - start)
                if (attempts.length < 4) job.runAgainIn(40)
            },
        })])

        await useQueue('cliniko').send({})
        await pass(130_000)
        await flushTaskRunHooks()

        expect(attempts).toEqual([1, 1, 1, 1])
        expect(times.map(ms => Math.round(ms / 1000))).toEqual([0, 40, 80, 120])
        expect(finished.map(e => e.status)).toEqual(['skipped', 'skipped', 'skipped', 'succeeded'])
        expect(finished[0]!.result).toEqual({ skipped: true, runAgainInSeconds: 40 })
        expect(driver.jobs).toEqual([])
        expect(dead).toEqual([])
    })

    it('never goes round without a pause, and fails on a wait that is no number', async () => {
        const handler = vi.fn((_: unknown, job: QueueJob) => job.runAgainIn(Number(null)))
        const broken = vi.fn((_: unknown, job: QueueJob) => job.runAgainIn(Number.NaN))
        configure([queue('cliniko', { handler }), queue('other', { maxAttempts: 1, handler: broken })])

        await useQueue('cliniko').send({})
        await useQueue('other').send({})
        await pass(3500)

        expect(handler).toHaveBeenCalledTimes(4)
        expect(driver.jobs.find(j => j.queue === 'other')!.state).toBe('dead')
    })

    it('counts a throw after it as a failure', async () => {
        configure([queue('cliniko', {
            maxAttempts: 1,
            handler: (_, job) => {
                job.runAgainIn(40)
                throw new Error('no')
            },
        })])
        await useQueue('cliniko').send({})
        await settle()
        expect(driver.jobs[0]!.state).toBe('dead')
    })
})

describe('a process that died', () => {
    /** A job claimed by a process that then stopped. */
    async function abandoned(attempts: number, dedupeKey: string | null = null) {
        await driver.send({ queue: 'image', scope: 'default', payload: { data: 'photo' }, dedupeKey, delayMs: 0, expiresInMs: null })
        for (let i = 1; i <= attempts; i++) {
            await driver.claim({ queue: 'image', scope: 'default', limit: 1, maxAttempts: 9, leaseMs: 1000 })
            vi.advanceTimersByTime(1100)
        }
    }

    it('has its job run again', async () => {
        await abandoned(1)
        const handler = vi.fn()
        configure([queue('image', { handler })])
        await settle()
        expect(handler).toHaveBeenCalledWith('photo', expect.objectContaining({ attempt: 2 }))
    })

    it('has its job given up on at the cap, without running it: a job that crashes the server cannot loop', async () => {
        await abandoned(3)
        const handler = vi.fn()
        const onDead = vi.fn()
        configure([queue('image', { handler, onDead })])
        await settle()

        expect(handler).not.toHaveBeenCalled()
        expect(onDead).toHaveBeenCalledWith('photo', expect.objectContaining({ attempts: 3, error: expect.any(QueueJobLostError) }))
        expect(driver.jobs[0]).toMatchObject({ state: 'dead', lastError: 'QueueJobLostError' })
    })

    it('does not lose a job to it while the handler is alive and slow', async () => {
        const slow = deferred()
        const handler = vi.fn(() => slow.promise)
        configure([queue('image', { handler })])
        await useQueue('image').send({})

        await pass(10 * 60_000)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(driver.jobs[0]!.state).toBe('running')
        slow.resolve()
        await settle()
        expect(driver.jobs).toEqual([])
    })

    it('stops a handler whose job another process took, and records nothing for it', async () => {
        const slow = deferred()
        const jobs: QueueJob[] = []
        configure([queue('image', {
            handler: (_, job) => {
                jobs.push(job)
                return slow.promise
            },
        })])
        await useQueue('image').send({})
        await settle()

        Object.assign(driver.jobs[0]!, { leaseToken: 'theirs' })
        await pass(20_100)
        expect(jobs[0]!.signal.aborted).toBe(true)

        slow.reject(new Error('aborted'))
        await settle()
        expect(driver.jobs[0]).toMatchObject({ state: 'running', leaseToken: 'theirs' })
    })
})

describe('sealed queues', () => {
    const codec = {
        seal: (plain: string) => Buffer.from(plain).toString('base64'),
        open: (sealed: string) => Buffer.from(sealed, 'base64').toString(),
    }

    it('stores a payload only the codec can read, and hands the handler the original', async () => {
        const handler = vi.fn()
        configure([queue('login', { sealed: true, handler })], { codec })

        await useQueue('login').send({ to: 'a@b.co' }, { delaySeconds: 1 })
        expect(driver.jobs[0]!.payload).toEqual({ sealed: expect.any(String) })
        expect(JSON.stringify(driver.jobs)).not.toContain('a@b.co')

        await pass(1100)
        expect(handler).toHaveBeenCalledWith({ to: 'a@b.co' }, expect.anything())
    })

    it('keeps no payload on a dead job, and no message in the log, the hooks or the row', async () => {
        const onDead = vi.fn<(payload: unknown, job: DeadQueueJob) => void>()
        configure([queue('login', {
            sealed: true,
            maxAttempts: 1,
            onDead,
            handler: () => { throw Object.assign(new Error('a@b.co bounced'), { code: 'EENVELOPE' }) },
        })], { codec })

        await useQueue('login').send({ to: 'a@b.co' })
        await settle()
        await flushTaskRunHooks()

        expect(driver.jobs[0]).toMatchObject({ state: 'dead', payload: null, lastError: 'Error EENVELOPE' })
        expect(String(finished[0]!.error)).toBe('SealedQueueJobError: Error EENVELOPE')
        expect(errorLog.mock.calls.flat().map(String).join()).not.toContain('a@b.co')
        // The app's own code still gets the real one.
        expect(onDead.mock.calls[0]![0]).toEqual({ to: 'a@b.co' })
        expect(String(onDead.mock.calls[0]![1].error)).toContain('a@b.co bounced')
    })

    it('refuses to send without a codec', async () => {
        configure([queue('login', { sealed: true, handler: () => {} })])
        await expect(useQueue('login').send({})).rejects.toThrow('no codec')
        expect(driver.jobs).toEqual([])
    })
})

describe('runs', () => {
    it('makes each attempt a run named queue:<name>, with the job\'s own count', async () => {
        let inside: string | undefined
        configure([queue('mail', {
            handler: (_, job) => {
                inside = getCurrentTaskRun()?.name
                if (job.attempt === 1) throw new Error('no')
                return { message: 'sent' }
            },
        })])

        await useQueue('mail').send({})
        await pass(11_000)
        await flushTaskRunHooks()

        expect(inside).toBe('queue:mail')
        expect(finished.map(({ run, status }) => ({ name: run.name, trigger: run.trigger, attempt: run.attempt, maxAttempts: run.maxAttempts, status }))).toEqual([
            { name: 'queue:mail', trigger: 'queue', attempt: 1, maxAttempts: 3, status: 'failed' },
            { name: 'queue:mail', trigger: 'queue', attempt: 2, maxAttempts: 3, status: 'succeeded' },
        ])
        expect(finished[1]!.result).toEqual({ message: 'sent' })
        expect(finished[0]!.run.runId).not.toBe(finished[1]!.run.runId)
    })

    it('claims and runs outside the context of whoever sent the job', async () => {
        // As nuxt-pg: a query joins the transaction found in the async context.
        const transaction = new AsyncLocalStorage<string>()
        const contexts: Array<string | undefined> = []
        const claim = driver.claim
        driver.claim = (input) => {
            contexts.push(transaction.getStore())
            return claim(input)
        }
        configure([queue('mail', { handler: () => { contexts.push(transaction.getStore()) } })])
        await settle()

        await transaction.run('the request\'s', async () => {
            await useQueue('mail').send({})
            wakeQueues('mail')
            wakeQueues()
        })
        await pass(40_000)

        expect(contexts.length).toBeGreaterThan(2)
        expect(contexts.every(context => context === undefined)).toBe(true)
    })
})

describe('when the driver fails', () => {
    it('reports it and looks again at the next poll', async () => {
        const onError = vi.fn()
        const handler = vi.fn()
        const look = driver.look
        driver.look = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockImplementation(look)
        configure([queue('mail', { handler })], { onError })
        driver.onSend!(() => {})
        await useQueue('mail').send({})

        await settle()
        expect(onError).toHaveBeenCalledWith(expect.any(Error), 'looking for jobs')
        await pass(30_100)
        expect(handler).toHaveBeenCalledTimes(1)
    })

    it('goes on when onError itself throws', async () => {
        const claim = driver.claim
        driver.claim = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockImplementation(claim)
        const handler = vi.fn()
        configure([queue('mail', { handler })], { onError: () => { throw new Error('logger down') } })
        await useQueue('mail').send({})
        await pass(30_100)
        expect(handler).toHaveBeenCalledTimes(1)
    })

    it('keeps trying to record a finished job, so a dropped connection does not run it twice', async () => {
        const complete = driver.complete
        driver.complete = vi.fn()
            .mockRejectedValueOnce(new Error('connection lost'))
            .mockRejectedValueOnce(new Error('connection lost'))
            .mockImplementation(complete)
        const handler = vi.fn()
        configure([queue('mail', { handler })])

        await useQueue('mail').send({})
        await pass(120_000)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(driver.jobs).toEqual([])
    })
})

describe('stopping', () => {
    it('takes no more jobs and waits for the running one', async () => {
        const slow = deferred()
        const handler = vi.fn(() => slow.promise)
        configure([queue('mail', { handler })])
        await useQueue('mail').send({})
        await settle()
        await useQueue('mail').send({})

        let stopped = false
        void getQueueState().consumer!.stop().then(() => {
            stopped = true
        })
        await pass(1000)
        expect(stopped).toBe(false)

        slow.resolve()
        await settle()
        expect(stopped).toBe(true)
        await pass(60_000)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(driver.jobs).toMatchObject([{ state: 'queued', attempts: 0 }])
    })

    it('does not wait for ever', async () => {
        configure([queue('mail', { handler: () => new Promise(() => {}) })])
        await useQueue('mail').send({})
        await settle()
        const stop = getQueueState().consumer!.stop(5000)
        await pass(5000)
        await expect(stop).resolves.toBeUndefined()
    })

    it('hands back jobs claimed as it stopped', async () => {
        const claimed = deferred()
        const claim = driver.claim
        driver.claim = async (input) => {
            const result = await claim(input)
            await claimed.promise
            return result
        }
        const handler = vi.fn()
        configure([queue('mail', { handler })])
        await useQueue('mail').send({})
        await settle()

        const stop = getQueueState().consumer!.stop()
        claimed.resolve()
        await settle()
        await stop

        expect(handler).not.toHaveBeenCalled()
        expect(driver.jobs).toMatchObject([{ state: 'queued', attempts: 0 }])
    })
})

describe('sending', () => {
    // The shape of a zod object: unknown keys stripped, a wrong type thrown.
    const schema = {
        parse(input: unknown) {
            const { id } = input as { id?: unknown }
            if (typeof id !== 'string') throw new TypeError('id must be a string')
            return { id }
        },
    }

    it('checks the payload, and stores only what the schema lets through', async () => {
        const handler = vi.fn()
        configure([queue('mail', { schema, handler })])

        await expect(useQueue('mail').send({ id: 1 })).rejects.toThrow('id must be a string')
        await useQueue('mail').send({ id: 'x', secret: 'y' }, { delaySeconds: 1 })
        expect(driver.jobs.map(j => j.payload)).toEqual([{ data: { id: 'x' } }])
    })

    it('refuses a payload that could not be read back', async () => {
        const toNumber = { parse: (input: unknown) => {
            if (typeof input !== 'string') throw new TypeError('not text')
            return Number(input)
        } }
        configure([queue('mail', { schema: toNumber, handler: () => {} })])
        await expect(useQueue('mail').send('5')).rejects.toThrow('does not pass its own schema once stored')
    })

    it('fails a stored job that no longer fits, without quoting it', async () => {
        configure([queue('mail', { schema, maxAttempts: 1, handler: () => {} })])
        await driver.send({ queue: 'mail', scope: 'default', payload: { data: { id: 7 } }, dedupeKey: null, delayMs: 0, expiresInMs: null })
        await settle()
        await flushTaskRunHooks()
        expect(driver.jobs[0]).toMatchObject({ state: 'dead', lastError: 'QueuePayloadError' })
        expect(String(finished[0]!.error)).toBe('QueuePayloadError: A payload of queue "mail" could not be read.')
    })

    it('refuses more than 256 KB, a long delay and an empty key', async () => {
        configure([queue('mail', { handler: () => {} })])
        const { send } = useQueue('mail')
        await expect(send('x'.repeat(256 * 1024))).rejects.toThrow('over 256 KB')
        await expect(send({}, { delaySeconds: 901 })).rejects.toThrow('delaySeconds must be 0 to 900')
        await expect(send({}, { delaySeconds: Number.NaN })).rejects.toThrow('delaySeconds')
        await expect(send({}, { dedupeKey: '' })).rejects.toThrow('dedupeKey')
        await expect(send({}, { expiresInSeconds: 0 })).rejects.toThrow('expiresInSeconds')
        expect(driver.jobs).toEqual([])
    })

    it('says so when queues are not configured, or there is no such queue', async () => {
        await expect(useQueue('mail').send({})).rejects.toBeInstanceOf(QueuesNotConfiguredError)
        configure([])
        await expect(useQueue('mail').send({})).rejects.toBeInstanceOf(QueueNotFoundError)
    })
})

describe('queue files', () => {
    it('imports a file when its queue is first used, and not before', async () => {
        const handler = vi.fn()
        const load = vi.fn(async () => ({ default: queue('mail', { handler }) }))
        attachQueues({ mail: load })
        configure([])
        await pass(60_000)

        expect(listQueues()).toEqual([{ name: 'mail' }])
        expect(load).not.toHaveBeenCalled()

        await useQueue('mail').send({})
        await settle()
        expect(load).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledTimes(1)
    })

    it('refuses a file that defines another queue, or none', async () => {
        attachQueues({
            mail: async () => ({ default: queue('male', { handler: () => {} }) }),
            text: async () => ({ default: {} }),
        })
        configure([])
        await expect(useQueue('mail').send({})).rejects.toThrow('must default-export defineQueue("mail"')
        await expect(useQueue('text').send({})).rejects.toThrow('must default-export defineQueue("text"')
    })

    it('ignores a notice for a queue it does not have', async () => {
        const onError = vi.fn()
        configure([], { onError })
        wakeQueues('from-a-newer-build')
        await settle()
        expect(onError).not.toHaveBeenCalled()
    })

    it('refuses a bad name or limit', () => {
        const handler = () => {}
        expect(() => defineQueue('image.process', { concurrency: 1, maxAttempts: 1, handler })).toThrow('not a queue name')
        expect(() => defineQueue('image', { concurrency: 0, maxAttempts: 1, handler })).toThrow('concurrency')
        expect(() => defineQueue('image', { concurrency: 1, maxAttempts: 1.5, handler })).toThrow('maxAttempts')
    })
})

describe('describeError', () => {
    it('gives a name and code, and never a message', () => {
        expect(describeError(Object.assign(new Error('a@b.co'), { code: '23505' }))).toBe('Error 23505')
        expect(describeError(Object.assign(new Error('x'), { name: 'to a@b.co' }))).toBe('Error')
        expect(describeError('a@b.co')).toBe('Error')
    })
})
