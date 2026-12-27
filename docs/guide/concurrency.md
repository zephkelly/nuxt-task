# Concurrency

Every task whose schedule matches a minute starts in that minute, however many there are. Each may open database connections, so a busy minute can take the ones your requests need.

`configureTaskConcurrency` limits how many scheduled runs work at once. Install it once per process:

```ts
// server/plugins/task-concurrency.ts
import { configureTaskConcurrency } from 'nuxt-task/runtime'

export default defineNitroPlugin(() => {
  configureTaskConcurrency({ maxScheduled: 4 })
})
```

With it, a fifth run waits until one of the four ends, first come, first served.

- **The wait has a limit.** After `maxWaitMs` (default 30 s) a run starts anyway, over the limit. Handlers that never return can therefore slow the other tasks down but never stop them.
- **A run keeps its place until it ends**, its retries and the waits between them included. A run that times out gives its place up, although its handler may still be going.
- **A waiting run is already an open run.** Its `task:run:start` has fired, `isTaskRunning()` is true for it, and its duration includes the wait.
- **Only runs a schedule started wait and count.** A run started with `triggerTask()` starts at once, and so does one started inside another run, which could otherwise wait on its own parent.
- **Queue jobs have their own limit**, the `concurrency` of each queue.
- A run that starts while a retry policy's [gate](./retries.md#the-gate) is open waits for the gate first, then for its place.

`configureTaskConcurrency(null)` lifts the limit. Everything here is per process, so each replica has its own.

## Reference

```ts
interface TaskConcurrency {
  maxScheduled: number // 1 or more
  maxWaitMs?: number   // 30000
}
```
