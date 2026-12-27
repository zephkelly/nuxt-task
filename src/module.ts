import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
    defineNuxtModule,
    addServerPlugin,
    createResolver,
    addServerImports,
    getLayerDirectories,
    updateRuntimeConfig,
} from "@nuxt/kit";
import { join, resolve } from "pathe";

import {
    moduleConfiguration,
    ModuleConfiguration,
    DEFAULT_MODULE_OPTIONS,
    RUNTIME_CONFIG_KEY,
} from "./runtime/config";

import {
    dedupeTasks,
    nameQueues,
    scanTaskDirectories,
} from "./runtime/utils/scanTasks";
import { extractTaskMetas } from "./runtime/utils/extractTaskMeta";
import type { TaskMetaInfo } from "./runtime/utils/extractTaskMeta";

import type {
    FlexibleTimezoneOptions,
    StrictTimezoneOptions,
} from "./runtime/utils/timezone";

import type { StorageType } from "./runtime/storage";
import type { TaskInfo } from "./runtime/server/runs/types";
import {
    isScheduleParked,
    resolveCustomTimezone,
} from "./runtime/server/runs/schedule";

/** The run API's exports, auto-imported in the server context. */
export const RUN_API_IMPORTS = [
    "triggerTask",
    "getCurrentTaskRun",
    "getRunningTasks",
    "isTaskRunning",
    "listTasks",
    "nextRun",
    "configureTaskRetry",
    "createRetryGate",
    "configureTaskConcurrency",
    "TaskAlreadyRunningError",
    "TaskNotFoundError",
] as const;

/** The queue API's exports, auto-imported the same way. */
export const QUEUE_API_IMPORTS = [
    "defineQueue",
    "useQueue",
    "configureQueues",
    "wakeQueues",
    "listQueues",
    "createPostgresQueueDriver",
] as const;

export interface BaseModuleOptions {
    serverTasks?: boolean;
    clientTasks?: boolean;
    tasksDir?: string;
    /**
     * Auto-import the run API (`triggerTask`, `listTasks`, `nextRun`, ...)
     * in the server context. Set false if the names clash with your own and
     * import from `nuxt-task/runtime` instead. Default true.
     */
    autoImports?: boolean;
    experimental?: {
        tasks?: boolean;
    };
    storage?: {
        type?: StorageType;
        config?: Record<string, any>;
    };
}

export type ModuleOptions = BaseModuleOptions & {
    timezone: FlexibleTimezoneOptions | StrictTimezoneOptions;
};

export default defineNuxtModule<ModuleOptions>({
    meta: {
        name: "nuxt-task",
        configKey: "nuxtTask",
        compatibility: {
            nuxt: "^3.10.0 || ^4.0.0",
        },
    },
    defaults: DEFAULT_MODULE_OPTIONS,
    async setup(moduleOptions, nuxt) {
        const resolver = createResolver(import.meta.url);

        await setupModuleBasics(moduleOptions, nuxt, resolver);

        if (moduleOptions.experimental?.tasks) {
            await setupExperimentalTasks(moduleOptions, nuxt, resolver);
        } else {
            await setupCustomTasks(moduleOptions, nuxt, resolver);
        }

        setupQueues(nuxt);

        if (import.meta.test) {
            console.log(
                "Skipping custom scheduler plugin in test environment"
            );
            return;
        }

        if (!moduleOptions.experimental?.tasks) {
            addServerPlugin(resolver.resolve("./runtime/plugin"));
        } else {
            addServerPlugin(resolver.resolve("./runtime/server/plugins/native"));
        }

        addServerPlugin(resolver.resolve("./runtime/server/plugins/queues"));

        nuxt.hook("nitro:build:before", () => {
            if (nuxt.options._prepare || nuxt.options._start) {
                return;
            }

            if (nuxt.options.dev) {
                if (!moduleOptions.experimental?.tasks) {
                    console.log(
                        "%c[ NUXT-TASK ]",
                        "color: black; background-color: rgb(9, 195, 81) font-weight: bold; font-size: 1.15rem;",
                        "🕒 Registering custom task scheduler"
                    );
                } else {
                    console.log(
                        "%c[ NUXT-TASK ]",
                        "color: black; background-color: rgb(9, 195, 81) font-weight: bold; font-size: 1.15rem;",
                        "🕒 Using native task scheduler"
                    );
                }
            }
        });
    },
});

