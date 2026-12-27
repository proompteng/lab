import { getSwarmStore } from '../swarm/resources'
import { startCombinedControllerRuntime } from './control-plane'

export default () => {
  if (!process.env.AGENTS_SWARM_RUNNER_URL) return
  // The HTTP deployment owns migrations in split mode, even when it does not accept runner traffic.
  void getSwarmStore().catch(() => console.error('[agents] swarm database initialization failed'))
  if (process.env.AGENTS_CONTROLLER_ENABLED === '1') startCombinedControllerRuntime()
}
