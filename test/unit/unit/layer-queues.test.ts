import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'pathe'
import { setupQueues } from '../../../src/module'
import { mockNuxt } from '../mock-nuxt'

describe('queues in the app and its layers', () => {
    let dir: string
    let app: string
    let email: string
    let warnSpy: ReturnType<typeof vi.spyOn>

    async function writeQueue(path: string) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, 'export default defineQueue("x", {})\n')
        return path
    }

    async function virtualModule(): Promise<string> {
        const nuxt = mockNuxt(app, [email])
        let hook: any
        nuxt.hook = (_name: string, callback: any) => { hook = callback }
        setupQueues(nuxt)
        const config: any = {}
        await hook(config)
        return config.virtual['#nuxt-task/queues']
    }

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'nuxt-task-queues-'))
        app = join(dir, 'server')
        email = join(dir, 'layers/email/server')
        await mkdir(app, { recursive: true })
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(async () => {
        warnSpy.mockRestore()
        await rm(dir, { recursive: true, force: true })
    })

    it('finds both, each behind an import of its own', async () => {
        const one = await writeQueue(join(app, 'queues/image-process.ts'))
        const two = await writeQueue(join(email, 'queues/mailchimp-subscribe.ts'))

        expect(await virtualModule()).toBe([
            'export const queueLoaders = {',
            `    "image-process": () => import("${one}"),`,
            `    "mailchimp-subscribe": () => import("${two}"),`,
            '};',
            '',
        ].join('\n'))
    })

    it('says nothing in an app with no queues', async () => {
        expect(await virtualModule()).toBe('export const queueLoaders = {\n};\n')
        expect(warnSpy).not.toHaveBeenCalled()
    })

    it('joins a folder to the name with a dash', async () => {
        await writeQueue(join(app, 'queues/image/process.ts'))
        expect(await virtualModule()).toContain('"image-process": ')
    })

    it('uses the app\'s queue over a layer\'s of the same name, and says which was left out', async () => {
        const kept = await writeQueue(join(app, 'queues/mail.ts'))
        const left = await writeQueue(join(email, 'queues/mail.ts'))

        const source = await virtualModule()
        expect(source).toContain(kept)
        expect(source).not.toContain(left)
        expect(warnSpy.mock.calls.join()).toContain(`Duplicate queue name "mail": using ${kept}, ignoring ${left}`)
    })

    it('leaves out a file that cannot be a queue', async () => {
        await writeQueue(join(app, 'queues/sendMail.ts'))
        await writeQueue(join(app, 'queues/mail.types.ts'))

        expect(await virtualModule()).toBe('export const queueLoaders = {\n};\n')
        expect(warnSpy).toHaveBeenCalledTimes(2)
    })
})
