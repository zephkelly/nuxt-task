import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPostgresQueueDriver, postgresQueueSql } from '../../../src/runtime/server/queues/drivers/postgres'
import type { ClaimedJob, NewQueueJob, QueueDriver } from '../../../src/runtime/server/queues/drivers/types'
import { describeDriver } from './driver-contract'

/**
 * On a Postgres of its own, made in a temporary folder and deleted after. It
 * listens on a socket in that folder only, so it can meet no other database.
 * POSTGRES_BIN picks the server; without it, the newest one installed.
 */
function findPostgres(): string | undefined {
    if (process.env.POSTGRES_BIN) return process.env.POSTGRES_BIN

    const roots = ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt']
    const found = roots
        .filter(root => existsSync(root))
        .flatMap(root => readdirSync(root).map(entry => join(root, entry, 'bin')))
        .filter(bin => existsSync(join(bin, 'initdb')) && existsSync(join(bin, 'pg_ctl')))
        .sort((a, b) => Number(/(\d+)\/bin$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\/bin$/.exec(b)?.[1] ?? 0))
    return found.at(-1)
}

const bin = findPostgres()

if (!bin) {
    console.warn('postgres.test.ts skipped: no Postgres server (initdb, pg_ctl) on this machine.')
}

describe.skipIf(!bin)('postgres driver', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuxt-task-pg-'))
    const data = join(dir, 'data')
    let pool: pg.Pool

    beforeAll(async () => {
        execFileSync(join(bin!, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-sync'], { stdio: 'ignore' })
        execFileSync(join(bin!, 'pg_ctl'), [
            '-D', data, '-w', '-l', join(dir, 'log'),
            '-o', `-c listen_addresses='' -c unix_socket_directories='${dir}' -c fsync=off`,
            'start',
        ], { stdio: 'ignore' })

        pool = new pg.Pool({ host: dir, user: 'postgres', database: 'postgres', max: 20 })
        pool.on('error', () => {})
        await pool.query('CREATE SCHEMA job')
        await pool.query(postgresQueueSql('job.queue'))
    }, 60_000)

    afterAll(async () => {
        // Bounded: a test stuck on a lock must not leave the server running.
        await Promise.race([pool?.end(), new Promise(resolve => setTimeout(resolve, 2000))])
        if (existsSync(join(data, 'postmaster.pid'))) {
            execFileSync(join(bin!, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { stdio: 'ignore' })
        }
        rmSync(dir, { recursive: true, force: true })
    })

    const driverOn = (client: { query: pg.Pool['query'] | pg.PoolClient['query'] }, notifyChannel?: string): QueueDriver =>
        createPostgresQueueDriver({
            // Rows alone, as nuxt-pg answers; the contract cases below use pg's own result.
            query: async (sql, params) => (await (client as pg.Pool).query(sql, params)).rows,
            table: 'job.queue',
            notifyChannel,
        })
    const newJob = (over: Partial<NewQueueJob> = {}): NewQueueJob => ({
        queue: 'mail', scope: 'here', payload: { data: { n: 1 } }, dedupeKey: null, delayMs: 0, expiresInMs: null, ...over,
    })
    const claimInput = { queue: 'mail', scope: 'here', limit: 5, maxAttempts: 3, leaseMs: 60_000 }

    describeDriver('postgres', async () => {
        await pool.query('TRUNCATE job.queue')
        return {
            driver: createPostgresQueueDriver({ query: (sql, params) => pool.query(sql, params), table: 'job.queue' }),
            pass: ms => new Promise(resolve => setTimeout(resolve, ms)),
            rows: async () => (await pool.query(
                `SELECT state, attempts, payload IS NOT NULL AS "hasPayload", last_error AS "lastError"
                 FROM job.queue ORDER BY created_at`,
            )).rows,
        }
    })

    describe('between processes', () => {
        const driver = () => driverOn(pool)
        const empty = () => pool.query('TRUNCATE job.queue')

        it('never gives two claimers the same job', async () => {
            await empty()
            await Promise.all(Array.from({ length: 200 }, (_, n) => driver().send(newJob({ payload: { data: n } }))))

            const claimed: ClaimedJob[] = []
            await Promise.all(Array.from({ length: 12 }, async () => {
                for (;;) {
                    const { jobs } = await driver().claim(claimInput)
                    if (jobs.length === 0) return
                    claimed.push(...jobs)
                }
            }))

            expect(new Set(claimed.map(j => j.id)).size).toBe(claimed.length)
            // A claimer can leave early while others hold every remaining row locked.
            const { jobs: rest } = await driver().claim({ ...claimInput, limit: 200 })
            expect(claimed.length + rest.length).toBe(200)
        })

        it('runs one job per key while senders, claimers and failures race', async () => {
            await empty()
            const inFlight = new Map<string, number>()
            let overlaps = 0
            let handled = 0
            let sending = true

            const senders = Array.from({ length: 4 }, async () => {
                for (let i = 0; i < 60; i++) {
                    await driver().send(newJob({ dedupeKey: `k${i % 3}`, payload: { data: i } }))
                }
            })
            const workers = Array.from({ length: 6 }, async (_, w) => {
                for (let idle = 0; sending || idle < 5;) {
                    const { jobs } = await driver().claim({ ...claimInput, limit: 2 })
                    idle = jobs.length === 0 ? idle + 1 : 0
                    await Promise.all(jobs.map(async (job) => {
                        const key = job.dedupeKey!
                        inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
                        if (inFlight.get(key)! > 1) overlaps++
                        await new Promise(resolve => setTimeout(resolve, 2))
                        inFlight.set(key, inFlight.get(key)! - 1)
                        handled++
                        if (handled % 3 === w % 3) {
                            await driver().requeue(job, { delayMs: 0, countAttempt: false, lastError: null })
                        }
                        else {
                            await driver().complete(job)
                        }
                    }))
                }
            })

            await Promise.all(senders)
            sending = false
            await Promise.all(workers)

            expect(overlaps).toBe(0)
            expect(handled).toBeGreaterThan(3)
            const { rows } = await pool.query(
                `SELECT dedupe_key, state, count(*)::int AS n FROM job.queue GROUP BY 1, 2 HAVING count(*) > 1`,
            )
            expect(rows).toEqual([])
        })

        it('sends inside the caller\'s transaction: nothing before commit, nothing after rollback', async () => {
            await empty()
            const client = await pool.connect()
            try {
                await client.query('BEGIN')
                await driverOn(client).send(newJob())
                expect((await driver().claim(claimInput)).jobs).toEqual([])
                await client.query('ROLLBACK')
                expect((await driver().claim(claimInput)).jobs).toEqual([])

                await client.query('BEGIN')
                await driverOn(client).send(newJob())
                await client.query('COMMIT')
                expect((await driver().claim(claimInput)).jobs).toHaveLength(1)
            }
            finally {
                client.release()
            }
        })

        it('is not held up by a sender that has replaced a job and not committed', async () => {
            await empty()
            await driver().send(newJob({ dedupeKey: 'k', expiresInMs: 1 }))
            const client = await pool.connect()
            try {
                await client.query('BEGIN')
                await driverOn(client).send(newJob({ dedupeKey: 'k' }))
                await driver().look('here', ['mail'])
                expect((await driver().claim(claimInput)).jobs).toEqual([])
                await client.query('COMMIT')
                expect((await driver().claim(claimInput)).jobs).toHaveLength(1)
            }
            finally {
                client.release()
            }
        })

        it('notifies the queue\'s name when the send commits', async () => {
            await empty()
            const listener = new pg.Client({ host: dir, user: 'postgres', database: 'postgres' })
            await listener.connect()
            const client = await pool.connect()
            try {
                const heard: Array<string | undefined> = []
                listener.on('notification', message => heard.push(message.payload))
                await listener.query('LISTEN job_queue')

                await client.query('BEGIN')
                await driverOn(client, 'job_queue').send(newJob())
                await listener.query('SELECT 1')
                expect(heard).toEqual([])
                await client.query('COMMIT')

                await expect.poll(() => heard).toEqual(['mail'])
            }
            finally {
                client.release()
                await listener.end()
            }
        })
    })

    it('makes a table without a schema too', async () => {
        await pool.query(postgresQueueSql('jobs'))
        const driver = createPostgresQueueDriver({ query: (sql, params) => pool.query(sql, params), table: 'jobs' })
        await driver.send(newJob())
        expect((await driver.claim(claimInput)).jobs).toHaveLength(1)
    })
})

describe('postgresQueueSql', () => {
    it('takes nothing but a plain table name', () => {
        expect(() => postgresQueueSql('job.queue; DROP TABLE x')).toThrow('not a plain table name')
        expect(() => createPostgresQueueDriver({ query: async () => [], table: '"Job"' })).toThrow('not a plain table name')
    })
})