async function setupModuleBasics(
    moduleOptions: ModuleOptions,
    nuxt: any,
    resolver: any
) {
    // Keyed by the shared constant so the publish site and the runtime read
    // site cannot drift apart again.
    updateRuntimeConfig({
        [RUNTIME_CONFIG_KEY]: moduleOptions,
    });
    moduleConfiguration.setModuleOptions(moduleOptions);

    // Warn, never throw: these checks are advisory, and a hard failure here
    // would break configurations that work today.
    if (!ModuleConfiguration.validateModuleOptions(moduleOptions)) {
        console.warn(
            "[ nuxt-task ] Module options look invalid. "
            + "The module will continue with the options as given."
        );
    }

    if (moduleOptions.clientTasks) {
        console.warn(
            "[ nuxt-task ] `clientTasks` is not implemented and has no "
            + "effect. It is deprecated and will be removed in a future "
            + "major release."
        );
    }

    // Set up aliases
    const runtimePath = resolver.resolve("./runtime");
    nuxt.options.alias["#nuxt-task"] = runtimePath;
    nuxt.options.alias["#tasks"] = join(nuxt.options.buildDir, "tasks.virtual");

    // defineTaskHandler is not auto-imported: import it from
    // "nuxt-task/handler" or "#nuxt-task". The run API is.
    const runApiPath = resolver.resolve("./runtime/server/runs/index");
    const queueApiPath = resolver.resolve("./runtime/server/queues/index");

    if (moduleOptions.autoImports !== false) {
        addServerImports(
            RUN_API_IMPORTS.map((name) => ({ name, from: runApiPath }))
        );
        addServerImports(
            QUEUE_API_IMPORTS.map((name) => ({ name, from: queueApiPath }))
        );
    }

    // Load the NitroRuntimeHooks augmentation into the server's types, so
    // `nitroApp.hooks.hook("task:run:finish", ...)` is typed without an
    // import.
    // @ts-ignore
    nuxt.hook("nitro:prepare:types", ({ references }) => {
        references.push({
            path: resolver.resolve("./runtime/server/runs/types"),
        });
        references.push({
            path: resolver.resolve("./runtime/server/queues/types"),
        });
    });

    // @ts-ignore
    nuxt.hook("prepare:types", ({ references }) => {
        references.push({
            path: resolve(nuxt.options.buildDir, "types/nuxt-task.d.ts"),
        });
    });

    // Transpile configuration
    nuxt.options.build = nuxt.options.build || {};
    nuxt.options.build.transpile = nuxt.options.build.transpile || [];
    nuxt.options.build.transpile.push("nuxt-task");
}

export async function setupExperimentalTasks(moduleOptions: ModuleOptions, nuxt: any, resolver: any) {
    nuxt.hook("nitro:config", async (nitroConfig: any) => {
        setupNitroBasics(nitroConfig, resolver);

        nitroConfig.experimental = nitroConfig.experimental || {};
        nitroConfig.experimental.tasks = true;

        // Configure Nitro's externals to ensure proper dependency tracing.
        // Tracing (vercel/nft) lets task files' node_modules dependencies
        // (including ones relying on Node globals like File/Blob) be traced
        // instead of bundled inline.
        nitroConfig.externals = nitroConfig.externals || {};

        // Only force NFT tracing for the production output. Nitro's dev preset
        // sets `externals.trace = false` on purpose: forcing it true makes
        // @vercel/nft trace the full node_modules graph of every task's imports
        // on each `nuxt dev` start — very slow with heavy imports and pointless
        // in dev (no traced .output is emitted). Production already traces
        // externals by default, so this only needs to be explicit for builds.
        if (!nuxt.options.dev) {
            nitroConfig.externals.trace = true;
        }

        await configureNitroTasks(moduleOptions, nitroConfig, nuxt);
    });
}

