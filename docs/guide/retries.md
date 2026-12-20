# Retries

By default a task retries the way it always has: `maxRetries` attempts, `retryDelay` apart, whatever the error. That is fine for a flaky external API and wrong for an outage. When the database or a pooler drops every connection at once, every task on that tick fails together, retries together after the same fixed delay, and fails again if the dependency is still down.

A **retry policy** replaces that blind retry for the tasks it covers. Install it once per process:

```ts
// server/plugins/task-retry.ts
import { configureTaskRetry, createRetryGate } from 'nuxt-task/runtime'

export default defineNitroPlugin(() => {
  configureTaskRetry({
    retryIf: error => isConnectionError(error),
    enabled: task => !task.startsWith('billing:'),
    gate: createRetryGate({ probe: () => db.query('select 1') }),
  })
})
```

## What a policy changes

```text
task:run:start
  [gate open?] ── wait for it, up to the deadline
  attempt 1 ── fails ── retryIf? ── no ──► task:run:finish  status: 'failed'
                          │ yes
                          ├─ gate.trip(error)
                          ├─ task:run:attempt-failed  { retryInMs, deadline }
                          ├─ wait retryInMs (jittered backoff)
                          └─ wait for the gate, up to the deadline
  attempt 2 ── succeeds
task:run:finish   status: 'succeeded', run.attempt: 2
```

- **Only errors `retryIf` accepts are retried.** Everything else fails the run on its first attempt, even if the task sets `maxRetries`. A `retryIf` that throws counts as no.
- **Backoff is exponential with full jitter.** The delay before retry `n` is a random value up to `min(maxMs, baseMs * factor^(n-1))`, defaults 1 s, 30 s and 2. The jitter keeps tasks that failed together from retrying together.
- **A run never outlives its next tick.** A scheduled run stops retrying `marginMs` (default 5 s) before its task's next occurrence, and any run stops `maxMs` (default 10 minutes) after it started. No attempt starts if its backoff would end past that point. Nitro lets a task have only one run in flight, so a run still retrying at its next tick would swallow that tick. The deadline guarantees it never does.
- **Attempts are capped.** `maxAttempts` (default 6, the first attempt included) applies unless the task sets its own `maxRetries`, which wins.
- **A run that runs out fails with the real error.** The run's error is the last attempt's error, not a wrapper.

## The gate

`createRetryGate()` is a circuit breaker shared by every run that depends on the same thing.

- The first retryable failure **trips** it open.
- While it is open, **one probe** runs at a time, with jittered backoff (default 500 ms base, 15 s cap), however many runs are waiting. A probe still pending after `probeTimeoutMs` (default 5 s) counts as failed.
- **Probing stops when nobody is waiting**, so a long outage with no runs due costs nothing. The next run to arrive restarts it.
- **A run that starts while the gate is open waits** before its first attempt instead of adding another failure. If its deadline comes first it fails with `TaskRetryGateTimeoutError`, whose `cause` is the gate's last error.
- When a probe passes, the gate **closes and releases its waiters in batches**: `release.concurrency` (default 3) at a time, `release.staggerMs` (default 250 ms) apart. A dependency that has just come back is not met by every waiting run at once.
- `onChange(state, error)` is told when the gate opens and closes, for logging.

## Choosing tasks

A retry runs the handler again from the top, the same as the task's next tick arriving early. Cover a task when that is safe: catch-up jobs, sweeps, anything idempotent. Leave out one that could repeat an external side effect it keeps no record of (an email batch with no sent log).

- `enabled(task)` decides for tasks that say nothing. Absent, the policy covers every task.
- `options.retry: true` or `false` in a task file overrides `enabled` for that task.

Tasks the policy does not cover keep the legacy `maxRetries`/`retryDelay` behaviour, and the `task:run:attempt-failed` event carries `deadline: null` for them.

## Reference

```ts
interface TaskRetryPolicy {
  retryIf: (error: unknown, context: { task: string, attempt: number }) => boolean
  enabled?: (task: string) => boolean
  maxAttempts?: number                                   // 6
  backoff?: { baseMs?: number, maxMs?: number, factor?: number } // 1000, 30000, 2
  deadline?: { maxMs?: number, marginMs?: number }       // 600000, 5000
  gate?: TaskRetryGate
}

createRetryGate({
  probe: () => Promise<unknown>,
  probeTimeoutMs?: number,                               // 5000
  backoff?: { baseMs?, maxMs?, factor? },                // 500, 15000, 2
  release?: { concurrency?: number, staggerMs?: number }, // 3, 250
  onChange?: (state: 'open' | 'closed', error?: unknown) => void,
})
```

`retryDelayMs(attempt, backoff)` and `retryDeadline(run, deadline)` are exported for apps that want to show the numbers.

Everything here is per process, like the rest of the run API: each replica has its own policy and its own gate.
