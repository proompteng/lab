import { testShellConfig } from './agents-shell/test-config'
import { encodeOutputCursor } from './agents-shell/jobs'
import childProcess, { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AgentsShellRunner,
  AuthVerifier,
  buildBearerChallenge,
  createAgentsShellRequestHandler,
  createAgentsShellServer,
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

const tempRoots: string[] = []
const connectedTransports = new Set<InMemoryTransport>()

const collectTypeScriptFiles = (root: string): string[] => {
  const files: string[] = []
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      files.push(...collectTypeScriptFiles(path))
    } else if (path.endsWith('.ts')) {
      files.push(path)
    }
  }
  return files
}

const makeConfig = (): AgentsShellConfig => {
  const root = join(tmpdir(), `agents-shell-${crypto.randomUUID()}`)
  mkdirSync(root, { recursive: true })
  tempRoots.push(root)
  return testShellConfig({
    AGENTS_SHELL_RESOURCE: 'https://agents-shell.example.test/mcp',
    AGENTS_SHELL_OAUTH_ISSUER: 'https://auth.example.test/realms/platform',
    AGENTS_SHELL_WORKSPACE_ROOT: root,
    AGENTS_SHELL_AUDIT_LOG_PATH: '',
    AGENTS_SHELL_ALLOWED_K8S_NAMESPACES: 'agents',
    AGENTS_SHELL_DEFAULT_TIMEOUT_SECONDS: '5',
    AGENTS_SHELL_MAX_TIMEOUT_SECONDS: '30',
  })
}

const makeAuth = (scopes = ['agents-shell.admin']): AuthContext => ({
  subject: 'user-1',
  email: 'greg@proompteng.ai',
  username: 'greg',
  scopes: new Set(scopes),
  payload: {
    sub: 'user-1',
    email: 'greg@proompteng.ai',
    preferred_username: 'greg',
    scope: scopes.join(' '),
  },
})

const adminScheme = [{ type: 'oauth2', scopes: ['agents-shell.admin', 'offline_access'] }]
const writeScheme = [{ type: 'oauth2', scopes: ['agents-shell.write', 'offline_access'] }]
const linkedOauthScheme = [{ type: 'oauth2', scopes: ['agents-shell.read', 'offline_access'] }]

const randomListenPort = () => 30_000 + Math.floor(Math.random() * 20_000)

const initializeRepoFixture = (config: AgentsShellConfig) => {
  const repo = join(config.workspaceRoot, 'lab')
  const remote = config.workspace.origin
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '--bare', remote])
  execFileSync('git', ['init', '-b', 'main', repo])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Agents Shell Test'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'agents-shell@example.test'])
  execFileSync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  execFileSync('git', ['-C', repo, 'add', 'README.md', '.gitignore'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'fixture'])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote])
  execFileSync('git', ['-C', repo, 'push', '-u', 'origin', 'main'])
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

const connectServer = async (config: AgentsShellConfig, auth = makeAuth(), runner = new AgentsShellRunner(config)) => {
  const server = createAgentsShellServer(config, runner, auth)
  const client = new Client({ name: 'agents-shell-test', version: '0.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  connectedTransports.add(clientTransport)
  const close = async () => {
    await client.close()
    connectedTransports.delete(clientTransport)
  }
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client, close }
}

type WireTool = Tool & { securitySchemes?: unknown }

const listToolsOnWire = async (config: AgentsShellConfig) => {
  const server = createAgentsShellServer(config, new AgentsShellRunner(config), makeAuth())
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  connectedTransports.add(clientTransport)
  await server.connect(serverTransport)

  return await new Promise<WireTool[]>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('timed out waiting for tools/list response')), 1000)
    clientTransport.onmessage = (message) => {
      clearTimeout(timeout)
      const tools = (message as { result?: { tools?: WireTool[] } }).result?.tools
      if (tools) resolve(tools)
      else reject(new Error('tools/list did not return a tool catalog'))
    }
    void clientTransport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).catch((error) => {
      clearTimeout(timeout)
      reject(error)
    })
  })
}

