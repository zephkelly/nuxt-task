import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'pathe'
import { configureNitroTasks, setupCustomTasks } from '../../../src/module'
import { mockNuxt } from '../mock-nuxt'

/**
 * Tasks inside Nuxt layers. Nitro scans every layer's `server/tasks` itself
 * and registers what it finds with no schedule, so a layer task that
 * nuxt-task missed looked registered and never fired.
 */

const native: any = { experimental: { tasks: true } }
const custom: any = { experimental: { tasks: false }, timezone: { type: 'UTC' } }

describe('tasks in Nuxt layers', () => {
    let dir: string
    let app: string
    let billing: string
    let chat: string
    let warnSpy: ReturnType<typeof vi.spyOn>
    let logSpy: ReturnType<typeof vi.spyOn>

    async function writeTask(path: string, schedule = '0 3 * * *') {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, [
            `import { defineTaskHandler } from 'nuxt-task/handler'`,
            `export default defineTaskHandler({`,
            `    meta: { name: 'a-task', description: 'A task' },`,
            `    schedule: '${schedule}',`,
            `    async handler() { return { ok: true } },`,
            `})`,
            ``,
        ].join('\n'))
        return path
    }

    async function runNative(options = native) {
        const cfg: any = { handlers: [] }
        await configureNitroTasks(options, cfg, mockNuxt(app, [billing, chat]))
        return cfg
    }

    async function runCustom() {
        const nuxt = mockNuxt(app, [billing, chat])
        let hook: any
        nuxt.hook = (_name: string, cb: any) => { hook = cb }
        await setupCustomTasks(custom, nuxt, { resolve: (p: string) => p })
        const cfg: any = { handlers: [] }
        await hook(cfg)
        return cfg
    }

    const warnings = () => warnSpy.mock.calls.map((c: any[]) => c.join(' ')).join('\n')

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'nuxt-task-layers-'))
        app = join(dir, 'server')
        billing = join(dir, 'layers/billing/server')
        chat = join(dir, 'layers/chat/server')
        await mkdir(app, { recursive: true })
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(async () => {
        logSpy.mockRestore()
        warnSpy.mockRestore()
        await rm(dir, { recursive: true, force: true })
    })

    it('registers and schedules a layer\'s tasks beside the app\'s', async () => {
        await writeTask(join(app, 'tasks/cleanup.ts'), '0 1 * * *')
        const handler = await writeTask(join(billing, 'tasks/billing/reconcile.ts'), '0 1 * * *')
        await writeTask(join(chat, 'tasks/chat/sweep.ts'), '0 2 * * *')

        const cfg = await runNative()

        expect(cfg.tasks['billing:reconcile'].handler).toBe(handler)
        expect(cfg.scheduledTasks).toEqual({
            '0 1 * * *': ['cleanup', 'billing:reconcile'],
            '0 2 * * *': ['chat:sweep'],
        })
        expect(cfg.virtual['#nuxt-task/registry']).toContain('"name":"chat:sweep"')
    })

    it('names a layer task by its path under the layer\'s tasks folder, as Nitro does', async () => {
        await writeTask(join(billing, 'tasks/reconcile.ts'))

        expect(Object.keys((await runNative()).tasks)).toEqual(['reconcile'])
    })

    it('needs no tasks folder in the app, and says nothing about layers without one', async () => {
        await writeTask(join(billing, 'tasks/billing/reconcile.ts'))

        expect(Object.keys((await runNative()).tasks)).toEqual(['billing:reconcile'])
        expect(warnings()).toBe('')
    })

    it('warns once when neither the app nor any layer has a tasks folder', async () => {
        expect((await runNative()).tasks).toEqual({})
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnings()).toContain(join(app, 'tasks'))
    })

    it('uses the app\'s task over a layer\'s, and an earlier layer\'s over a later one\'s', async () => {
        const appTask = await writeTask(join(app, 'tasks/shared/one.ts'), '0 1 * * *')
        const layerTask = await writeTask(join(billing, 'tasks/shared/one.ts'), '0 2 * * *')
        const first = await writeTask(join(billing, 'tasks/shared/two.ts'), '0 3 * * *')
        await writeTask(join(chat, 'tasks/shared/two.ts'), '0 4 * * *')

        const cfg = await runNative()

        expect(cfg.tasks['shared:one'].handler).toBe(appTask)
        expect(cfg.tasks['shared:two'].handler).toBe(first)
        expect(cfg.scheduledTasks).toEqual({ '0 1 * * *': ['shared:one'], '0 3 * * *': ['shared:two'] })
        expect(warnings()).toContain(appTask)
        expect(warnings()).toContain(layerTask)
    })

    it('does not let a file that is not a task hide one that is', async () => {
        const handler = await writeTask(join(billing, 'tasks/shared/one.ts'))
        await writeFile(join(billing, 'tasks/shared/one.js'), 'export const helper = 1\n')

        const cfg = await runNative()

        expect(cfg.tasks['shared:one'].handler).toBe(handler)
        expect(cfg.scheduledTasks).toEqual({ '0 3 * * *': ['shared:one'] })
    })

    it('looks for a relative tasksDir in every layer', async () => {
        await writeTask(join(app, 'scheduled/cleanup.ts'))
        await writeTask(join(billing, 'scheduled/billing/reconcile.ts'))
        await writeTask(join(billing, 'tasks/ignored.ts'))

        const cfg = await runNative({ ...native, tasksDir: 'scheduled' })

        expect(Object.keys(cfg.tasks)).toEqual(['cleanup', 'billing:reconcile'])
    })

    it('scans an absolute tasksDir once and nothing else', async () => {
        await writeTask(join(dir, 'elsewhere/cleanup.ts'))
        await writeTask(join(billing, 'tasks/billing/reconcile.ts'))

        const cfg = await runNative({ ...native, tasksDir: join(dir, 'elsewhere') })

        expect(Object.keys(cfg.tasks)).toEqual(['cleanup'])
        expect(warnings()).toBe('')
    })

    it('gives the custom scheduler the same tasks, a shared name once', async () => {
        await writeTask(join(app, 'tasks/shared/one.ts'))
        await writeTask(join(billing, 'tasks/shared/one.ts'))
        const handler = await writeTask(join(billing, 'tasks/billing/reconcile.ts'))

        const cfg = await runCustom()

        expect(cfg.virtual['#tasks']).toContain('export const taskNames = ["shared:one","billing:reconcile"];')
        expect(cfg.virtual['#tasks']).toContain(JSON.stringify(handler))
        expect(cfg.virtual['#nuxt-task/registry']).toContain('"name":"billing:reconcile"')
    })
})
