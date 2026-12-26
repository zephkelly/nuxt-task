import { readdir } from 'node:fs/promises'
import { join } from 'pathe'

export type TaskFileInfo = {
  name: string
  path: string
  module: any
}

export function parseTaskName(relativePath: string): string {
        const normalizedPath = relativePath.replace(/\\/g, '/')

  const cleanPath = normalizedPath
                .replace(/^\/+|\/+$/g, '')
                .replace(/\/+/g, '/')

  const withoutExtension = cleanPath.replace(/\.[^/.]+$/, '')

  return withoutExtension.replace(/\//g, ':')
}

/**
 * Scans several tasks directories in the order given, each sorted by path.
 * Two files can share a task name here; `dedupeTasks` picks between them.
 */
export async function scanTaskDirectories(baseDirs: string[]) {
    const tasks: { name: string, path: string }[] = []

    for (const baseDir of baseDirs) {
        const found = await scanTasksDirectory(baseDir)
        tasks.push(...found.sort((a, b) => a.path.localeCompare(b.path)))
    }

    return tasks
}

/**
 * Keeps the first of the tasks that share a name: the app's over a layer's,
 * an earlier layer's over a later one's, as Nitro's own scan does, and by
 * path within a directory (`foo.js` beside `foo.ts`). Without this the
 * scheduled group holds the name once per file and one handler runs twice
 * on every fire.
 *
 * Warns rather than throws: configureNitroTasks swallows a throw, which would
 * silently disable every task.
 */
export function dedupeTasks<T extends { name: string, path: string }>(tasks: T[], kind = 'task'): T[] {
    const byName = new Map<string, T>()

    for (const task of tasks) {
        const kept = byName.get(task.name)

        if (kept) {
            console.warn(
                `[ nuxt-task ] Duplicate ${kind} name "${task.name}": using `
                + `${kept.path}, ignoring ${task.path}.`,
            )
            continue
        }

        byName.set(task.name, task)
    }

    return Array.from(byName.values())
}

/**
 * Turns scanned files into queues. A folder joins the name with a dash, where
 * a task's uses a colon: `image/process.ts` is the queue `image-process`. A
 * file whose name cannot be a queue's is left out with a warning.
 */
export function nameQueues(files: { name: string, path: string }[]) {
    return files.flatMap(({ name, path }) => {
        const queue = name.replace(/:/g, '-')

        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(queue)) {
            console.warn(
                `[ nuxt-task ] ${path} is not a queue: its name must be `
                + 'lower-case words joined by dashes.',
            )
            return []
        }

        return [{ name: queue, path }]
    })
}

export async function scanTasksDirectory(baseDir: string) {
        const tasks: { name: string, path: string }[] = []

  async function scanDir(dir: string) {
                const files = await readdir(dir, { withFileTypes: true })

    for (const file of files) {
                        const path = join(dir, file.name)

      if (file.isDirectory()) {
                                await scanDir(path)
      }
                        else if (
                                file.isFile()
        && (file.name.endsWith('.ts') || file.name.endsWith('.js'))
                        ) {
                                const relativePath = path.substring(baseDir.length + 1)
        const name = parseTaskName(relativePath)

        tasks.push({ name, path })
      }
                }
        }

        try {
                await scanDir(baseDir)
    return tasks
  }
        catch (error) {
                console.warn(`Failed to scan directory ${baseDir}:`, error)
    return []
  }
}
