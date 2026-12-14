import { MAX_RUNNER_ARTIFACT_BYTES } from '../runner-artifacts'
import { startAgentsControllerServer } from './control-plane'
import { startExecutionControllerServer } from './durable-agent-run/controller-http'
import { startProviderAdmissionServer } from './provider-auth/admission-webhook'
import { handleRunnerSteering } from './v1/steering'
import { startSwarmServer } from '../swarm/server'

if (import.meta.main && process.env.AGENTS_PROVIDER_ADMISSION_PORT) {
  startProviderAdmissionServer()
} else if (import.meta.main && process.env.AGENTS_SWARM_RUNNER_PORT) {
  startSwarmServer()
} else if (import.meta.main) {
  const port = process.env.AGENTS_STEERING_RUNNER_PORT
  if (port) {
    const runner = Bun.serve({
      port: Number(port),
      hostname: '0.0.0.0',
      maxRequestBodySize: MAX_RUNNER_ARTIFACT_BYTES,
      fetch: handleRunnerSteering,
    })
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
      process.once(signal, () => {
        void runner.stop(true)
      })
  }
  if (process.env.AGENTS_EXECUTION_CONTROLLER_PORT) {
    startExecutionControllerServer()
  }
  await startAgentsControllerServer()
}
