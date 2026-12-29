import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, '../../../../..')
const OPENWEBUI_VALUES_PATH = resolve(REPO_ROOT, 'argocd/applications/jangar/openwebui-values.yaml')

type ToolServerConnection = {
  type: string
  url: string
  path: string
  auth_type: string
  key: string
  headers?: unknown
  config: {
    enable: boolean
    access_grants: unknown[]
  }
  info: {
    id: string
    name: string
    description: string
  }
}

const parseExtraEnvVars = (yamlSource: string): Map<string, string> => {
  const envMap = new Map<string, string>()
  const lines = yamlSource.split(/\r?\n/)
  let inExtraEnvVars = false
  let currentName: string | null = null

  for (const line of lines) {
    if (!inExtraEnvVars) {
      if (line === 'extraEnvVars:') {
        inExtraEnvVars = true
      }
      continue
    }

    if (/^[a-zA-Z]/.test(line)) {
      break
    }

    const nameMatch = /^  - name:\s*(\S+)\s*$/.exec(line)
    if (nameMatch) {
      currentName = nameMatch[1] ?? null
      continue
    }

    if (!currentName) continue
    const valueMatch = /^    value:\s*(.+?)\s*$/.exec(line)
    if (valueMatch) {
      let raw = valueMatch[1] ?? ''
      if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
        raw = raw.slice(1, -1).replaceAll("''", "'")
      } else if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        raw = JSON.parse(raw) as string
      }
      envMap.set(currentName, raw)
      currentName = null
    }
  }

  return envMap
}

describe('Open WebUI MCP configuration', () => {
  it('exposes only the agents and atlas tool servers with the expected auth settings', () => {
    const yamlSource = readFileSync(OPENWEBUI_VALUES_PATH, 'utf8')
    const envVars = parseExtraEnvVars(yamlSource)

    expect(envVars.get('ENABLE_TOOL_SERVERS')).toBe('true')
    expect(envVars.get('WEBUI_AUTH')).toBe('false')
    expect(envVars.get('ENABLE_SIGNUP')).toBe('false')
    expect(envVars.get('WEBUI_URL')).toBe('https://openwebui.k8s.proompteng.ai')
    expect(envVars.get('DEFAULT_MODELS')).toBe('gpt-6.3-astra')
    expect(envVars.get('ENABLE_PERSISTENT_CONFIG')).not.toBe('false')

    const rawConnections = envVars.get('TOOL_SERVER_CONNECTIONS')
    expect(rawConnections).toBeDefined()
    const connections = JSON.parse(rawConnections ?? '[]') as ToolServerConnection[]
    expect(connections).toHaveLength(2)

    const ids = connections.map((connection) => connection.info.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids).toEqual(['agents', 'atlas'])

    const byId = new Map(connections.map((connection) => [connection.info.id, connection]))

    expect(byId.get('agents')).toMatchObject({
      type: 'mcp',
      url: 'http://agents.agents.svc.cluster.local/mcp',
      path: '',
      auth_type: 'none',
      key: '',
      config: { enable: true, access_grants: [] },
    })

    expect(byId.get('atlas')).toMatchObject({
      type: 'mcp',
      url: 'http://jangar.jangar.svc.cluster.local/mcp',
      path: '',
      auth_type: 'none',
      key: '',
      config: { enable: true, access_grants: [] },
    })
  })
})
