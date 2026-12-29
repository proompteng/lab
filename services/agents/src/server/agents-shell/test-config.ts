import { join } from 'node:path'

import { defaultAgentsShellConfigFromEnv } from './config'

export const testShellConfig = (env: NodeJS.ProcessEnv = {}) => {
  const root = env.AGENTS_SHELL_WORKSPACE_ROOT ?? '/workspace'
  return defaultAgentsShellConfigFromEnv({
    AGENTS_SHELL_WORKSPACE_ROOT: root,
    AGENTS_SHELL_REPOSITORY: 'proompteng/lab',
    AGENTS_SHELL_ORIGIN: join(root, 'proompteng', 'lab.git'),
    AGENTS_SHELL_CHECKOUT_PATH: join(root, 'lab'),
    AGENTS_SHELL_GIT_USER_NAME: 'Fixture Author',
    AGENTS_SHELL_OAUTH_ISSUER: 'https://auth.example.test/realms/platform',
    AGENTS_SHELL_RESOURCE: 'https://agents-shell.example.test/mcp',
    AGENTS_SHELL_INTEGRATIONS: 'memory,kubernetes,infrastructure,bmc,paperless,agent-runs,diagnostics,ontology',
    AGENTS_SHELL_PAPERLESS_URL: 'https://paperless.example.test',
    AGENTS_SHELL_PAPERLESS_TOKEN_FILE: join(root, 'paperless-token'),
    ...env,
  })
}