/**
 * Finds the queue files of the app and its layers, in both modes, and
 * publishes them as `#nuxt-task/queues`.
 */
export function setupQueues(nuxt: any) {
    nuxt.hook("nitro:config", async (nitroConfig: any) => {
        const dirs = await readableDirs(serverDirs(nuxt, "queues"));
        const queues = dedupeTasks(nameQueues(await scanTaskDirectories(dirs)), "queue");

        nitroConfig.virtual = nitroConfig.virtual || {};
        nitroConfig.virtual["#nuxt-task/queues"] = generateQueuesModule(queues);
    });
}

/**
 * Each file is imported when its queue is first used, so a queue's handler
 * and everything behind it cost nothing at boot.
 *
 * @param {Array<{ name: string, path: string }>} queues - The queue files
 * @returns {string} Source of the `#nuxt-task/queues` virtual module
 */
export function generateQueuesModule(
    queues: Array<{ name: string; path: string }>
): string {
    const entries = queues.map(({ name, path }) =>
        `    ${JSON.stringify(name)}: () => import(${JSON.stringify(path)}),\n`
    );

    return `export const queueLoaders = {\n${entries.join("")}};\n`;
}

export async function setupCustomTasks(moduleOptions: ModuleOptions, nuxt: any, resolver: any) {
    nuxt.hook("nitro:config", async (nitroConfig: any) => {
        setupNitroBasics(nitroConfig, resolver);
        await setupVirtualTasksModule(nuxt, nitroConfig, moduleOptions);
    });
}

function setupNitroBasics(nitroConfig: any, resolver: any) {
    // Use absolute path with .js extension for Nitro
    const runtimePath = resolver.resolve("./runtime");
    const typesPath = resolver.resolve("./runtime/types.js");

    nitroConfig.alias = nitroConfig.alias || {};
    nitroConfig.alias["#nuxt-task"] = runtimePath;

    nitroConfig.virtual = nitroConfig.virtual || {};
    nitroConfig.virtual["#nuxt-task/types"] = `export * from '${typesPath}'`;

    // Always present so the runtime plugins can import it; replaced with the
    // scanned registry once the tasks directory has been read.
    nitroConfig.virtual["#nuxt-task/registry"] = generateRegistryModule([]);
}

/**
 * Builds the runtime registry from statically extracted task metadata.
 * `parked` is decided by the scheduler that fires the task in this mode:
 * croner in native mode, the module's own calculator in custom mode.
 *
 * @param {TaskMetaInfo[]} taskMetas - Extracted metadata
 * @param {"native" | "custom"} mode - Execution mode
 * @param {ModuleOptions} options - Module options
 * @returns {TaskInfo[]} Registry entries
 */
export function buildTaskRegistry(
    taskMetas: TaskMetaInfo[],
    mode: "native" | "custom",
    options: ModuleOptions
): TaskInfo[] {
    return taskMetas.map((taskMeta) => {
        const taskOptions = taskMeta.options ?? {};

        return {
            name: taskMeta.name,
            metaName: taskMeta.metaName,
            description: taskMeta.description || undefined,
            schedule: taskMeta.schedule,
            options: taskOptions,
            parked: isScheduleParked(
                taskMeta.schedule,
                mode,
                mode === "custom"
                    ? resolveCustomTimezone(options, taskOptions.timezone)
                    : undefined,
                options
            ),
        };
    });
}

/**
 * @param {TaskInfo[]} entries - Registry entries
 * @returns {string} Source of the `#nuxt-task/registry` virtual module
 */
export function generateRegistryModule(entries: TaskInfo[]): string {
    return `export const taskRegistry = ${JSON.stringify(entries)};\n`;
}

