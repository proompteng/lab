export {
  AgentsShellRunner,
  buildBearerChallenge,
  createAgentsShellRequestHandler,
  createAgentsShellServer,
  defaultAgentsShellConfigFromEnv,
  normalizeMcpAcceptHeader,
  oauthIdentityAllowed,
  oauthProtectedResourceMetadata,
  protectedResourceMetadataPath,
  protectedResourceMetadataUrl,
  resolveWorkspacePath,
  startAgentsShellServer,
  type AgentsShellConfig,
  type AuthContext,
} from './agents-shell'

import { defaultAgentsShellConfigFromEnv, startAgentsShellServer } from './agents-shell'
import { verifyCheckout } from './agents-shell/workspace'

if (import.meta.main) {
  const config = defaultAgentsShellConfigFromEnv()
  verifyCheckout(config.workspaceRoot, config.workspace)
  startAgentsShellServer(config)
}
