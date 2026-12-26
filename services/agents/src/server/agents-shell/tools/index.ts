import type { AgentsShellConfig, Integration } from '../config'
import type { EffectTool } from '../mcp-adapter'
import { createRuntimeTools, createTargetTools, createTrajectoryTools, createOntologyTools } from './introspection'
import { createAgentRunTools } from './agent-runs'
import { createBmcTools } from './bmc'
import { createFileTools } from './file'
import { createGitTools } from './git'
import { createInfrastructureTools } from './infrastructure'
import { createKubectlTools } from './kubectl'
import { createMemoryTools } from './memory'
import { createPatchTools } from './patch'
import { createPaperlessTools } from '../paperless'
import { createRepoSessionTools } from './repo-session'
import { createShellTools } from './shell'

const integrations: Record<Integration, () => EffectTool[]> = {
  memory: createMemoryTools,
  kubernetes: () => [...createKubectlTools(), ...createTargetTools()],
  infrastructure: createInfrastructureTools,
  bmc: createBmcTools,
  paperless: createPaperlessTools,
  'agent-runs': createAgentRunTools,
  diagnostics: createTrajectoryTools,
  ontology: createOntologyTools,
}

export const createAgentsShellTools = (config: AgentsShellConfig) => [
  ...createRepoSessionTools(),
  ...createFileTools(),
  ...createPatchTools(),
  ...createRuntimeTools(),
  ...createShellTools(),
  ...createGitTools(),
  ...Array.from(config.integrations).flatMap((group) => integrations[group]()),
]
