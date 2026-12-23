/** The parts of a Nuxt instance task discovery reads: the app, then its layers in priority order. */
export function mockNuxt(serverDir: string, layerServerDirs: string[] = []): any {
    const layer = (dir: string) => ({
        cwd: `${dir}/..`,
        config: { rootDir: `${dir}/..`, srcDir: `${dir}/..`, serverDir: dir },
    })
    const app = layer(serverDir)

    return {
        options: {
            dev: false,
            buildDir: '/build',
            alias: {},
            ...app.config,
            _layers: [app, ...layerServerDirs.map(layer)],
        },
    }
}