/**
 * Resolves the directories task files are scanned from: the app's, then each
 * layer's, in Nuxt's priority order. These are the directories Nitro scans
 * too, but Nitro reads no schedule, so a layer left out here has tasks that
 * are registered and never fire.
 *
 * A relative `tasksDir` is resolved against every server directory; an
 * absolute one is the only directory scanned.
 *
 * @param {ModuleOptions} options - The module options
 * @param {any} nuxt - The Nuxt instance
 * @returns {string[]} Absolute paths, whether or not they exist
 */
export function resolveTaskDirs(options: ModuleOptions, nuxt: any): string[] {
    return serverDirs(nuxt, options.tasksDir || "tasks");
}

/** One directory under each server directory: the app's, then the layers'. */
function serverDirs(nuxt: any, name: string): string[] {
    const dirs = getLayerDirectories(nuxt).map((layer) =>
        resolve(layer.server, name)
    );

    return [...new Set(dirs)];
}

/** Those that exist. Most layers have none, so a missing one says nothing. */
async function readableDirs(dirs: string[]): Promise<string[]> {
    const readable: string[] = [];

    for (const dir of dirs) {
        try {
            await access(dir, constants.R_OK);
            readable.push(dir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                console.warn(`Cannot read directory ${dir}:`, error);
            }
        }
    }

    return readable;
}

/**
 * Finds every task file of the app and its layers. Most layers have no tasks
 * directory, so only finding none at all is worth a warning.
 */
async function findTasks(options: ModuleOptions, nuxt: any) {
    const dirs = resolveTaskDirs(options, nuxt);
    const readable = await readableDirs(dirs);

    if (readable.length === 0) {
        console.warn(
            `No tasks directory found at: ${dirs[0]}`
            + (dirs.length > 1 ? ", or in any layer" : "")
        );
    }

    return scanTaskDirectories(readable);
}

async function setupVirtualTasksModule(
    nuxt: any,
    nitroConfig: any,
    options: ModuleOptions
) {
    const tasks = dedupeTasks(await findTasks(options, nuxt));
    const virtualModule = generateVirtualTasksModule(tasks);
    const taskMetas = await extractTaskMetas(tasks);

    nitroConfig.virtual = nitroConfig.virtual || {};
    nitroConfig.virtual["#tasks"] = virtualModule;
    nitroConfig.virtual["#nuxt-task/registry"] = generateRegistryModule(
        buildTaskRegistry(taskMetas, "custom", options)
    );
}

/**
 * Format the build/dev-time task registration log line.
 *
 * When more than 3 tasks are registered we collapse the list into a simple
 * "N tasks registered" count; otherwise we list the task names. The stand-out
 * parts (the count, or the task names) are printed in green ANSI colour.
 */
function formatTaskRegistrationMessage(taskNames: string[]) {
    const green = (text: string) => `\x1b[1;32m${text}\x1b[0m`;

    if (taskNames.length > 3) {
        return `🔄 ${green(`${taskNames.length} tasks registered`)}`;
    }

    return `🔄 Registering tasks: ${green(taskNames.join(", "))}`;
}

/**
 * Build the `#tasks` virtual module for custom-scheduler mode.
 *
 * Each scanned task file is statically imported by its absolute path, so
 * Nitro's own build resolves its aliases (`~`, `#imports`, ...), auto-imports,
 * relative imports and node_modules exactly like any other server file. The
 * previous approach bundled + executed task files in a bare Node context at
 * config time, which silently dropped any task with a non-trivial import.
 */
