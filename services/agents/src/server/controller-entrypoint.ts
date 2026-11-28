import { startAgentsControllerServer } from './control-plane'
import { handleRunnerSteering } from './v1/steering'

if (import.meta.main) {
  const port = process.env.AGENTS_STEERING_RUNNER_PORT
  if (port) {
    const runner = Bun.serve({
      port: Number(port),
      hostname: '0.0.0.0',
      maxRequestBodySize: 4096,
      fetch: handleRunnerSteering,
    })
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
      process.once(signal, () => {
        void runner.stop(true)
      })
  }
  await startAgentsControllerServer()
}