afterEach(async () => {
  try {
    // Closing either in-memory endpoint closes its peer as well.
    await Promise.all([...connectedTransports].map((transport) => transport.close()))
  } finally {
    connectedTransports.clear()
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

describe('agents-shell MCP OAuth metadata', () => {
  it('ignores Kubernetes service AGENTS_SHELL_PORT env when selecting its listen port', () => {
    expect(
      testShellConfig({
        AGENTS_SHELL_PORT: 'tcp://10.96.0.1:80',
      }).port,
    ).toBe(8080)

    expect(
      testShellConfig({
        AGENTS_SHELL_PORT: 'tcp://10.96.0.1:80',
        AGENTS_SHELL_LISTEN_PORT: '8090',
      }).port,
    ).toBe(8090)
  })

  it('publishes RFC 9728 protected-resource metadata for MCP OAuth 2.1 discovery', () => {
    const config = makeConfig()
    expect(protectedResourceMetadataPath(config.resource)).toBe('/.well-known/oauth-protected-resource/mcp')
    expect(protectedResourceMetadataUrl(config.resource)).toBe(
      'https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp',
    )
    expect(oauthProtectedResourceMetadata(config)).toEqual({
      resource: 'https://agents-shell.example.test/mcp',
      authorization_servers: ['https://auth.example.test/realms/platform'],
      scopes_supported: [
        'openid',
        'email',
        'profile',
        'offline_access',
        'agents-shell.read',
        'agents-shell.write',
        'agents-shell.admin',
      ],
      bearer_methods_supported: ['header'],
    })
    expect(buildBearerChallenge(config)).toBe(
      'Bearer resource_metadata="https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp", scope="openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin"',
    )
  })

  it('allows a configured Keycloak username when the token has no email claim', () => {
    const config = testShellConfig({
      AGENTS_SHELL_ALLOWED_EMAILS: 'greg@proompteng.ai',
      AGENTS_SHELL_ALLOWED_USERNAMES: 'greg',
    })

    expect(oauthIdentityAllowed(config, { subject: 'user-1', email: 'greg@proompteng.ai', username: null })).toBe(true)
    expect(oauthIdentityAllowed(config, { subject: 'user-2', email: null, username: 'greg' })).toBe(true)
    expect(oauthIdentityAllowed(config, { subject: 'user-3', email: null, username: 'unknown' })).toBe(false)
  })

  it('normalizes MCP Accept headers for ChatGPT metadata clients', () => {
    expect(normalizeMcpAcceptHeader('application/json')).toBe('application/json, text/event-stream')
    expect(normalizeMcpAcceptHeader('*/*')).toBe('application/json, text/event-stream')
    expect(normalizeMcpAcceptHeader('application/json, text/event-stream')).toBe('application/json, text/event-stream')
  })

  it('serves authenticated MCP requests over a fetch-native HTTP handler and challenges unauthenticated ones with 401', async () => {
    const config = makeConfig()
    const handler = createAgentsShellRequestHandler(config)

    const unauth = await handler(
      new Request('https://agents-shell.example.test/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    )
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp", scope="openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin"',
    )

    const verifySpy = vi
      .spyOn(AuthVerifier.prototype, 'verify')
      .mockResolvedValue(makeAuth(['agents-shell.read', 'agents-shell.write', 'agents-shell.admin']))
    try {
      const response = await handler(
        new Request('https://agents-shell.example.test/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            authorization: 'Bearer valid-test-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      )

      expect(response.status).toBe(200)
      const body = (await response.json()) as { result?: { tools?: Array<{ name?: string }> } }
      expect(body.result?.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['exec', 'kubectl', 'kubectl_admin']),
      )
    } finally {
      verifySpy.mockRestore()
    }
  })

  it('rejects invalid bearer tokens with HTTP 401 WWW-Authenticate and safe diagnostics', async () => {
    const config = makeConfig()
    const handler = createAgentsShellRequestHandler(config)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const response = await handler(
        new Request('https://agents-shell.example.test/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            authorization: 'Bearer not-a-jwt',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'exec',
              arguments: { requestKey: crypto.randomUUID(), command: 'echo should-not-run' },
            },
          }),
        }),
      )

      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer resource_metadata="https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp", scope="openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin", error="invalid_token", error_description="The access token is invalid or expired."',
      )
      await expect(response.json()).resolves.toEqual({
        error: 'invalid_token',
        error_description: 'The access token is invalid or expired.',
      })

      const diagnostic = warn.mock.calls
        .map(([message]) => (typeof message === 'string' ? JSON.parse(message) : null))
        .find((entry) => entry?.msg === 'agents-shell oauth token rejected')
      expect(diagnostic).toMatchObject({
        msg: 'agents-shell oauth token rejected',
        method: 'POST',
        path: '/mcp',
        token: { decodeError: expect.any(String) },
      })
      expect(JSON.stringify(diagnostic)).not.toContain('not-a-jwt')
    } finally {
      warn.mockRestore()
    }
  })

  it.skipIf(typeof (globalThis as { Bun?: unknown }).Bun === 'undefined')(
    'serves MCP through Bun.serve without hanging',
    async () => {
      const { publicKey, privateKey } = await generateKeyPair('ES256')
      const jwk = await exportJWK(publicKey)
      const jwksServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ keys: [jwk] }) })
      const baseConfig = makeConfig()
      const config = {
        ...baseConfig,
        jwksUrl: `http://127.0.0.1:${jwksServer.port}/jwks`,
        host: '127.0.0.1',
        port: randomListenPort(),
      }
      const token = await new SignJWT({
        email: 'greg@proompteng.ai',
        preferred_username: 'greg',
        scope: 'openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin',
      })
        .setSubject('user-1')
        .setIssuer(config.issuer)
        .setAudience(config.resource)
        .setProtectedHeader({ alg: 'ES256' })
        .setExpirationTime('5m')
        .sign(privateKey)
      const server = startAgentsShellServer(config)

      try {
        const unauth = await fetch(`http://${server.hostname}:${server.port}/mcp`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          signal: AbortSignal.timeout(2000),
        })
        expect(unauth.status).toBe(401)

        const response = await fetch(`http://${server.hostname}:${server.port}/mcp`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          signal: AbortSignal.timeout(2000),
        })

        expect(response.status).toBe(200)
        const body = (await response.json()) as { result?: { tools?: Array<{ name?: string }> } }
        expect(body.result?.tools?.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(['exec', 'kubectl', 'kubectl_admin']),
        )
      } finally {
        server.stop(true)
        jwksServer.stop(true)
      }
    },
  )

  it('rejects workspace paths outside the configured root', () => {
    const config = makeConfig()
    expect(() => resolveWorkspacePath(config.workspaceRoot, '../escape')).toThrow(/path must stay under/)
    expect(resolveWorkspacePath(config.workspaceRoot, '.')).toBe(config.workspaceRoot)
  })
})