export function generateVirtualTasksModule(
    tasks: Array<{ name: string; path: string }>
) {
    if (tasks.length > 0) {
        console.log(
            formatTaskRegistrationMessage(tasks.map((task) => task.name))
        );
    }

    // The scan already returns absolute paths with extensions, so we
    // import them directly (no re-join). JSON.stringify safely quotes the path;
    // pathe yields POSIX separators so there is no Windows backslash issue.
    const imports = tasks
        .map((task, i) => `import task_${i} from ${JSON.stringify(task.path)};`)
        .join("\n");
    const list = tasks.map((_, i) => `task_${i}`).join(", ");
    // Path names, index-aligned with taskDefinitions, so the custom
    // scheduler registers and reports each task by the name runTask uses.
    const names = JSON.stringify(tasks.map((task) => task.name));

    return `${imports}\n\nexport const taskDefinitions = [${list}];\n`
        + `export const taskNames = ${names};\n`;
}

/**
 * Warn about schedules that can never fire (`0 0 30 2 *`) or that Nitro will
 * reject outright.
 *
 * Validates with croner, the library Nitro actually schedules with, and never
 * with this module's own parser: the parser is stricter than croner and would
 * warn about expressions that run perfectly well (`@daily`, `0 0 * * 7`,
 * six-field). Warns only, never throws.
 */
export async function warnUnschedulableTasks(taskMetas: TaskMetaInfo[]) {
    let Cron: any;

    try {
        ({ Cron } = await import("croner"));
    }
    catch (error) {
        // croner ships with Nitro. If it cannot be resolved, skip the check
        // rather than failing a build over a diagnostic.
        return;
    }

    for (const taskMeta of taskMetas) {
        if (!taskMeta.schedule) continue;

        try {
            const cron = new Cron(taskMeta.schedule, { paused: true });

            if (cron.nextRun() === null) {
                console.warn(
                    `[ nuxt-task ] Task "${taskMeta.name}" is scheduled `
                    + `"${taskMeta.schedule}", which will never run.`
                );
            }

            cron.stop();
        }
        catch (error) {
            console.warn(
                `[ nuxt-task ] Task "${taskMeta.name}" has an invalid schedule `
                + `"${taskMeta.schedule}": ${(error as Error).message}`
            );
        }
    }
}

export async function configureNitroTasks(
    options: ModuleOptions,
    nitroConfig: any,
    nuxt: any
) {
    if (!options.experimental?.tasks) return;

    nitroConfig.tasks = nitroConfig.tasks || {};
    nitroConfig.scheduledTasks = nitroConfig.scheduledTasks || [];

    try {
        const tasks = await findTasks(options, nuxt);
        if (tasks.length === 0) return;

        // Read schedule/description statically (parse, don't execute) so task
        // files can use any import a Nitro server file supports. Nitro itself
        // builds `handler` below with full alias/auto-import resolution.
        const taskMetas = dedupeTasks(await extractTaskMetas(tasks));

        console.log(
            formatTaskRegistrationMessage(taskMetas.map((task) => task.name))
        );

        await warnUnschedulableTasks(taskMetas);

        const scheduledTasksMap = new Map<string, string[]>();

        for (const taskMeta of taskMetas) {
            // The scan already yields an absolute path with extension.
            const fullTaskPath = taskMeta.path;

            nitroConfig.tasks[taskMeta.name] = {
                name: taskMeta.name,
                description: taskMeta.description,
                handler: fullTaskPath,
            };

            if (taskMeta.schedule) {
                const cronExpression = taskMeta.schedule;
                const tasks = scheduledTasksMap.get(cronExpression) || [];
                tasks.push(taskMeta.name);
                scheduledTasksMap.set(cronExpression, tasks);
            }
        }

        const scheduledTasksObject = Array.from(
            scheduledTasksMap.entries()
        ).reduce((acc, [cron, tasks]) => {
            acc[cron] = tasks;
            return acc;
        }, {} as Record<string, string[]>);

        nitroConfig.scheduledTasks = scheduledTasksObject;

        nitroConfig.virtual = nitroConfig.virtual || {};
        nitroConfig.virtual["#nuxt-task/registry"] = generateRegistryModule(
            buildTaskRegistry(taskMetas, "native", options)
        );
    } catch (error) {
        console.warn("Error configuring Nitro tasks:", error);
        nitroConfig.tasks = {};
    }
}