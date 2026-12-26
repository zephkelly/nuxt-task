# Queues

A queue takes work out of a request. The request sends a job and answers; a worker in the same server picks the job up, retries it if it fails, and gives it up after a set number of attempts. Jobs live in a table in your own Postgres database, so they survive a restart.

Use a [task](/guide/run-tracking) for work that happens on a schedule, and a queue for work that happens because something else did: an email after a sign-up, an image after an upload, a call to a slow API.

## Define a queue

One file per queue, in `server/queues`, named after the queue:

```ts
// server/queues/send-welcome.ts
import { z } from 'zod'

export default defineQueue('send-welcome', {
  schema: z.object({ userId: z.string() }),
  concurrency: 4,
  maxAttempts: 6,
  handler: async ({ userId }, job) => {
    await sendWelcomeEmail(userId, { signal: job.signal })
  },
})
```

Every Nuxt layer can have its own `server/queues`. If two files give the same name, the app's is used over a layer's, and the one left out is named in a warning at build time. A folder becomes part of the name: `image/process.ts` is `image-process`. A file is imported when its queue is first used, so a heavy handler costs nothing at boot.

| Option | |
| --- | --- |
| `concurrency` | Jobs of this queue one server process runs at once. |
| `maxAttempts` | Attempts before the job is dead, the first included. |
| `schema` | Anything with `parse`, such as a zod schema. Checked when the job is sent and again when it runs. |
| `timeout` | Longest one attempt may take, in milliseconds. Without one, a handler that never returns holds its place for good. |
| `sealed` | Encrypts the payload. See [Private payloads](#private-payloads). |
| `handler` | Does the work. Returning finishes the job, throwing retries it. |
| `onDead` | Called when the job is given up on. |

::: warning Every handler must be safe to run twice
A server can stop after a handler has done its work and before the job is removed. The job then runs again. Write results under a key taken from `job.id` or the payload, and check for them first where a repeat would matter.
:::

## Send a job

```ts
await useQueue('send-welcome').send({ userId }, {
  dedupeKey: userId,
  delaySeconds: 60,
  expiresInSeconds: 3600,
})
```

- **`dedupeKey`**: one job per key waits at a time, and one runs at a time, across every server process. Sending a key that is already waiting replaces that job, so the newest payload is the one that runs. If a running job fails while a newer one with its key is waiting, the older one is dropped.
- **`delaySeconds`**: up to 15 minutes. Use a scheduled task for anything later.
- **`expiresInSeconds`**: a job that has not run by then is dropped, without `onDead`. For things that stop being useful, such as a sign-in code.

`useQueue(name).cancel(dedupeKey)` drops a waiting job. One that is already running is left to finish.

A payload is stored as JSON and can be up to 256 KB. Store files elsewhere and send their key. What the schema returns is what gets stored, so fields it strips never reach the database.

## Set it up

Create the table in a migration of your own. `postgresQueueSql` returns the SQL:

```ts
import { postgresQueueSql } from 'nuxt-task/runtime'

await db.query('CREATE SCHEMA job')
await db.query(postgresQueueSql('job.queue'))
```

Copy its output into the migration if yours must never change after they have run. It needs Postgres 13 or later.

Then connect the queues in a server plugin:

```ts
// server/plugins/queues.ts
export default defineNitroPlugin(() => {
  configureQueues({
    driver: createPostgresQueueDriver({
      query: (sql, params) => db.query(sql, params),
      table: 'job.queue',
      notifyChannel: 'job_queue',
    }),
    scope: process.env.NODE_ENV === 'production' ? 'deployed' : `dev:${hostname()}`,
  })
})
```

- **`query`** is your own. nuxt-task opens no connection. If your `query` joins an open transaction by itself, so does `send()`: the job exists only if that transaction commits.
- **`notifyChannel`** makes a job start at once. Each send notifies the channel with the queue's name, so `LISTEN` on it and call `wakeQueues(payload)`. Call `wakeQueues()` with no name after the listener reconnects, to cover what it missed. Without a channel, a job waits for the next poll.
- **`scope`** keeps environments that share a database apart. A process only takes jobs sent under its own scope.

| Setting | Default | |
| --- | --- | --- |
| `scope` | `default` | |
| `pollMs` | 30000 | How often to look for work that no notice announced. One query covers every queue. |
| `leaseMs` | 60000 | How long a job stays claimed without word from its process. |
| `codec` | none | Encrypts the payloads of sealed queues. |
| `onError` | logs to the console | Told when the queue's own work fails, such as a claim. |

Until `configureQueues()` has run, `send()` throws `QueuesNotConfiguredError`. `configureQueues(null)` stops the process taking jobs.

## What happens to a job

```text
send ──► waiting ──► running ──► returned ──► removed
            ▲           │
            │           ├─ threw, attempts left ──► waits 5 s to 5 min
            ├───────────┤
            │           └─ job.runAgainIn(40) ────► waits 40 s, no attempt used
            │
            └── its process died: runs again when the lease ends

threw on the last attempt, or died on it ──► onDead ──► dead
```

- **Retries** wait 5 to 10 seconds after the first failure, doubling up to 5 minutes, with a random part so that jobs that failed together do not retry together.
- **A process that dies** loses its claim on a job after `leaseMs`, and another takes the job over. That counts as an attempt, so a job that crashes the server cannot do it for ever.
- **Dead jobs** stay in the table, with the error's name and code, until you delete them. `dead_at` says when.

### When the other side names the wait

An API that answers 429 often says when to come back. `runAgainIn` puts the job back until then without using up an attempt:

```ts
handler: async (payload, job) => {
  const response = await callApi(payload)
  if (response.status === 429) {
    job.runAgainIn(Number(response.headers.get('retry-after')))
    return
  }
}
```

The wait is at least 1 second and at most 12 hours. Nothing limits how many times a job can do this. Give the job `expiresInSeconds` if it should stop.

### Stopping a handler

`job.signal` aborts when the attempt runs past `timeout`, and when another process has taken the job over. nuxt-task cannot stop a handler itself, so pass the signal to anything slow. A handler that ignores it can still be running when the next attempt starts.

### When a job is dead

`onDead(payload, job)` is for undoing or reporting what the job was for, such as marking an upload failed. It runs before the job is marked, so like the handler it can run twice.

The `queue:job:dead` hook fires for every queue, for alerting in one place:

```ts
nitroApp.hooks.hook('queue:job:dead', ({ queue, jobId, attempts, lastError }) => {
  alertStaff(`${queue} gave up after ${attempts} attempts: ${lastError}`)
})
```

## Private payloads

A queue whose jobs hold an address or a code should be `sealed`:

```ts
configureQueues({
  driver,
  codec: {
    seal: plain => encrypt(plain, key),
    open: sealed => decrypt(sealed, key),
  },
})
```

The payload is then encrypted in the table, and a dead job keeps none. An error's message can quote what the payload held, so for a sealed queue the log and the run hooks get only its name and code, as a `SealedQueueJobError`. `onDead` still gets the real error. What the handler returns is passed to the hooks as it is, so return nothing private.

No queue, sealed or not, stores an error's message in the table.

## Runs

Every attempt is a [run](/guide/run-tracking) named `queue:<name>`, with `trigger: 'queue'` and the job's own `attempt` and `maxAttempts`. The run hooks, `getCurrentTaskRun()` and `getRunningTasks()` work as they do for tasks. An attempt that asked to run again finishes as `skipped`. A task retry policy does not apply to queues.

`listQueues()` returns the queues found at build time.

## Testing

The memory driver follows the same rules, except that a send joins no transaction:

```ts
import { configureQueues, createMemoryQueueDriver, useQueue } from 'nuxt-task/runtime'
import sendWelcome from '../server/queues/send-welcome'

const driver = createMemoryQueueDriver()
configureQueues({ driver, queues: [sendWelcome] })

await useQueue('send-welcome').send({ userId: '1' })
expect(driver.jobs).toHaveLength(1)
```

A driver is the `QueueDriver` interface, so jobs can be kept somewhere else.