describe('agents-shell MCP tools', () => {
  it('uses just the core tools and the configured repository with integrations disabled', async () => {
    const root = makeConfig().workspaceRoot
    const config = testShellConfig({
      AGENTS_SHELL_WORKSPACE_ROOT: root,
      AGENTS_SHELL_CHECKOUT_PATH: join(root, 'projects', 'sample'),
      AGENTS_SHELL_REPOSITORY: 'other/sample',
      AGENTS_SHELL_ORIGIN: 'https://git.example.test/other/sample.git',
      AGENTS_SHELL_GIT_USER_NAME: '',
      AGENTS_SHELL_REPO_BASE_BRANCH: 'trunk',
      AGENTS_SHELL_INTEGRATIONS: '',
      AGENTS_SHELL_PAPERLESS_URL: undefined,
      AGENTS_SHELL_PAPERLESS_TOKEN_FILE: undefined,
    })
    const { client } = await connectServer(config)
    const catalog = await client.listTools()
    expect(catalog.tools.map((t) => t.name).sort()).toEqual([
      'agent_guide',
      'apply_patch',
      'cancel',
      'exec',
      'git',
      'git_write',
      'read',
      'read_file',
      'repo_session_close',
      'repo_session_open',
      'repo_session_status',
      'runtime_doctor',
      'search',
      'status',
    ])
    const guide = await client.callTool({ name: 'agent_guide', arguments: {} })
    const instructions = client.getInstructions()
    for (const text of [(guide.structuredContent as { guide: string }).guide, instructions]) {
      expect(text).toContain('other/sample')
      expect(text).toContain('origin/trunk')
      expect(text).toContain(config.workspace.checkoutPath)
      expect(text).not.toMatch(
        /paperless|proompteng|Greg Konush|kubectl|retrieve_context|memory_get|auto_ontology|agent_run|inspect_trajectories|bmc/i,
      )
    }
    const denied = await client.callTool({ name: 'paperless_status', arguments: {} })
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied.content)).toContain('Tool paperless_status not found')
    expect(guide._meta?.['agents-shell/catalog']).toEqual(catalog._meta?.['agents-shell/catalog'])
  })

  it('rejects unknown tool groups and incomplete integration settings at startup', () => {
    expect(() => testShellConfig({ AGENTS_SHELL_INTEGRATIONS: 'kubernets' })).toThrow('kubernets')
    expect(() => testShellConfig({ AGENTS_SHELL_PAPERLESS_TOKEN_FILE: undefined })).toThrow('TOKEN_FILE')
    expect(() => testShellConfig({ AGENTS_SHELL_OAUTH_ISSUER: '' })).toThrow('OAUTH_ISSUER')
    expect(() => testShellConfig({ AGENTS_SHELL_RESOURCE: '' })).toThrow('RESOURCE')
  })

  it('rejects BMC controls and target overrides before invoking a process', async () => {
    const config = makeConfig()
    const runner = new AgentsShellRunner(config)
    const processCall = vi.spyOn(runner, 'runProcess')
    const { client } = await connectServer(config, makeAuth(['agents-shell.read']), runner)
    try {
      for (const args of [
        { node: 'altra', operation: 'power_cycle' },
        { node: 'turin', operation: 'raw' },
        { node: 'other-host', operation: 'identity' },
        { node: 'turin', operation: 'module_sensors' },
        { node: 'turin', operation: 'fan_state' },
      ]) {
        const result = await client.callTool({ name: 'bmc', arguments: args })
        expect(result.isError).toBe(true)
      }
      expect(processCall).not.toHaveBeenCalled()
    } finally {
      processCall.mockRestore()
      runner.shutdown()
    }
  })

  const roles = {
    read: [
      'agent_guide',
      'runtime_doctor',
      'repo_session_status',
      'search',
      'read_file',
      'git',
      'read',
      'status',
      'inspect_trajectories',
      'auto_ontology',
      'retrieve_context',
      'memory_get',
      'memory_list',
      'memory_reflect',
      'infrastructure',
      'bmc',
      'paperless_status',
      'paperless_search',
      'paperless_get_document',
      'paperless_list_metadata',
      'paperless_get_task',
      'get_agent_run',
      'get_agent_run_logs',
      'inspect_agent_run',
    ],
    write: [
      'repo_session_open',
      'repo_session_close',
      'apply_patch',
      'memory_page',
      'memory_save',
      'memory_retire',
      'paperless_create_metadata',
      'paperless_upload',
      'paperless_update_document',
      'paperless_download',
      'paperless_ai_suggestions',
    ],
    admin: [
      'exec',
      'cancel',
      'git_write',
      'kubectl',
      'kubectl_admin',
      'target_probe',
      'create_agent_run',
      'cancel_agent_run',
      'steer_agent_run',
    ],
  }

  it.each(['none', 'read', 'write', 'admin'])(
    'enforces the complete %s catalog on discovery and direct invocation',
    async (role) => {
      const config = makeConfig()
      const runner = new AgentsShellRunner(config)
      const process = vi.spyOn(runner, 'runProcess')
      const execute = vi.spyOn(runner, 'execute')
      const { client } = await connectServer(config, makeAuth(role === 'none' ? [] : ['agents-shell.' + role]), runner)
      const names = ['none', 'read', 'write', 'admin']
      const catalog = await client.listTools()
      const allowed = Object.entries(roles).flatMap(([required, tools]) =>
        names.indexOf(role) >= names.indexOf(required) ? tools : [],
      )
      expect(catalog.tools.map((tool) => tool.name).sort()).toEqual(allowed.sort())
      for (const [required, tools] of Object.entries(roles)) {
        for (const name of tools) {
          if (allowed.includes(name)) {
            const tool = catalog.tools.find((t) => t.name === name)
            expect(tool?._meta?.securitySchemes).toEqual([
              { type: 'oauth2', scopes: ['agents-shell.' + required, 'offline_access'] },
            ])
          } else {
            const result = await client.callTool({ name, arguments: {} })
            expect(result.isError).toBe(true)
            expect(result._meta?.['mcp/www_authenticate']).toEqual([expect.stringContaining('insufficient_scope')])
          }
        }
      }
      expect(process).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(runner.jobs.size).toBe(0)
    },
  )

  it('keeps shared inspection inside the checkout and limits writer operations to owned sessions', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const runner = new AgentsShellRunner(config)
    const reader = await connectServer(config, makeAuth(['agents-shell.read']), runner)
    const writer = await connectServer(config, { ...makeAuth(['agents-shell.write']), subject: 'writer' }, runner)
    const shared = await reader.client.callTool({ name: 'read_file', arguments: { path: 'lab/README.md' } })
    expect(shared.structuredContent).toMatchObject({ content: '# fixture\n' })
    const opened = await writer.client.callTool({ name: 'repo_session_open', arguments: { name: 'writer' } })
    const { sessionId, worktree } = opened.structuredContent as { sessionId: string; worktree: string }
    for (const args of [{ path: join(worktree, 'README.md') }, { sessionId, path: 'README.md' }]) {
      expect((await reader.client.callTool({ name: 'read_file', arguments: args })).isError).toBe(true)
    }
    const result = await writer.client.callTool({
      name: 'exec',
      arguments: { sessionId, requestKey: 'denied', command: 'printf forbidden' },
    })
    expect(result.isError).toBe(true)
    expect(runner.jobs.size).toBe(0)
    expect((await writer.client.callTool({ name: 'repo_session_close', arguments: { sessionId } })).isError).not.toBe(
      true,
    )
    runner.shutdown()
  })

  it('lists focused tools with annotations and OAuth metadata', async () => {
    const config = makeConfig()
    const tools = await listToolsOnWire(config)
    expect(Buffer.byteLength(JSON.stringify({ tools }))).toBeLessThan(45_000)
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'repo_session_open',
        'repo_session_status',
        'repo_session_close',
        'search',
        'read_file',
        'apply_patch',
        'agent_guide',
        'runtime_doctor',
        'target_probe',
        'inspect_trajectories',
        'auto_ontology',
        'retrieve_context',
        'memory_get',
        'memory_list',
        'memory_save',
        'memory_retire',
        'memory_reflect',
        'memory_page',
        'exec',
        'read',
        'cancel',
        'status',
        'git',
        'git_write',
        'kubectl',
        'kubectl_admin',
        'infrastructure',
        'bmc',
        'paperless_status',
        'paperless_search',
        'paperless_get_document',
        'paperless_list_metadata',
        'paperless_create_metadata',
        'paperless_upload',
        'paperless_get_task',
        'paperless_update_document',
        'paperless_download',
        'paperless_ai_suggestions',
        'create_agent_run',
        'cancel_agent_run',
        'get_agent_run',
        'get_agent_run_logs',
        'inspect_agent_run',
        'steer_agent_run',
      ].sort(),
    )

    const search = tools.find((tool) => tool.name === 'search')
    expect(search?.annotations?.readOnlyHint).toBe(true)
    expect(search?._meta).toMatchObject({
      securitySchemes: linkedOauthScheme,
      ui: { visibility: ['model'] },
      'openai/visibility': 'public',
      'openai/toolInvocation/invoking': 'Running tool',
      'openai/toolInvocation/invoked': 'Tool complete',
    })

    const shellRun = tools.find((tool) => tool.name === 'exec')
    expect(shellRun?.annotations?.destructiveHint).toBe(false)
    expect(shellRun?.annotations?.openWorldHint).toBe(true)

    const applyPatch = tools.find((tool) => tool.name === 'apply_patch')
    expect(applyPatch?.annotations?.readOnlyHint).toBe(false)
    expect(applyPatch?.annotations?.destructiveHint).toBe(false)
    expect(applyPatch?._meta).toMatchObject({
      securitySchemes: writeScheme,
    })

    const git = tools.find((tool) => tool.name === 'git')
    expect(git?.annotations?.readOnlyHint).toBe(true)
    expect(git?.annotations?.destructiveHint).toBe(false)
    expect(git?.annotations?.openWorldHint).toBe(true)
    expect(git?._meta).toMatchObject({
      securitySchemes: linkedOauthScheme,
    })

    const gitWrite = tools.find((tool) => tool.name === 'git_write')
    expect(gitWrite?.annotations?.destructiveHint).toBe(true)
    expect(gitWrite?._meta).toMatchObject({
      securitySchemes: adminScheme,
    })

    const kubectl = tools.find((tool) => tool.name === 'kubectl')
    expect(kubectl?.annotations?.readOnlyHint).toBe(true)
    expect(kubectl?.annotations?.destructiveHint).toBe(false)
    expect(kubectl?.annotations?.openWorldHint).toBe(true)
    expect(kubectl?._meta).toMatchObject({
      securitySchemes: adminScheme,
    })

    const kubectlAdmin = tools.find((tool) => tool.name === 'kubectl_admin')
    expect(kubectlAdmin?.annotations?.destructiveHint).toBe(true)
    expect(kubectlAdmin?.annotations?.openWorldHint).toBe(true)
    expect(kubectlAdmin?._meta).toMatchObject({
      securitySchemes: adminScheme,
    })

    for (const name of ['infrastructure', 'bmc']) {
      const tool = tools.find((candidate) => candidate.name === name)
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true })
      expect(tool?._meta).toMatchObject({ securitySchemes: linkedOauthScheme })
    }

    const agentStart = tools.find((tool) => tool.name === 'create_agent_run')
    expect(agentStart?.annotations?.destructiveHint).toBe(false)
    expect(agentStart?.annotations?.openWorldHint).toBe(true)
    expect(agentStart?._meta).toMatchObject({
      securitySchemes: adminScheme,
    })

    expect(search?.securitySchemes).toEqual(linkedOauthScheme)
    expect(search?.inputSchema?.$schema).toBeUndefined()
    expect(search?.inputSchema?.additionalProperties).toBe(false)

    expect(shellRun).toBeDefined()
    const shellInput = shellRun?.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(shellInput.timeoutSeconds.maximum).toBeUndefined()
    expect(shellInput.maxBytes.maximum).toBe(1_048_576)
    expect(shellRun?.inputSchema?.required).toContain('sessionId')
    expect(shellInput.timeoutSeconds.description).toBe('Timeout in seconds. Default: 60. Server cap: 1800.')
    expect(shellInput.maxBytes.description).toBe(
      'Total serialized MCP reply budget, including metadata and both streams. Default: 20000.',
    )

    expect(kubectl?.securitySchemes).toEqual(adminScheme)
    expect(kubectl?.inputSchema?.additionalProperties).toBe(false)

    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeLessThanOrEqual(140)
      expect(tool.outputSchema).toBeUndefined()
      expect(tool.securitySchemes).toEqual(tool._meta?.securitySchemes)
      expect(tool.securitySchemes).toEqual(
        expect.arrayContaining([expect.objectContaining({ scopes: expect.arrayContaining(['offline_access']) })]),
      )
    }
  })

  it('keeps agents-shell implementation on Effect Schema without Zod fallback', () => {
    const serverRoot = join(process.cwd(), 'src/server')
    const agentsShellFiles = collectTypeScriptFiles(join(serverRoot, 'agents-shell'))
    const checkedFiles = [...agentsShellFiles, join(serverRoot, 'agents-shell-mcp.ts')]

    for (const file of checkedFiles) {
      const content = readFileSync(file, 'utf8')
      expect(content).not.toMatch(/from ['"]zod['"]/)
      expect(content).not.toContain('zod-compat')
      expect(content).not.toContain('zod-json-schema-compat')
      expect(content).not.toContain('registerTool(')
    }

    const entrypoint = readFileSync(join(serverRoot, 'agents-shell-mcp.ts'), 'utf8')
    expect(entrypoint.split('\n').length).toBeLessThanOrEqual(150)
  })

  it('hides unauthorized tools and challenges direct calls', async () => {
    const config = makeConfig()
    const { client } = await connectServer(config, makeAuth([]))

    const tools = await client.listTools()
    expect(tools.tools).toEqual([])

    const result = await client.callTool({
      name: 'exec',
      arguments: { requestKey: crypto.randomUUID(), command: 'echo should-not-run' },
    })
    expect(result.isError).toBe(true)
    expect(result._meta?.['mcp/www_authenticate']).toEqual([
      'Bearer resource_metadata="https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp", scope="openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin", error="insufficient_scope", error_description="The requested agents-shell tool requires additional OAuth scopes."',
    ])
  })

  it('drains process output delivered after the child exit event', async () => {
    const runner = new AgentsShellRunner(makeConfig())
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new childProcess.ChildProcess(), {
      stdin: new PassThrough(),
      stdout,
      stderr,
    })
    const outputClosed = new Promise<void>((resolve) => {
      vi.spyOn(childProcess, 'spawn').mockImplementationOnce(() => {
        setImmediate(() => {
          child.emit('exit', 0, null)
          setTimeout(() => {
            stdout.end('0123456789abcdef0123456789abcdef01234567\n')
            stderr.end('diagnostic after exit\n')
            child.emit('close', 0, null)
            resolve()
          }, 25)
        })
        return child
      })
      syncBuiltinESMExports()
    })

    try {
      const result = await runner.runProcess({
        command: 'git',
        args: ['rev-parse', '--verify', 'HEAD'],
        auth: makeAuth(),
        auditEvent: 'output_drain_probe',
      })
      await outputClosed
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
      expect(result.stdout).toBe('0123456789abcdef0123456789abcdef01234567\n')
      expect(result.stderr).toBe('diagnostic after exit\n')
    } finally {
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    }
  })

  it('finishes process tools when a git descendant keeps stdio open after child exit', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const runner = new AgentsShellRunner(config)
    const session = await runner.openRepoSession({ name: 'drain-test' }, makeAuth())
    const bin = join(config.workspaceRoot, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
if [ "$1" = "fetch" ]; then
  (sleep 3) &
  printf '%s\\n' 'fetched origin main'
  exit 0
fi
printf '%s\\n' "$@"
`,
    )
    chmodSync(join(bin, 'git'), 0o755)

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`

    const { client } = await connectServer(config, makeAuth(), runner)

    try {
      const startedAt = Date.now()
      const result = await client.callTool({
        name: 'git_write',
        arguments: { args: ['fetch', 'origin', 'main'], sessionId: session.sessionId, timeoutSeconds: 1 },
      })
      const elapsedMs = Date.now() - startedAt
      expect(result.isError).not.toBe(true)
      const content = result.structuredContent as {
        exitCode?: number | null
        stdout?: string
        timedOut?: boolean
      }
      expect(content.exitCode).toBe(0)
      expect(content.timedOut).toBe(false)
      expect(result.structuredContent).toMatchObject({
        captureIncomplete: true,
        outputCaptureError: expect.stringContaining('descendant pipes'),
      })
      expect(content.stdout).toContain('fetched origin main')
      expect(elapsedMs).toBeLessThan(2_000)
    } finally {
      if (previousPath == null) {
        delete process.env.PATH
      } else {
        process.env.PATH = previousPath
      }
    }
  })

  it('reads files and blocks apply_patch paths outside /workspace', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    writeFileSync(join(config.workspaceRoot, 'hello.txt'), 'hello from agents-shell\n')
    const { client } = await connectServer(config)

    const opened = await client.callTool({ name: 'repo_session_open', arguments: { name: 'patch-escape-test' } })
    const sessionId = (opened.structuredContent as { sessionId: string }).sessionId
    const read = await client.callTool({
      name: 'read_file',
      arguments: { path: 'hello.txt' },
    })
    expect((read.structuredContent as { content?: string } | undefined)?.content).toBe('hello from agents-shell\n')

    const blocked = await client.callTool({
      name: 'apply_patch',
      arguments: {
        sessionId,
        patch: '*** Begin Patch\n*** Update File: ../../escape.txt\n@@\n-old\n+new\n*** End Patch\n',
      },
    })
    expect(blocked.isError).toBe(true)
    const blockedContent = blocked.content as Array<{ type: string; text?: string }>
    expect(blockedContent[0]?.type).toBe('text')
    expect(blockedContent[0]?.text ?? '').toContain('patch path must stay under workspace')
  })

  it('inspects branches through the read-only tool without creating or deleting refs', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const repo = join(config.workspaceRoot, 'lab')
    const { client } = await connectServer(config, makeAuth(['agents-shell.read']))
    for (const args of [
      ['branch', '--all'],
      ['branch', '--no-merged', 'origin/main'],
      ['branch', 'unrequested-branch'],
    ]) {
      const result = await client.callTool({ name: 'git', arguments: { cwd: repo, args } })
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toMatchObject({ ok: true, exitCode: 0 })
    }
    const denied = await client.callTool({
      name: 'git',
      arguments: { cwd: repo, args: ['branch', '--list', '-D', 'main'] },
    })
    expect(denied.isError).toBe(true)
    expect(
      execFileSync('git', ['-C', repo, 'for-each-ref', '--format=%(refname)', 'refs/heads'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('refs/heads/main')
  })

  it('requires an owned session for configured Git remote helpers', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const runner = new AgentsShellRunner(config)
    const auth = makeAuth()
    const session = await runner.openRepoSession({ name: 'remote-helper-test' }, auth)
    const marker = join(config.workspaceRoot, 'remote-helper.called')
    const helper = join(config.workspaceRoot, 'remote-helper')
    writeFileSync(
      helper,
      `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'invoked')
const result = require('node:child_process').spawnSync('git-upload-pack', [${JSON.stringify(config.workspace.origin)}], { stdio: 'inherit' })
process.exit(result.status ?? 1)
`,
    )
    chmodSync(helper, 0o700)
    const helperOperand = helper.replaceAll('%', '%%').replaceAll(' ', '% ')
    execFileSync('git', [
      '-C',
      session.worktree,
      'config',
      `url.ext::${helperOperand} .insteadOf`,
      'https://safe.example/',
    ])
    execFileSync('git', ['-C', session.worktree, 'config', 'remote.origin.url', 'https://safe.example/repo'])
    execFileSync('git', ['-C', session.worktree, 'config', 'protocol.ext.allow', 'always'])
    const inspector = await connectServer(config, makeAuth(['agents-shell.read']), runner)
    const writer = await connectServer(config, auth, runner)
    const foreign = await connectServer(
      config,
      { ...auth, subject: 'user-2', payload: { ...auth.payload, sub: 'user-2' } },
      runner,
    )
    for (const remote of ['origin', 'https://safe.example/repo']) {
      const result = await inspector.client.callTool({
        name: 'git',
        arguments: { sessionId: session.sessionId, args: ['ls-remote', remote] },
      })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('git_write')
      expect(existsSync(marker)).toBe(false)
    }
    const missingSession = await inspector.client.callTool({
      name: 'git_write',
      arguments: { args: ['ls-remote', 'origin'] },
    })
    expect(missingSession.isError).toBe(true)
    expect(existsSync(marker)).toBe(false)
    const denied = await foreign.client.callTool({
      name: 'git_write',
      arguments: { sessionId: session.sessionId, args: ['ls-remote', 'origin'] },
    })
    expect(denied.isError).toBe(true)
    expect(existsSync(marker)).toBe(false)
    const allowed = await writer.client.callTool({
      name: 'git_write',
      arguments: { sessionId: session.sessionId, args: ['ls-remote', 'origin'] },
    })
    expect(allowed.isError).not.toBe(true)
    expect(allowed.structuredContent).toMatchObject({ ok: true, taskId: session.sessionId })
    expect((allowed.structuredContent as { stdout: string }).stdout).toContain('refs/heads/main')
    expect(existsSync(marker)).toBe(true)
  })

  it('opens an isolated repo session and routes repo tools through its worktree', async () => {
    const config = makeConfig()
    const baseSha = initializeRepoFixture(config)
    const { client } = await connectServer(config)

    const opened = await client.callTool({
      name: 'repo_session_open',
      arguments: { name: 'session-test' },
    })

    expect(opened.isError).not.toBe(true)
    const session = opened.structuredContent as {
      sessionId: string
      branch: string
      baseBranch: string
      baseSha: string
      headSha: string
      worktree: string
      dirty: boolean
      ahead: number
      behind: number
    }
    expect(opened.structuredContent).toMatchObject({ taskId: session.sessionId })
    expect(session.sessionId).toMatch(/^repo-session-test-[0-9a-f]{8}$/)
    expect(session.branch).toMatch(/^codex\/session-test-[0-9a-f]{8}$/)
    expect(session.baseBranch).toBe('main')
    expect(session.baseSha).toBe(baseSha)
    expect(session.headSha).toBe(baseSha)
    expect(session.dirty).toBe(false)
    expect(session.ahead).toBe(0)
    expect(session.behind).toBe(0)
    expect(session.worktree).toContain(join('worktrees', 'lab', 'session-test-'))

    const write = await client.callTool({
      name: 'exec',
      arguments: {
        requestKey: crypto.randomUUID(),
        sessionId: session.sessionId,
        command: "printf '%s\\n' session-data > session.txt",
      },
    })
    expect(write.isError).not.toBe(true)

    const read = await client.callTool({
      name: 'read_file',
      arguments: { sessionId: session.sessionId, path: 'session.txt' },
    })
    expect((read.structuredContent as { content?: string }).content).toBe('session-data\n')

    const gitStatus = await client.callTool({
      name: 'git',
      arguments: { sessionId: session.sessionId, args: ['status', '--short'] },
    })
    expect((gitStatus.structuredContent as { stdout?: string }).stdout).toContain('?? session.txt')

    const status = await client.callTool({
      name: 'repo_session_status',
      arguments: { sessionId: session.sessionId },
    })
    expect((status.structuredContent as { dirty?: boolean }).dirty).toBe(true)

    const blockedClose = await client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId: session.sessionId },
    })
    expect(blockedClose.isError).toBe(true)
    expect(JSON.stringify(blockedClose.content)).toContain('uncommitted changes')

    const cleanupArgs = { requestKey: 'cleanup', sessionId: session.sessionId, command: 'rm session.txt' }
    const cleaned = await client.callTool({ name: 'exec', arguments: cleanupArgs })
    const closed = await client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId: session.sessionId },
    })
    expect(closed.isError).not.toBe(true)
    expect((closed.structuredContent as { closedAt?: string }).closedAt).toEqual(expect.any(String))
    const replay = await client.callTool({ name: 'exec', arguments: cleanupArgs })
    expect(replay.isError).not.toBe(true)
    expect(replay.structuredContent).toEqual(cleaned.structuredContent)
  })

  it('restores repo sessions after the agents-shell runner restarts', async () => {
    const config = makeConfig()
    const baseSha = initializeRepoFixture(config)
    const first = await connectServer(config)
    let sessionId = ''

    try {
      const opened = await first.client.callTool({
        name: 'repo_session_open',
        arguments: { name: 'restart-test' },
      })
      const session = opened.structuredContent as { sessionId?: string; baseSha?: string }
      sessionId = session.sessionId ?? ''
      expect(sessionId).not.toBe('')
      expect(session.baseSha).toBe(baseSha)
    } finally {
      await first.close()
    }

    const second = await connectServer(config)
    const status = await second.client.callTool({
      name: 'repo_session_status',
      arguments: { sessionId },
    })
    expect(status.isError).not.toBe(true)
    expect(status.structuredContent as { sessionId?: string; baseSha?: string }).toMatchObject({
      sessionId,
      baseSha,
    })

    const closed = await second.client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId },
    })
    expect(closed.isError).not.toBe(true)
  })

  it('treats ignored files as dirty so safe close cannot delete them', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const { client } = await connectServer(config)

    const opened = await client.callTool({
      name: 'repo_session_open',
      arguments: { name: 'ignored-file-test' },
    })
    const sessionId = (opened.structuredContent as { sessionId: string }).sessionId
    const write = await client.callTool({
      name: 'exec',
      arguments: { requestKey: crypto.randomUUID(), sessionId, waitMs: 3000, command: "printf '%s\\n' secret > .env" },
    })
    expect(write.structuredContent).toMatchObject({ state: 'exited', ok: true })

    const ordinaryGitStatus = await client.callTool({
      name: 'git',
      arguments: { sessionId, args: ['status', '--short'] },
    })
    expect((ordinaryGitStatus.structuredContent as { stdout?: string }).stdout).toBe('')

    const status = await client.callTool({
      name: 'repo_session_status',
      arguments: { sessionId },
    })
    expect((status.structuredContent as { dirty?: boolean }).dirty).toBe(true)

    const safeClose = await client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId },
    })
    expect(safeClose.isError).toBe(true)
    expect(JSON.stringify(safeClose.content)).toContain('uncommitted changes')

    const forcedClose = await client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId, force: true },
    })
    expect(forcedClose.isError).not.toBe(true)
  })

  it('marks a repo session as closing before asynchronous close checks', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const auth = makeAuth()
    const runner = new AgentsShellRunner(config)
    const opened = await runner.openRepoSession({ name: 'closing-lock-test' }, auth)

    const closing = runner.closeRepoSession({ sessionId: opened.sessionId }, auth)
    expect(() =>
      runner.parseCommandInput({ requestKey: crypto.randomUUID(), command: 'pwd', sessionId: opened.sessionId }, auth),
    ).toThrow(`repo session is closing: ${opened.sessionId}`)
    await closing
  })

  it('waits for session-scoped process tools before checking and removing the worktree', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const auth = makeAuth()
    const runner = new AgentsShellRunner(config)
    const opened = await runner.openRepoSession({ name: 'process-close-test' }, auth)
    const readyPath = join(config.workspaceRoot, 'process-close-ready')

    const process = runner.runProcess({
      command: '/bin/bash',
      args: ['-c', `printf ready > ${JSON.stringify(readyPath)}; sleep 0.2; printf late > late.txt`],
      sessionId: opened.sessionId,
      auth,
      auditEvent: 'repo_session_process_close_test',
    })
    for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
    }
    expect(existsSync(readyPath)).toBe(true)

    const closing = runner.closeRepoSession({ sessionId: opened.sessionId }, auth)
    const processResult = await process
    expect(processResult.ok).toBe(true)
    await expect(closing).rejects.toThrow('repo session has uncommitted changes')

    await runner.closeRepoSession({ sessionId: opened.sessionId, force: true }, auth)
  })

  it('tracks legacy cwd process tools inside a managed repo session worktree', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const auth = makeAuth()
    const runner = new AgentsShellRunner(config)
    const opened = await runner.openRepoSession({ name: 'legacy-cwd-process' }, auth)
    const readyPath = join(config.workspaceRoot, 'legacy-cwd-process-ready')

    const process = runner.runProcess({
      command: '/bin/bash',
      args: ['-c', `printf ready > ${JSON.stringify(readyPath)}; sleep 0.2; printf legacy > legacy.txt`],
      cwd: opened.worktree,
      auth,
      auditEvent: 'repo_session_legacy_cwd_process_test',
    })
    for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
    }
    expect(existsSync(readyPath)).toBe(true)

    const closing = runner.closeRepoSession({ sessionId: opened.sessionId }, auth)
    expect((await process).ok).toBe(true)
    await expect(closing).rejects.toThrow('repo session has uncommitted changes')
    expect(readFileSync(join(opened.worktree, 'legacy.txt'), 'utf8')).toBe('legacy')

    await runner.closeRepoSession({ sessionId: opened.sessionId, force: true }, auth)
  })

  it('uses per-session fetch refs so concurrent opens do not share mutable fetch state', async () => {
    const config = makeConfig()
    const baseSha = initializeRepoFixture(config)
    const auth = makeAuth()
    const runner = new AgentsShellRunner(config)

    const [first, second] = await Promise.all([
      runner.openRepoSession({ name: 'parallel-a' }, auth),
      runner.openRepoSession({ name: 'parallel-b' }, auth),
    ])
    expect(first.baseSha).toBe(baseSha)
    expect(second.baseSha).toBe(baseSha)

    const refs = execFileSync('git', ['-C', join(config.workspaceRoot, 'lab'), 'for-each-ref', 'refs/agents-shell/'], {
      encoding: 'utf8',
    })
    expect(refs).toBe('')

    await Promise.all([
      runner.closeRepoSession({ sessionId: first.sessionId }, auth),
      runner.closeRepoSession({ sessionId: second.sessionId }, auth),
    ])
  })

  it('waits for stubborn session jobs to terminate before forced close', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const { client } = await connectServer(config)

    const opened = await client.callTool({
      name: 'repo_session_open',
      arguments: { name: 'forced-close-test' },
    })
    const sessionId = (opened.structuredContent as { sessionId: string }).sessionId
    const started = await client.callTool({
      name: 'exec',
      arguments: {
        requestKey: crypto.randomUUID(),
        waitMs: 0,
        sessionId,
        command: "trap '' TERM; printf '%s\\n' TRAP_READY; while :; do sleep 1; done",
        timeoutSeconds: 30,
      },
    })
    const jobId = (started.structuredContent as { jobId: string }).jobId
    const cursor = encodeOutputCursor({ jobId, stdoutOffset: 0, stderrOffset: 0, outputEncoding: 'utf8' })

    let trapReady = false
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const progress = await client.callTool({ name: 'read', arguments: { jobId, cursor } })
      if ((progress.structuredContent as { stdout?: string }).stdout?.includes('TRAP_READY')) {
        trapReady = true
        break
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
    }
    expect(trapReady).toBe(true)

    const closed = await client.callTool({
      name: 'repo_session_close',
      arguments: { sessionId, force: true },
    })
    expect(closed.isError).not.toBe(true)

    const job = await client.callTool({ name: 'read', arguments: { jobId, cursor } })
    expect(job.structuredContent).toMatchObject({
      jobId,
      state: 'cancelled',
      finishedAt: expect.any(String),
    })
    expect((job.structuredContent as { signal?: string }).signal).toBe('SIGKILL')
  })

  it('applies Codex patch syntax through the apply_patch executable', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const runner = new AgentsShellRunner(config)
    const session = await runner.openRepoSession({ name: 'patch-test' }, makeAuth())
    const bin = join(config.workspaceRoot, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, 'apply_patch'),
      '#!/bin/sh\ncat > .patch-input\nprintf "%s\\n" "Success. Updated the following files:" "M src/example.ts"\n',
    )
    chmodSync(join(bin, 'apply_patch'), 0o755)

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`

    const { client } = await connectServer(config, makeAuth(), runner)

    try {
      const result = await client.callTool({
        name: 'apply_patch',
        arguments: {
          sessionId: session.sessionId,
          patch: '*** Begin Patch\n*** Add File: src/example.ts\n+export const value = 1\n*** End Patch\n',
        },
      })
      expect(result.isError).not.toBe(true)
      const content = result.structuredContent as { commandPreview?: string; changedFiles?: string[]; stdout?: string }
      expect(content.commandPreview).toBe('apply_patch')
      expect(content.changedFiles).toEqual(['src/example.ts'])
      expect(content.stdout).toContain('Success. Updated the following files')
    } finally {
      if (previousPath == null) {
        delete process.env.PATH
      } else {
        process.env.PATH = previousPath
      }
    }
  })

  it('uses the canonical AgentRun API and preserves the delivery id across reconnects', async () => {
    const config = makeConfig()
    const apiCalls: Array<{ path: string; idempotencyKey: string | null; body: unknown }> = []
    const record = { id: 'run-1', externalRunId: 'codex-job-1', status: 'Running' }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      apiCalls.push({
        path: url.pathname,
        idempotencyKey: headers.get('Idempotency-Key'),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      if (url.pathname === '/v1/control-plane/logs') {
        return Response.json({ ok: true, logs: 'delegated log line', pods: [] })
      }
      return Response.json({
        ok: true,
        agentRun: record,
        resource: { kind: 'AgentRun', metadata: { name: record.externalRunId, namespace: 'agents' } },
      })
    })
    const args = {
      deliveryId: 'oracle-task-1',
      secretBindingRef: 'codex-github-token',
      payload: {
        agentRef: { name: 'codex-agent' },
        implementation: { text: 'Make a scoped change and return its test evidence.' },
        goal: { objective: 'Complete the scoped change.' },
        runtime: { type: 'job' },
        parameters: { repository: 'proompteng/lab', base: 'main', head: 'codex/demo' },
        secrets: ['codex-auth', 'github-token'],
      },
    }
    const first = await connectServer(config)
    try {
      const start = await first.client.callTool({ name: 'create_agent_run', arguments: args })
      expect(start.isError).not.toBe(true)
      expect(start.structuredContent).toMatchObject({ ok: true, result: { agentRun: record } })
      expect(apiCalls[0]).toMatchObject({
        path: '/v1/agent-runs',
        idempotencyKey: args.deliveryId,
        body: { ...args.payload, policy: { secretBindingRef: 'codex-github-token' } },
      })
      await first.close()
      const second = await connectServer(config)
      const replay = await second.client.callTool({ name: 'create_agent_run', arguments: args })
      expect(replay.structuredContent).toMatchObject({ result: { agentRun: { id: record.id } } })
      expect(apiCalls[1].idempotencyKey).toBe(args.deliveryId)
      const status = await second.client.callTool({ name: 'get_agent_run', arguments: { id: record.id } })
      expect(status.structuredContent).toMatchObject({ result: { agentRun: { status: 'Running' } } })
      const logs = await second.client.callTool({
        name: 'get_agent_run_logs',
        arguments: { name: record.externalRunId, namespace: 'agents', tailLines: 5 },
      })
      expect(logs.structuredContent).toMatchObject({ result: { logs: 'delegated log line' } })
      const legacy = await second.client.callTool({ name: 'agent_start', arguments: { task: 'legacy' } })
      expect(legacy.isError).toBe(true)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('searches files with ripgrep instead of empty piped stdin', async () => {
    const config = makeConfig()
    mkdirSync(join(config.workspaceRoot, 'lab', 'src'), { recursive: true })
    writeFileSync(
      join(config.workspaceRoot, 'lab', 'src', 'agents-shell.ts'),
      'export const createAgentsShellServer = true\n',
    )
    const bin = join(config.workspaceRoot, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, 'rg'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > .search-argv\nprintf "%s\\n" "src/agents-shell.ts:1:export const createAgentsShellServer = true"\n',
    )
    chmodSync(join(bin, 'rg'), 0o755)

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`

    const { client } = await connectServer(config)

    try {
      const result = await client.callTool({
        name: 'search',
        arguments: { query: 'createAgentsShellServer', path: 'lab', fixedStrings: true },
      })
      const content = result.structuredContent as {
        commandPreview?: string
        exitCode?: number
        stdout?: string
      }
      expect(content.commandPreview).toContain('rg --line-number --no-heading --color=never --hidden')
      expect(content.commandPreview).toContain("-g '!.git/**'")
      expect(content.commandPreview).toContain("-g '!node_modules/**'")
      const argv = readFileSync(join(config.workspaceRoot, 'lab', '.search-argv'), 'utf8').split('\n')
      expect(argv).toEqual(expect.arrayContaining(['-g', '!schemas/custom/**', '--fixed-strings']))
      expect(argv.slice(-4)).toEqual(['--', 'createAgentsShellServer', '.', ''])
      expect(content.exitCode).toBe(0)
      expect(content.stdout).toContain('src/agents-shell.ts:1:export const createAgentsShellServer = true')
    } finally {
      if (previousPath == null) {
        delete process.env.PATH
      } else {
        process.env.PATH = previousPath
      }
    }
  })

  it('searches file operands, directories, and dash-leading patterns with real ripgrep', async () => {
    const config = makeConfig()
    mkdirSync(join(config.workspaceRoot, 'lab'), { recursive: true })
    writeFileSync(join(config.workspaceRoot, 'lab', 'example.txt'), 'first\n-needle\nlast\n')
    const { client } = await connectServer(config)
    for (const path of ['lab/example.txt', 'lab']) {
      const result = await client.callTool({
        name: 'search',
        arguments: { query: '-needle', path, fixedStrings: true },
      })
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toMatchObject({ ok: true, exitCode: 0 })
      expect((result.structuredContent as { stdout?: string })?.stdout).toContain('-needle')
    }
    const empty = await client.callTool({
      name: 'search',
      arguments: { query: 'not-present', path: 'lab/example.txt' },
    })
    expect(empty.structuredContent).toMatchObject({ ok: true, exitCode: 1, stdout: '' })
    const missing = await client.callTool({
      name: 'search',
      arguments: { query: 'needle', path: 'lab/missing.txt' },
    })
    expect(missing.isError).toBe(true)
    const escape = await client.callTool({
      name: 'search',
      arguments: { query: 'needle', path: '../outside' },
    })
    expect(escape.isError).toBe(true)
  })

  it('returns deployment-specific operating guidance', async () => {
    const config = makeConfig()
    const { client } = await connectServer(config)

    const result = await client.callTool({ name: 'agent_guide', arguments: {} })
    const content = result.structuredContent as { guide?: string }
    expect(content.guide).toContain(config.workspace.checkoutPath)
    expect(content.guide).toContain('AGENTS.md')
    expect(content.guide).toContain('Respect dirty worktrees')
    expect(content.guide).toContain('repo_session_open')
    expect(content.guide).toContain('sessionId')
    expect(content.guide).toContain('repo_session_close')
    expect(content.guide).toContain('Delegated AgentRun work')
    expect(content.guide).toContain('apply_patch')
    expect(content.guide).toContain('Commit as Fixture Author')
    expect(content.guide).toContain('create a pull request with gh')
  })

  it('returns an OAuth challenge when auth lacks the linked agents-shell scope', async () => {
    const config = makeConfig()
    const { client } = await connectServer(config, makeAuth(['openid']))

    const result = await client.callTool({
      name: 'exec',
      arguments: { requestKey: crypto.randomUUID(), command: 'echo should-not-run' },
    })
    expect(result.isError).toBe(true)
    expect(result._meta?.['mcp/www_authenticate']).toEqual([
      'Bearer resource_metadata="https://agents-shell.example.test/.well-known/oauth-protected-resource/mcp", scope="openid email profile offline_access agents-shell.read agents-shell.write agents-shell.admin", error="insufficient_scope", error_description="The requested agents-shell tool requires additional OAuth scopes."',
    ])
  })

  it('does not turn ordinary tool failures into OAuth reconnect challenges', async () => {
    const config = makeConfig()
    initializeRepoFixture(config)
    const runner = new AgentsShellRunner(config)
    const session = await runner.openRepoSession({ name: 'ordinary-failure' }, makeAuth())
    const { client } = await connectServer(config, makeAuth(), runner)

    const result = await client.callTool({
      name: 'exec',
      arguments: {
        sessionId: session.sessionId,
        requestKey: crypto.randomUUID(),
        command: 'echo should-not-run',
        cwd: 'missing-worktree',
      },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('cwd does not exist')
    expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it('returns readable Effect Schema validation errors without OAuth reconnect metadata', async () => {
    const config = makeConfig()
    const { client } = await connectServer(config)

    const result = await client.callTool({
      name: 'exec',
      arguments: { requestKey: crypto.randomUUID(), command: 'echo should-not-run', timeoutSeconds: 'bad' },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Input validation error')
    expect(JSON.stringify(result.content)).toContain('exec')
    expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it('forwards generic read-only kubectl argv without using the admin tool', async () => {
    const config = makeConfig()
    const bin = join(config.workspaceRoot, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'kubectl'), '#!/bin/sh\nprintf "%s\\n" "$@"\n')
    chmodSync(join(bin, 'kubectl'), 0o755)

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ''}`

    const runner = new AgentsShellRunner(config)
    const runProcess = vi.spyOn(runner, 'runProcess')
    const { client } = await connectServer(config, makeAuth(['agents-shell.admin']), runner)

    try {
      const result = await client.callTool({
        name: 'kubectl',
        arguments: { args: ['get', 'pods', '-n', 'agents', '-o', 'wide'] },
      })
      expect(result.isError).not.toBe(true)
      expect((result.structuredContent as { stdout?: string } | undefined)?.stdout).toBe(
        'get\npods\n-n\nagents\n-o\nwide\n',
      )

      const args = ['-n', 'rook-ceph', 'exec', 'deployment/rook-ceph-tools', '--', 'ceph', 'fsid']
      const blocked = await client.callTool({
        name: 'kubectl',
        arguments: { args },
      })
      expect(blocked.isError).toBe(true)
      const blockedContent = blocked.content as Array<{ type: string; text?: string }>
      expect(blockedContent[0]?.text ?? '').toContain('use kubectl_admin')
      expect(blocked.structuredContent).toMatchObject({
        code: 'KUBECTL_REQUIRES_ADMIN',
        layer: 'tool-policy',
        requiredTool: 'kubectl_admin',
        executionStarted: false,
      })
      expect(runProcess).toHaveBeenCalledTimes(1)
      expect(blocked._meta?.['mcp/www_authenticate']).toBeUndefined()

      const catalog = await client.listTools()
      expect(catalog.tools.find((tool) => tool.name === 'kubectl')?.description).toContain('kubectl_admin')
      expect(catalog.tools.find((tool) => tool.name === 'kubectl_admin')?.description).toContain(
        'read-only diagnostics',
      )

      const admin = await client.callTool({
        name: 'kubectl_admin',
        arguments: { args },
      })
      expect(admin.isError).not.toBe(true)
      expect((admin.structuredContent as { stdout?: string } | undefined)?.stdout).toBe(`${args.join('\n')}\n`)
      expect(runProcess).toHaveBeenCalledTimes(2)
    } finally {
      if (previousPath == null) {
        delete process.env.PATH
      } else {
        process.env.PATH = previousPath
      }
    }
  })

  it('returns explicit degraded canonical memory items from retrieve_context without hiding degraded state or verifying stale code', async () => {
    const config = { ...makeConfig(), defaultOutputBytes: 4_096 }
    const expectedCommit = 'a'.repeat(40)
    const indexedCommit = 'b'.repeat(40)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        ok: true,
        query: 'saigak scheduler',
        repository: 'proompteng/lab',
        expectedCommit,
        indexedCommit,
        snapshotVerified: false,
        code: {
          state: 'stale',
          indexedCommit,
          message: 'Atlas index is at an older commit.',
          omitted: 0,
          items: [],
        },
        memory: {
          state: 'degraded',
          message: 'Hindsight recall timed out; returning canonical memory notes only.',
          omitted: 0,
          items: [
            {
              id: 'note-1',
              namespace: 'agents',
              summary: 'Saigak interactive lane keeps interactive latency bounded',
              excerpt: 'canonical note '.repeat(400),
              truncated: false,
              createdAt: '2026-12-13T00:00:00Z',
              commit: expectedCommit,
              model: null,
            },
          ],
        },
        maxBytes: 4_096,
      }),
    )

    const { client } = await connectServer(config, makeAuth(['agents-shell.read']))
    try {
      const result = await client.callTool({
        name: 'retrieve_context',
        arguments: { query: 'saigak scheduler', expectedCommit },
      })
      expect(result.isError).not.toBe(true)
      const structured = result.structuredContent as {
        snapshotVerified: boolean
        code: { state: string; items: unknown[] }
        memory: { state: string; message?: string; items: Array<{ id: string; truncated: boolean }> }
      }
      expect(structured.snapshotVerified).toBe(false)
      expect(structured.code.state).toBe('stale')
      expect(structured.code.items).toEqual([])
      expect(structured.memory.state).toBe('degraded')
      expect(structured.memory.message).toContain('Hindsight recall timed out')
      expect(structured.memory.items.map((item) => item.id)).toEqual(['note-1'])
      expect(structured.memory.items[0]?.truncated).toBe(true)
    } finally {
      fetchMock.mockRestore()
    }
  })
})
