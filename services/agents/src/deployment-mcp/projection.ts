import { DEPLOYMENT_MCP_BRIDGE, DEPLOYMENT_MCP_TOKEN_PATH } from './config'

export const deploymentMcpBridge = (url: string) => ({
  command: DEPLOYMENT_MCP_BRIDGE,
  env: {
    AGENTS_DEPLOYMENT_MCP_URL: url,
    AGENTS_DEPLOYMENT_MCP_TOKEN_PATH: DEPLOYMENT_MCP_TOKEN_PATH,
  },
})

export const deploymentMcpDescriptor = (url: string) => ({
  transport: 'streamable-http',
  url,
  tokenPath: DEPLOYMENT_MCP_TOKEN_PATH,
})

export const withDeploymentProtocol = (prompt: string) =>
  `AgentRun deployment protocol:
- An owner-approved deployment scope is attached to this run via the provider-neutral \`deployment\` MCP server.
- Never claim delivery from a clean Job exit alone. Always distinguish implementation, merge, CI, Kargo Freight/promotion, Argo reconciliation, workload rollout, and bounded runtime acceptance checks.
- Inspect release state first (\`deployment/inspect_release_status\`), recheck live state before any scoped sync or Kargo retry, execute approved bounded checks (\`deployment/run_application_checks\`), and report the durable receipt ID and any blockers.

${prompt}`
