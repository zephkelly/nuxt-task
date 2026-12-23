import { defineTaskHandler } from '#nuxt-task'

// On-demand only in practice (Sundays at midnight), so triggerTask() is the
// only thing that runs it during the test.
export default defineTaskHandler({
    meta: {
        name: 'weekly-report',
        description: 'Triggered by hand in the test',
    },
    schedule: '0 0 * * 0',
    handler: async () => {
        const run = getCurrentTaskRun()
        await new Promise(resolve => setTimeout(resolve, 50))
        return {
            currentName: run?.name,
            running: getRunningTasks().map(r => r.name),
            isRunning: isTaskRunning('reports:weekly'),
        }
    },
})
