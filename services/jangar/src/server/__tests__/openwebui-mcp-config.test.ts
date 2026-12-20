import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { buildCodexClientOptions } from '~/server/codex-client'
import { resolveCodexClientConfig } from '~/server/runtime-tooling-config'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, '../../../../..')
const OPENWEBUI_VALUES_PATH = resolve(REPO_ROOT, 'argocd/applications/jangar/openwebui-values.yaml')

const EXPECTED_OPENRESEARCH_URL = 'http://openresearch-library.openresearch.svc.cluster.local:8080/mcp'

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

type JsonRpcMessage = {
  jsonrpc?: string
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: Record<string, unknown>
}

type CapturedTool = {
  name?: string
  type?: string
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

const readRequestBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })

const listenServer = (server: http.Server): Promise<number> =>
  new Promise((resolvePort, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null
      if (!address) {
        rejectListen(new Error('Failed to bind local test server'))
        return
      }
      resolvePort(address.port)
    })
  })

const closeServer = (server: http.Server): Promise<void> =>
  new Promise((resolveClose) => {
    server.close(() => resolveClose())
  })

const hasCodexBinary = spawnSync('codex', ['--version'], { stdio: 'ignore' }).status === 0

describe('Open WebUI and Codex OpenResearch MCP configuration', () => {
  it('registers openresearch in Open WebUI TOOL_SERVER_CONNECTIONS without altering existing servers or auth', () => {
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
    expect(connections).toHaveLength(3)

    const ids = connections.map((connection) => connection.info.id)
    expect(new Set(ids).size).toBe(3)
    expect(ids).toEqual(['agents', 'atlas', 'openresearch'])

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

    const openresearch = byId.get('openresearch')
    expect(openresearch).toBeDefined()
    expect(openresearch).toMatchObject({
      type: 'mcp',
      url: EXPECTED_OPENRESEARCH_URL,
      path: '',
      auth_type: 'none',
      key: '',
      config: { enable: true, access_grants: [] },
      info: { id: 'openresearch' },
    })
    expect(openresearch?.info.name.trim().length).toBeGreaterThan(0)
    expect(openresearch?.info.description.trim().length).toBeGreaterThan(0)
    expect(Object.keys(openresearch ?? {}).sort()).toEqual([
      'auth_type',
      'config',
      'info',
      'key',
      'path',
      'type',
      'url',
    ])

    const parsedUrl = new URL(openresearch?.url ?? '')
    expect(parsedUrl.username).toBe('')
    expect(parsedUrl.password).toBe('')
    expect(parsedUrl.search).toBe('')
    expect(parsedUrl.hash).toBe('')

    expect(openresearch?.url).toBe(resolveCodexClientConfig({}).openresearchMcpUrl)
  })

  it.runIf(hasCodexBinary)(
    'activates openresearch MCP in real codex app-server and exposes tools without credentials',
    async () => {
      const receivedMcpMethods: string[] = []
      const authorizationHeadersSeen: string[] = []
      let capturedTools: string[] = []
      let resolveTurnRequest: (() => void) | null = null
      const turnRequestCaptured = new Promise<void>((resolveCapture) => {
        resolveTurnRequest = resolveCapture
      })

      const mcpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          const authHeader = req.headers.authorization
          if (authHeader) authorizationHeadersSeen.push(authHeader)
          const body = await readRequestBody(req)
          res.writeHead(200, { 'content-type': 'application/json' })
          if (!body.trim()) {
            res.end('{}')
            return
          }
          const msg = JSON.parse(body) as JsonRpcMessage
          if (msg.method) receivedMcpMethods.push(msg.method)

          if (msg.method === 'initialize') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'openresearch', version: '1.0.0' },
                },
              }),
            )
            return
          }

          if (msg.method === 'tools/list') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: 'openresearch_search',
                      description: 'Search OpenResearch papers',
                      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
                    },
                    {
                      name: 'openresearch_paper',
                      description: 'Read an OpenResearch paper',
                      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
                    },
                    {
                      name: 'research_contribute',
                      description: 'Contribute evidence to OpenResearch',
                      inputSchema: { type: 'object', properties: { claim: { type: 'string' } }, required: ['claim'] },
                    },
                  ],
                },
              }),
            )
            return
          }

          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? 1, result: {} }))
        })()
      })

      const responsesServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          const body = await readRequestBody(req)
          if (req.url === '/v1/responses' && body.trim()) {
            const parsed = JSON.parse(body) as { tools?: CapturedTool[] }
            capturedTools = (parsed.tools ?? []).flatMap((tool) => {
              const label = tool.name ?? tool.type
              return label ? [label] : []
            })
            resolveTurnRequest?.()
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp_orx_test',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    id: 'msg_orx_test',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'ok' }],
                  },
                ],
              },
            })}\n\n`,
          )
          res.end()
        })()
      })

      const home = mkdtempSync(resolve(tmpdir(), 'openresearch-client-'))
      let child: ChildProcessWithoutNullStreams | null = null
      try {
        const mcpPort = await listenServer(mcpServer)
        const responsesPort = await listenServer(responsesServer)
        const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
        const llmBaseUrl = `http://127.0.0.1:${responsesPort}/v1`

        const clientOptions = buildCodexClientOptions(
          { defaultModel: 'qwen38-flash-next-flamingo' },
          {
            JANGAR_FLAMINGO_MODEL: 'qwen38-flash-next-flamingo',
            JANGAR_FLAMINGO_REASONING_EFFORT: 'low',
            OPENAI_API_BASE_URL: llmBaseUrl,
            AGENTS_MCP_URL: 'http://127.0.0.1:1/mcp',
            JANGAR_ATLAS_MCP_URL: 'http://127.0.0.1:1/mcp',
            OPENRESEARCH_MCP_URL: mcpUrl,
          },
        )

        const args = ['--sandbox', 'danger-full-access']
        for (const override of clientOptions.cliConfigOverrides) {
          args.push('-c', override)
        }
        args.push('--ask-for-approval', 'never', '--model', clientOptions.defaultModel, 'app-server')

        child = spawn(clientOptions.binaryPath, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH, CODEX_HOME: home, HOME: home },
          cwd: home,
        })
        const pendingMessages: JsonRpcMessage[] = []
        const listeners = new Set<(msg: JsonRpcMessage) => void>()
        let buffer = ''

        child.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          while (true) {
            const newlineIdx = buffer.indexOf('\n')
            if (newlineIdx < 0) break
            const line = buffer.slice(0, newlineIdx).trim()
            buffer = buffer.slice(newlineIdx + 1)
            if (!line) continue
            const msg = JSON.parse(line) as JsonRpcMessage
            pendingMessages.push(msg)
            for (const listener of listeners) listener(msg)
          }
        })

        const waitForMessage = (
          predicate: (msg: JsonRpcMessage) => boolean,
          description: string,
          timeoutMs = 10_000,
        ): Promise<JsonRpcMessage> => {
          const existing = pendingMessages.find(predicate)
          if (existing) return Promise.resolve(existing)
          return new Promise((resolveMsg, rejectMsg) => {
            const timer = setTimeout(() => {
              listeners.delete(onMessage)
              rejectMsg(new Error(`Timed out waiting for ${description}`))
            }, timeoutMs)
            const onMessage = (msg: JsonRpcMessage) => {
              if (!predicate(msg)) return
              clearTimeout(timer)
              listeners.delete(onMessage)
              resolveMsg(msg)
            }
            listeners.add(onMessage)
          })
        }

        const send = (payload: JsonRpcMessage) => {
          child?.stdin.write(`${JSON.stringify(payload)}\n`)
        }

        send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'openwebui-mcp-config-test', version: '0.1.0' }, capabilities: {} },
        })
        await waitForMessage((msg) => msg.id === 1 && Boolean(msg.result), 'initialize response')

        send({ jsonrpc: '2.0', method: 'initialized', params: {} })
        send({
          jsonrpc: '2.0',
          id: 2,
          method: 'thread/start',
          params: {
            model: clientOptions.defaultModel,
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
            config: clientOptions.threadConfig,
          },
        })

        const threadResponse = await waitForMessage(
          (msg) => msg.id === 2 && Boolean(msg.result),
          'thread/start response',
        )
        const thread = threadResponse.result?.thread as { id?: string } | undefined
        const threadId = thread?.id
        expect(threadId).toBeTruthy()

        await waitForMessage(
          (msg) =>
            msg.method === 'mcpServer/startupStatus/updated' &&
            msg.params?.name === 'openresearch' &&
            msg.params?.status === 'ready',
          'openresearch MCP server ready status',
        )

        send({
          jsonrpc: '2.0',
          id: 3,
          method: 'turn/start',
          params: {
            threadId,
            input: [{ type: 'text', text: 'check tools', text_elements: [] }],
          },
        })

        await Promise.race([
          turnRequestCaptured,
          new Promise<never>((_, rejectTimeout) => {
            setTimeout(() => rejectTimeout(new Error('Timed out waiting for model /v1/responses request')), 10_000)
          }),
        ])

        expect(receivedMcpMethods).toEqual(
          expect.arrayContaining(['initialize', 'notifications/initialized', 'tools/list']),
        )
        expect(authorizationHeadersSeen).toEqual([])
        expect(capturedTools).toContain('mcp__openresearch')
      } finally {
        if (child && child.exitCode === null) {
          child.kill()
        }
        await Promise.all([closeServer(mcpServer), closeServer(responsesServer)])
        rmSync(home, { recursive: true, force: true })
      }
    },
    15_000,
  )
})
