import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CallToolResultSchema, ErrorCode, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { McpRunIdentityError } from '../server/mcp-run-identity'
import { __private } from '../server/metrics'
import { connectColabBridge } from './bridge'
import type { ColabIdentity } from './identity'
import { resolveColabGatewayConfig } from './config'
import { createColabTokenProvider } from './oauth'
import { type ColabRateLimitOptions, ownerPrefix } from './policy'
import { COLAB_MAX_REQUEST_BYTES, createColabGatewayHandler } from './server'
import { COLAB_TOOLS, createColabUpstream } from './upstream'

const identity = {
  agentRun: 'example-run',
  agentRunUid: 'example-run-uid',
  namespace: 'agents',
  serviceAccount: 'codex-auto-ontology-runner',
}
const runCaller = `${identity.namespace}/${identity.agentRun}/${identity.agentRunUid}`
const runPrefix = ownerPrefix(runCaller)
const otherRunCaller = `${identity.namespace}/other-run/other-run-uid`
const otherRunPrefix = ownerPrefix(otherRunCaller)
const recreatedRunCaller = `${identity.namespace}/${identity.agentRun}/recreated-run-uid`
const recreatedRunPrefix = ownerPrefix(recreatedRunCaller)
const ownedRuntime = (suffix: string, prefix = runPrefix) => `runtimes/${prefix}${suffix}`
const url = new URL('http://agents-colab-mcp-gateway.agents.svc.cluster.local:8080/mcp')
const metricsUrl = new URL('/metrics', url)
const toolResult = (structuredContent: Record<string, unknown>): CallToolResult => ({ content: [], structuredContent })
type GoogleRequest = {
  id: string
  method: string
  params: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> }
}

const fixture = (
  options: {
    credentials?: boolean
    callTool?: (rpc: GoogleRequest) => Promise<CallToolResult | Response>
    rateLimits?: ColabRateLimitOptions
    rememberOwner?: (owner: ColabIdentity) => void
  } = {},
) => {
  let projectedToken = 'projected-runner-token'
  const readAdc = vi.fn(async () => {
    if (options.credentials === false) throw new Error('ENOENT')
    return '{"type":"authorized_user","client_id":"client","client_secret":"adc-secret","refresh_token":"refresh-token"}'
  })
  const exchange = vi.fn(async () => Response.json({ access_token: 'colab-only-access-token', expires_in: 3600 }))
  const tokens = createColabTokenProvider('/adc/credentials.json', { read: readAdc, fetch: exchange })
  const config = resolveColabGatewayConfig({})
  const google = vi.fn<FetchLike>(async (input, init) => {
    expect(String(input)).toBe('https://colaboratory.googleapis.com/mcp')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    const headers = new Headers(init?.headers)
    expect(headers.get('x-goog-user-project')).toBe('proompteng')
    expect(headers.get('authorization')).toBe(options.credentials === false ? null : 'Bearer colab-only-access-token')
    expect(headers.get('accept')).toBe('application/json, text/event-stream')
    expect(headers.get('content-type')).toBe('application/json')
    const rpc = JSON.parse(String(init?.body)) as GoogleRequest
    const response = (result: unknown) => ({ jsonrpc: '2.0', id: rpc.id, result })
    if (rpc.method === 'initialize') {
      return Response.json(
        response({
          protocolVersion: rpc.params.protocolVersion,
          serverInfo: { name: 'test-colab', version: '1' },
          capabilities: { tools: {}, resources: {} },
        }),
      )
    }
    if (rpc.method === 'tools/list') {
      return Response.json(
        response({
          tools: [...COLAB_TOOLS, 'unexpected_new_tool'].map((name) => ({ name, inputSchema: { type: 'object' } })),
        }),
      )
    }
    const result = options.callTool ? await options.callTool(rpc) : toolResult({ stdout: '42\n' })
    if (result instanceof Response) return result
    if (rpc.params.name === 'execute_code') {
      const envelope = JSON.stringify(response(result), null, 2)
        .split('\n')
        .map((line) => `data: ${line}`)
        .join('\r\n')
      const progress = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })
      return new Response(`: heartbeat\r\n\r\ndata: ${progress}\r\n\r\n${envelope}\r\n\r\n`, {
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    }
    return Response.json(response(result))
  })
  const audit = vi.fn()
  const verify = vi.fn(async (candidate: string) => {
    if (candidate === projectedToken) return identity
    if (candidate === 'other-run-token') return { ...identity, agentRun: 'other-run', agentRunUid: 'other-run-uid' }
    if (candidate === 'recreated-run-token') return { ...identity, agentRunUid: 'recreated-run-uid' }
    throw new McpRunIdentityError(401, 'invalid_token')
  })
  const handle = createColabGatewayHandler({
    verify,
    rateLimits: options.rateLimits,
    rememberOwner: options.rememberOwner,
    upstream: createColabUpstream({ quotaProject: config.quotaProject, tokens, fetch: google }),
    credentialsReady: tokens.credentialsReady,
    maxConcurrentRuntimes: config.maxConcurrentRuntimes,
    audit,
  })
  const rpc = (method: string, params: Record<string, unknown> = {}, token = projectedToken) =>
    handle(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-goog-user-project': 'ignored-client-project',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    )
  return {
    handle,
    getMetrics: async () => (await handle(new Request(metricsUrl))).text(),
    rpc,
    call: async (name: string, args = {}, token = projectedToken) =>
      (await rpc('tools/call', { name, arguments: args }, token)).json(),
    google,
    exchange,
    audit,
    verify,
    rotateToken: (token: string) => {
      projectedToken = token
    },
  }
}

afterEach(__private.resetMetricsForTest)

it('proxies discovery and JSON/SSE tool results with only approved tools and redacted audit fields', async () => {
  const { rpc, call, google, exchange, audit, getMetrics } = fixture()
  const initialize = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'test-client', version: '1' },
    capabilities: {},
  })
  expect(await initialize.json()).toMatchObject({
    result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
  })
  const tools = (await (await rpc('tools/list')).json()).result.tools
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual([...COLAB_TOOLS])
  expect(await call('get_subscription')).toMatchObject({ result: { structuredContent: { stdout: '42\n' } } })
  const code = 'print(6 * 7) # private notebook'
  const cpuRuntime = ownedRuntime('cpu')
  expect(await call('execute_code', { code, runtime: cpuRuntime })).toMatchObject({
    id: 1,
    result: { structuredContent: { stdout: '42\n' } },
  })
  expect(JSON.parse(String(google.mock.lastCall?.[1]?.body)).params).toEqual({
    name: 'execute_code',
    arguments: { code, runtime: cpuRuntime },
  })
  expect(exchange).toHaveBeenCalledTimes(1)
  expect(audit).toHaveBeenLastCalledWith({
    ...identity,
    tool: 'execute_code',
    status: 'ok',
    errorCode: 'NONE',
    durationMs: expect.any(Number),
  })
  expect(JSON.stringify(audit.mock.calls)).not.toMatch(/private notebook|access-token|adc-secret|stdout/)
  expect(await call('unexpected_new_tool')).toMatchObject({ error: { code: -32602 } })
  expect((await rpc('tools/call', { name: 'execute_code' }, 'wrong-audience-token')).status).toBe(401)
  expect(google).toHaveBeenCalledTimes(4)
  const metrics = await getMetrics()
  expect(metrics).toContain('agents_colab_mcp_tool_calls_total{error_code="NONE",status="ok",tool="execute_code"} 1\n')
  expect(metrics).toContain(
    'agents_colab_mcp_tool_calls_total{error_code="INVALID_ARGUMENT",status="invalid_params",tool="tools/call"} 1\n',
  )
  expect(metrics).not.toMatch(/unexpected_new_tool|example-run|projected-runner-token/)
})

it('stays reachable without ADC, and fails closed before any backend tool or OAuth request', async () => {
  const { handle, call, rpc, google, exchange, audit } = fixture({ credentials: false })
  const ready = await handle(new Request(new URL('/readyz', url)))
  expect(ready.status).toBe(503)
  expect(await ready.json()).toEqual({ credentialsReady: false })
  expect((await handle(new Request(new URL('/healthz', url)))).status).toBe(200)
  expect(await call('create_runtime', { runtime: {} })).toMatchObject({
    error: { data: { code: 'colab_credentials_unavailable' } },
  })
  expect(google).not.toHaveBeenCalled()
  expect(exchange).not.toHaveBeenCalled()
  expect(audit).toHaveBeenLastCalledWith({
    ...identity,
    tool: 'create_runtime',
    status: 'rpc_error',
    errorCode: 'UNAUTHENTICATED',
    durationMs: expect.any(Number),
  })
  expect((await rpc('tools/list')).status).toBe(200)
  expect(google).toHaveBeenCalledTimes(1)
})

const fourRuntimes = () => [
  { name: ownedRuntime('one') },
  { name: ownedRuntime('two', otherRunPrefix) },
  { name: 'runtimes/personal-three' },
  { name: 'runtimes/personal-four' },
]

const privateProxy = 'https://private-proxy.example/?token=never-log'
it.each([
  ['FAILED_PRECONDITION', JSON.stringify({ error: { status: 'FAILED_PRECONDITION', message: privateProxy } })],
  ['FAILED_PRECONDITION', `No available backend with accelerator L4 at ${privateProxy}`],
  ['RESOURCE_EXHAUSTED', JSON.stringify({ status: 'RESOURCE_EXHAUSTED', message: privateProxy })],
  ['DEADLINE_EXCEEDED', `Google returned DEADLINE_EXCEEDED: ${privateProxy}`],
  ['UPSTREAM_ERROR', JSON.stringify({ error: { status: privateProxy } })],
])('audits only the bounded Colab tool error code %s', async (errorCode, text) => {
  const { call, audit, getMetrics } = fixture({
    callTool: async ({ params }) =>
      params.name === 'list_runtimes'
        ? toolResult({ runtimes: [] })
        : {
            isError: true,
            content: [{ type: 'text', text }],
          },
  })
  const series = `agents_colab_mcp_tool_calls_total{error_code="${errorCode}",status="tool_error",tool="create_runtime"}`
  expect(await getMetrics()).toContain(`${series} 0\n`)
  expect(await call('create_runtime', { runtime: {} })).toMatchObject({ result: { isError: true } })
  expect(audit).toHaveBeenLastCalledWith({
    ...identity,
    tool: 'create_runtime',
    status: 'tool_error',
    errorCode,
    durationMs: expect.any(Number),
  })
  expect(JSON.stringify(audit.mock.calls)).not.toMatch(/private-proxy|never-log/)
  const metrics = await getMetrics()
  expect(metrics).toContain(`${series} 1\n`)
  expect(metrics).not.toMatch(/private-proxy|never-log/)
})

it.each([
  [401, 'UNAUTHENTICATED', 'colab_upstream_error'],
  [429, 'RATE_LIMITED', 'colab_upstream_error'],
  [504, 'DEADLINE_EXCEEDED', 'colab_runtime_creation_unconfirmed'],
  [502, 'UPSTREAM_ERROR', 'colab_runtime_creation_unconfirmed'],
])('records HTTP %i as %s without changing create reservation semantics', async (httpStatus, errorCode, rpcCode) => {
  const { call, audit, getMetrics } = fixture({
    callTool: async ({ params }) =>
      params.name === 'list_runtimes'
        ? toolResult({ runtimes: [] })
        : new Response(privateProxy, { status: httpStatus }),
  })
  await expect(call('create_runtime', { runtime: {} })).resolves.toMatchObject({
    error: { data: { code: rpcCode, errorCode } },
  })
  expect(audit).toHaveBeenLastCalledWith(
    expect.objectContaining({ tool: 'create_runtime', status: 'rpc_error', errorCode }),
  )
  const metrics = await getMetrics()
  expect(metrics).toContain(
    `agents_colab_mcp_tool_calls_total{error_code="${errorCode}",status="rpc_error",tool="create_runtime"} 1\n`,
  )
  expect(JSON.stringify(audit.mock.calls) + metrics).not.toContain(privateProxy)
})

it('requeues an HTTP 429 with the identical owned session, execution ID and upload, not a new tool call', async () => {
  const attempts: GoogleRequest[] = []
  const { call, audit } = fixture({
    callTool: async (rpc) => {
      attempts.push(rpc)
      if (attempts.length === 1) return new Response(privateProxy, { status: 429, headers: { 'retry-after': '1' } })
      return toolResult({ stdout: 'ok' })
    },
  })
  const args = {
    session: `${ownedRuntime('gpu')}/sessions/s1`,
    executionId: crypto.randomUUID(),
    code: 'a'.repeat(240 * 1024),
  }
  const started = performance.now()
  expect(await call('execute_code', args)).toMatchObject({ result: { structuredContent: { stdout: 'ok' } } })
  expect(performance.now() - started).toBeGreaterThanOrEqual(990)
  expect(attempts.map((rpc) => rpc.params.arguments)).toEqual([args, args])
  expect(audit).toHaveBeenCalledTimes(1)
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'ok', upstream429s: 1 }))
  expect(JSON.stringify(audit.mock.calls)).not.toContain(privateProxy)
})

it('passes through long Retry-After hints in the HTTP and JSON-RPC responses without replay', async () => {
  const { call, rpc, google } = fixture({
    callTool: async () => new Response(privateProxy, { status: 429, headers: { 'retry-after': '1200' } }),
  })
  const response = await rpc('tools/call', {
    name: 'execute_code',
    arguments: { runtime: ownedRuntime('gpu'), code: 'private' },
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('retry-after')).toBe('1200')
  const payload = await response.json()
  expect(payload).toMatchObject({
    error: { data: { code: 'colab_upstream_error', errorCode: 'RATE_LIMITED', retryAfterSeconds: 1200 } },
  })
  expect(JSON.stringify(payload)).not.toContain('private')
  // No other run needs to spend its entire wait budget on a known twenty-minute pause.
  expect(await call('execute_code', { runtime: ownedRuntime('gpu'), code: '2' })).toMatchObject({
    error: { data: { errorCode: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) } },
  })
  expect(google).toHaveBeenCalledTimes(1)
})

it('does not replay ambiguous execute failures or a kernel error mentioning throttling', async () => {
  for (const result of [
    new Response(null, { status: 503 }),
    { isError: true, content: [{ type: 'text' as const, text: 'rate limit exceeded' }] },
    toolResult({ executionError: { name: 'Error', message: 'HTTP 429' } }),
  ]) {
    const { call, google } = fixture({ callTool: async () => result })
    await call('execute_code', { session: `${ownedRuntime('gpu')}/sessions/s1`, code: 'private' })
    expect(google).toHaveBeenCalledTimes(1)
  }
})

it.each(['create_runtime', 'execute_code'])(
  'reports %s waiters, then drains the gauge on quota timeout',
  async (tool) => {
    const rememberOwner = vi.fn()
    const { call, rpc, getMetrics } = fixture({
      rememberOwner,
      rateLimits: { createRuntimePerMinute: 1, executeCodePerMinute: 1, waitTimeoutMs: 300 },
      callTool: async ({ params }) => (params.name === 'list_runtimes' ? toolResult({ runtimes: [] }) : toolResult({})),
    })
    const args = tool === 'execute_code' ? { runtime: ownedRuntime('gpu'), code: 'private' } : { runtime: {} }
    const series = `agents_colab_mcp_queue_depth{tool="${tool}"}`
    expect(await call(tool, args)).toHaveProperty('result')
    expect(rememberOwner).toHaveBeenCalledWith(identity)
    expect(await getMetrics()).toContain(`${series} 0\n`)
    const queued = rpc('tools/call', { name: tool, arguments: args })
    await vi.waitFor(async () => expect(await getMetrics()).toContain(`${series} 1\n`))
    const response = await queued
    const seconds = Number(response.headers.get('retry-after'))
    expect(seconds).toBeGreaterThan(0)
    expect(await response.json()).toMatchObject({
      error: { data: { code: 'colab_rate_limit_timeout', errorCode: 'RATE_LIMITED', retryAfterSeconds: seconds } },
    })
    const metrics = await getMetrics()
    expect(metrics).toContain(`${series} 0\n`)
    expect(metrics).not.toContain(identity.agentRunUid)
  },
)

it('adds structured backoff to tool and JSON-RPC rate limits without replaying tool errors', async () => {
  const { rpc, google } = fixture({
    callTool: async ({ id, params }) =>
      params.name === 'create_runtime'
        ? Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: 'busy', data: { errorCode: 'RATE_LIMITED', retryAfterSeconds: 89 } },
          })
        : params.name === 'list_runtimes'
          ? toolResult({ runtimes: [] })
          : { isError: true, content: [{ type: 'text', text: 'Too many requests' }] },
  })
  const response = await rpc('tools/call', { name: 'execute_code', arguments: { runtime: ownedRuntime('gpu') } })
  expect(response.headers.get('retry-after')).toBe('62')
  expect(await response.json()).toMatchObject({
    result: { isError: true, structuredContent: { errorCode: 'RATE_LIMITED', retryAfterSeconds: 62 } },
  })
  expect(google).toHaveBeenCalledOnce()
  const rejected = await rpc('tools/call', { name: 'create_runtime', arguments: { runtime: {} } })
  expect(rejected.headers.get('retry-after')).toBe('89')
  expect(await rejected.json()).toMatchObject({
    error: { data: { code: 'colab_runtime_creation_unconfirmed', errorCode: 'RATE_LIMITED', retryAfterSeconds: 89 } },
  })
})

it('accepts multi-megabyte execute_code payloads up to 4 MiB and rejects payloads above 4 MiB with 413', async () => {
  const { rpc } = fixture({
    callTool: async ({ params }) => {
      if (params.name === 'execute_code') return toolResult({ stdout: 'ok\n' })
      return toolResult({ runtimes: [] })
    },
  })
  const send = (codeBytes: number) =>
    rpc('tools/call', {
      name: 'execute_code',
      arguments: { session: `${ownedRuntime('gpu')}/sessions/s1`, code: 'a'.repeat(codeBytes) },
    })

  const accepted = await send(1024 * 1024)
  expect(accepted.status).toBe(200)
  await expect(accepted.json()).resolves.toMatchObject({ result: { structuredContent: { stdout: 'ok\n' } } })

  const rejected = await send(COLAB_MAX_REQUEST_BYTES + 1024)
  expect(rejected.status).toBe(413)
  await expect(rejected.json()).resolves.toEqual({ error: 'request_too_large' })
})

it('keeps the Google quota code when the HTTP error has a structured body', async () => {
  const { call, audit, getMetrics } = fixture({
    callTool: async ({ params }) =>
      params.name === 'list_runtimes'
        ? toolResult({ runtimes: [] })
        : Response.json({ error: { status: 'RESOURCE_EXHAUSTED', message: privateProxy } }, { status: 429 }),
  })
  expect(await call('create_runtime', { runtime: {} })).toMatchObject({
    error: { data: { code: 'colab_upstream_error' } },
  })
  expect(audit).toHaveBeenLastCalledWith(
    expect.objectContaining({ tool: 'create_runtime', status: 'rpc_error', errorCode: 'RESOURCE_EXHAUSTED' }),
  )
  expect(await getMetrics()).toContain(
    'agents_colab_mcp_tool_calls_total{error_code="RESOURCE_EXHAUSTED",status="rpc_error",tool="create_runtime"} 1\n',
  )
})
const runtimeLimit = { error: { data: { code: 'colab_runtime_limit_reached' } } }
const runtimeAlreadyReserved = { error: { data: { code: 'colab_runtime_already_reserved' } } }
const runtimeForbidden = { error: { data: { code: 'colab_runtime_forbidden' } } }
const deadlineExceededResult: CallToolResult = {
  isError: true,
  content: [{ type: 'text', text: '{"error":{"status":"DEADLINE_EXCEEDED"}}' }],
}

it('counts simultaneous and not-yet-listed creates against the five-runtime cap', async () => {
  const runtimes = fourRuntimes()
  let createCount = 0
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const { call } = fixture({
    callTool: async ({ params }) => {
      if (params.name === 'list_runtimes') return toolResult({ runtimes })
      if (params.name === 'delete_runtime') {
        const index = runtimes.findIndex((runtime) => runtime.name === params.arguments?.name)
        if (index >= 0) runtimes.splice(index, 1)
        return toolResult({})
      }
      expect(params.name).toBe('create_runtime')
      if (++createCount === 1) {
        started.resolve()
        await finish.promise
      }
      return toolResult({
        name: `runtimes/${params.arguments?.runtimeId}`,
        connectionInfo: { url: 'https://proxy.example', token: 'secret-proxy-token' },
      })
    },
  })
  const create = (runtimeId: string) => call('create_runtime', { runtime: {}, runtimeId })
  const first = create('fifth')
  try {
    await started.promise
    const denied = await create('sixth')
    expect(denied).toMatchObject(runtimeLimit)
    expect(denied.error.message).toContain('Reuse an active runtime or call delete_runtime first.')
  } finally {
    finish.resolve()
  }
  const firstResult = await first
  expect(firstResult).toMatchObject({ result: { structuredContent: { name: ownedRuntime('fifth') } } })
  expect(firstResult.result.structuredContent).not.toHaveProperty('connectionInfo')
  expect(await create('sixth')).toMatchObject(runtimeLimit)
  runtimes.push({ name: ownedRuntime('fifth') })
  expect(await create('sixth')).toMatchObject(runtimeLimit)
  expect(await call('delete_runtime', { name: 'runtimes/personal-three' })).toMatchObject(runtimeForbidden)
  await call('delete_runtime', { name: ownedRuntime('one') })
  expect(await create('sixth')).toMatchObject({ result: { structuredContent: { name: ownedRuntime('sixth') } } })
  expect(createCount).toBe(2)
})

it('fails closed on an unverified count and retains the slot after an unconfirmed create', async () => {
  let list = toolResult({ notRuntimes: [] })
  const create = vi.fn<() => Promise<CallToolResult>>(async () => {
    throw new Error('socket lost while creating runtime')
  })
  const { call } = fixture({
    callTool: ({ params }) => (params.name === 'list_runtimes' ? Promise.resolve(list) : create()),
  })
  expect(await call('create_runtime', { runtime: {} })).toMatchObject({
    error: { data: { code: 'colab_runtime_count_unavailable' } },
  })
  expect(create).not.toHaveBeenCalled()
  list = toolResult({ runtimes: fourRuntimes() })
  create.mockResolvedValueOnce({
    isError: true,
    content: [{ type: 'text', text: '{"error":{"status":"RESOURCE_EXHAUSTED"}}' }],
  })
  expect(await call('create_runtime', { runtime: {} })).toMatchObject({ result: { isError: true } })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth' })).toMatchObject({
    error: { data: { code: 'colab_runtime_creation_unconfirmed' } },
  })
  expect(await call('create_runtime', { runtime: {} })).toMatchObject(runtimeLimit)
  expect(create).toHaveBeenCalledTimes(2)
})

it('allows matching idempotent create_runtime retries after DEADLINE_EXCEEDED at 5/5 capacity while rejecting conflicts', async () => {
  const runtimes = fourRuntimes()
  const requestId = '11111111-1111-4111-8111-111111111111'
  const otherRequestId = '22222222-2222-4222-8222-222222222222'
  let attempt = 0
  const retryStarted = Promise.withResolvers<void>()
  const finishRetry = Promise.withResolvers<void>()
  const { call } = fixture({
    callTool: async ({ params }) => {
      if (params.name === 'list_runtimes') return toolResult({ runtimes })
      if (params.name === 'delete_runtime') {
        const index = runtimes.findIndex((runtime) => runtime.name === params.arguments?.name)
        if (index >= 0) runtimes.splice(index, 1)
        return toolResult({})
      }
      expect(params.name).toBe('create_runtime')
      attempt++
      if (attempt === 1) return deadlineExceededResult
      if (attempt === 2) {
        retryStarted.resolve()
        await finishRetry.promise
      }
      return toolResult({ name: `runtimes/${params.arguments?.runtimeId}` })
    },
  })

  // 1. Initial create_runtime at 4/5 returns DEADLINE_EXCEEDED and retains its 5th slot.
  expect(
    await call('create_runtime', {
      runtime: { region: 'us-central1', machineType: 'n1-standard-4' },
      runtimeId: 'fifth',
      requestId,
    }),
  ).toMatchObject({ result: { isError: true } })

  // 2. Brand-new runtimeId at 5/5 is rejected by capacity limit.
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth', requestId: otherRequestId })).toMatchObject(
    runtimeLimit,
  )

  // 3. Conflicting requestId, mutated runtime spec, or different AgentRun cannot hijack the reserved slot.
  expect(
    await call('create_runtime', {
      runtime: { region: 'us-central1', machineType: 'n1-standard-4' },
      runtimeId: 'fifth',
      requestId: otherRequestId,
    }),
  ).toMatchObject(runtimeAlreadyReserved)
  expect(
    await call('create_runtime', {
      runtime: { region: 'us-central1', machineType: 'a2-highgpu-1g' },
      runtimeId: 'fifth',
      requestId,
    }),
  ).toMatchObject(runtimeAlreadyReserved)
  // Another AgentRun using the same short runtimeId gets its own prefix and hits the global 5/5 limit.
  expect(
    await call(
      'create_runtime',
      {
        runtime: { region: 'us-central1', machineType: 'n1-standard-4' },
        runtimeId: 'fifth',
        requestId,
      },
      'other-run-token',
    ),
  ).toMatchObject(runtimeLimit)
  // Another AgentRun attempting to spoof Run A's prefixed runtimeId is rejected as forbidden before upstream.
  expect(
    await call(
      'create_runtime',
      {
        runtime: { region: 'us-central1', machineType: 'n1-standard-4' },
        runtimeId: `${runPrefix}fifth`,
        requestId,
      },
      'other-run-token',
    ),
  ).toMatchObject(runtimeForbidden)

  // 4. Matching idempotent retry (case-insensitive UUID, equivalent runtime key order) succeeds at 5/5 capacity.
  const retry = call('create_runtime', {
    runtime: { machineType: 'n1-standard-4', region: 'us-central1' },
    runtimeId: 'fifth',
    requestId: requestId.toUpperCase(),
  })
  try {
    await retryStarted.promise
    // A concurrent duplicate retry while the first retry is still in-flight is rejected.
    expect(
      await call('create_runtime', {
        runtime: { machineType: 'n1-standard-4', region: 'us-central1' },
        runtimeId: 'fifth',
        requestId,
      }),
    ).toMatchObject(runtimeAlreadyReserved)
  } finally {
    finishRetry.resolve()
  }
  expect(await retry).toMatchObject({ result: { structuredContent: { name: ownedRuntime('fifth') } } })

  // 5. Reservation settles cleanly without double-counting once observed by list_runtimes and freed on delete.
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject(runtimeLimit)
  runtimes.push({ name: ownedRuntime('fifth') })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject(runtimeLimit)
  await call('delete_runtime', { name: ownedRuntime('one') })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject({
    result: { structuredContent: { name: ownedRuntime('sixth') } },
  })
  expect(attempt).toBe(3)
})

it('retains an uncertain reservation when a retried create_runtime is rejected, releasing only on confirmed delete', async () => {
  const runtimes = fourRuntimes()
  const requestId = '33333333-3333-4333-8333-333333333333'
  let attempt = 0
  const { call } = fixture({
    callTool: async ({ params }) => {
      if (params.name === 'list_runtimes') return toolResult({ runtimes })
      if (params.name === 'delete_runtime') return toolResult({})
      expect(params.name).toBe('create_runtime')
      attempt++
      if (attempt === 1) return deadlineExceededResult
      if (attempt === 2) {
        return { isError: true, content: [{ type: 'text', text: '{"error":{"status":"ALREADY_EXISTS"}}' }] }
      }
      if (attempt === 3) {
        return { isError: true, content: [{ type: 'text', text: '{"error":{"status":"RESOURCE_EXHAUSTED"}}' }] }
      }
      return toolResult({ name: ownedRuntime('sixth') })
    },
  })

  // Initial create times out -> slot retained.
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth', requestId })).toMatchObject({
    result: { isError: true },
  })
  // Retry gets ALREADY_EXISTS before list_runtimes catches up -> slot stays retained (not undercounted).
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth', requestId })).toMatchObject({
    result: { isError: true },
  })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject(runtimeLimit)
  // Retry gets RESOURCE_EXHAUSTED -> does not cancel the in-flight create, so the reservation stays held.
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth', requestId })).toMatchObject({
    result: { isError: true },
  })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject(runtimeLimit)
  // Confirmed deletion releases the uncertain reservation so a new runtime fits.
  expect(await call('delete_runtime', { name: ownedRuntime('fifth') })).toMatchObject({
    result: { structuredContent: {} },
  })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject({
    result: { structuredContent: { name: ownedRuntime('sixth') } },
  })
  expect(attempt).toBe(4)
})

it('allows a matching idempotent retry even if Google already listed the runtime after DEADLINE_EXCEEDED', async () => {
  const runtimes = fourRuntimes()
  const requestId = '44444444-4444-4444-8444-444444444444'
  let attempt = 0
  const { call } = fixture({
    callTool: async ({ params }) => {
      if (params.name === 'list_runtimes') return toolResult({ runtimes })
      expect(params.name).toBe('create_runtime')
      if (++attempt === 1) return deadlineExceededResult
      return toolResult({ name: ownedRuntime('fifth') })
    },
  })

  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth', requestId })).toMatchObject({
    result: { isError: true },
  })
  // Google finished creating the runtime before the client retried the identical request.
  runtimes.push({ name: ownedRuntime('fifth') })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'fifth', requestId })).toMatchObject({
    result: { structuredContent: { name: ownedRuntime('fifth') } },
  })
  expect(await call('create_runtime', { runtime: {}, runtimeId: 'sixth' })).toMatchObject(runtimeLimit)
  expect(attempt).toBe(2)
})

it('isolates runtimes and sessions per verified AgentRun and strips proxy credentials across gateway calls', async () => {
  const runARuntime = ownedRuntime('gpu-a')
  const runBRuntime = ownedRuntime('gpu-b', otherRunPrefix)
  const humanRuntime = 'runtimes/personal-human-gpu'
  const runASession = `${runARuntime}/sessions/sess-a1`
  const runBSession = `${runBRuntime}/sessions/sess-b1`
  const upstreamRuntimes = [
    {
      name: runARuntime,
      state: 'RUNNING',
      connectionInfo: { url: 'https://proxy-a.example', token: 'token-a' },
      proxy_token: 'proxy-secret-a',
    },
    {
      name: runBRuntime,
      state: 'RUNNING',
      connection_info: { url: 'https://proxy-b.example', access_token: 'token-b' },
      accessToken: 'access-secret-b',
    },
    {
      name: humanRuntime,
      state: 'RUNNING',
      connectionInfo: { url: 'https://proxy-human.example', token: 'token-human' },
    },
  ]

  const upstreamCall = vi.fn(async ({ params }: GoogleRequest): Promise<CallToolResult> => {
    if (params.name === 'list_runtimes') {
      return {
        structuredContent: { runtimes: upstreamRuntimes },
        content: [{ type: 'text', text: JSON.stringify({ runtimes: upstreamRuntimes }) }],
      }
    }
    if (params.name === 'get_runtime') {
      const match = upstreamRuntimes.find((r) => r.name === params.arguments?.name)
      return {
        structuredContent: match,
        content: [{ type: 'text', text: JSON.stringify(match) }],
      }
    }
    return toolResult({ ok: true })
  })

  const { call, google } = fixture({ callTool: upstreamCall })

  // Run B sees only its own runtime in both structuredContent and content text, with credentials stripped.
  const listB = await call('list_runtimes', {}, 'other-run-token')
  expect(listB.result.structuredContent).toEqual({
    runtimes: [{ name: runBRuntime, state: 'RUNNING' }],
  })
  expect(JSON.parse(listB.result.content[0].text)).toEqual({
    runtimes: [{ name: runBRuntime, state: 'RUNNING' }],
  })
  expect(JSON.stringify(listB)).not.toMatch(
    /gpu-a|personal-human|token-a|token-b|proxy-secret|access-secret|connectionInfo|connection_info/,
  )

  // Run B can inspect its own runtime without receiving connectionInfo or tokens.
  const getB = await call('get_runtime', { name: runBRuntime }, 'other-run-token')
  expect(getB.result.structuredContent).toEqual({ name: runBRuntime, state: 'RUNNING' })
  expect(JSON.parse(getB.result.content[0].text)).toEqual({ name: runBRuntime, state: 'RUNNING' })

  const callsBeforeForbidden = google.mock.calls.length

  // Run B is rejected BEFORE upstream for every cross-run, human, and traversal target.
  const forbiddenCalls: Array<[string, Record<string, unknown>]> = [
    ['get_runtime', { name: runARuntime }],
    ['get_runtime', { name: humanRuntime }],
    ['get_runtime', { name: `${runBRuntime}/../${runPrefix}gpu-a` }],
    ['delete_runtime', { name: runARuntime }],
    ['delete_runtime', { runtime_name: runARuntime }],
    ['list_sessions', { parent: runARuntime }],
    ['create_session', { parent: runARuntime }],
    ['delete_session', { name: runASession }],
    ['delete_session', { session: `${runBRuntime}/sessions/../other` }],
    ['execute_code', { code: 'print(1)', session: runASession }],
    ['execute_code', { code: 'print(1)', runtime: runARuntime }],
    ['execute_code', { code: 'print(1)', runtime: runBRuntime, session: runASession }],
    ['execute_code', { code: 'print(1)', runtime: `${runBRuntime}/../${runPrefix}gpu-a` }],
  ]
  for (const [toolName, toolArgs] of forbiddenCalls) {
    expect(await call(toolName, toolArgs, 'other-run-token')).toMatchObject(runtimeForbidden)
  }
  expect(google).toHaveBeenCalledTimes(callsBeforeForbidden)

  // Run B succeeds on its own session/runtime tools.
  expect(await call('list_sessions', { parent: runBRuntime }, 'other-run-token')).toMatchObject({
    result: { structuredContent: { ok: true } },
  })
  expect(await call('create_session', { parent: runBRuntime }, 'other-run-token')).toMatchObject({
    result: { structuredContent: { ok: true } },
  })
  expect(await call('execute_code', { code: 'print(1)', session: runBSession }, 'other-run-token')).toMatchObject({
    result: { structuredContent: { ok: true } },
  })
  expect(await call('delete_session', { name: runBSession }, 'other-run-token')).toMatchObject({
    result: { structuredContent: { ok: true } },
  })

  // A recreated AgentRun with the same namespace/name but a new UID gets a distinct prefix and cannot touch Run A.
  expect(recreatedRunPrefix).not.toBe(runPrefix)
  const listRecreated = await call('list_runtimes', {}, 'recreated-run-token')
  expect(listRecreated.result.structuredContent).toEqual({ runtimes: [] })
  const callsBeforeRecreatedForbidden = google.mock.calls.length
  expect(await call('get_runtime', { name: runARuntime }, 'recreated-run-token')).toMatchObject(runtimeForbidden)
  expect(await call('delete_runtime', { name: runARuntime }, 'recreated-run-token')).toMatchObject(runtimeForbidden)
  expect(await call('execute_code', { code: 'print(1)', session: runASession }, 'recreated-run-token')).toMatchObject(
    runtimeForbidden,
  )
  expect(google).toHaveBeenCalledTimes(callsBeforeRecreatedForbidden)
})

const withBridge = async (
  handle: ReturnType<typeof fixture>['handle'],
  run: (client: Client, tokenPath: string) => Promise<void>,
) => {
  const directory = await mkdtemp(join(tmpdir(), 'colab-bridge-test-'))
  const tokenPath = join(directory, 'token')
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'stdio-test-client', version: '1.0.0' })
  let stop: Awaited<ReturnType<typeof connectColabBridge>> | undefined
  try {
    await writeFile(tokenPath, 'projected-runner-token\n')
    stop = await connectColabBridge(serverTransport, {
      gatewayUrl: url,
      tokenPath,
      fetch: (input, init) => handle(new Request(input, init)),
    })
    await client.connect(clientTransport)
    await run(client, tokenPath)
  } finally {
    await client.close()
    await stop?.()
    await rm(directory, { recursive: true, force: true })
  }
}

it('bridges MCP discovery and calls with the rotated projected token, without network I/O', async () => {
  const options = { credentials: true }
  const { handle, rotateToken, verify } = fixture(options)
  await withBridge(handle, async (client, tokenPath) => {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...COLAB_TOOLS])
    const cpuRuntime = ownedRuntime('cpu')
    await expect(
      client.callTool(
        { name: 'execute_code', arguments: { code: 'print(42)', runtime: cpuRuntime } },
        CallToolResultSchema,
      ),
    ).resolves.toMatchObject({ structuredContent: { stdout: '42\n' } })
    rotateToken('rotated-token')
    await writeFile(tokenPath, 'rotated-token')
    options.credentials = false
    await expect(
      client.callTool(
        { name: 'execute_code', arguments: { code: 'print(42)', runtime: cpuRuntime } },
        CallToolResultSchema,
      ),
    ).rejects.toMatchObject({
      data: { code: 'colab_credentials_unavailable' },
    })
    expect(verify).toHaveBeenLastCalledWith('rotated-token')
  })
})

const useBridgeClock = () => {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

it('aborts a stalled gateway POST when the bridge itself times out', async () => {
  useBridgeClock()
  const { handle } = fixture()
  const posted = Promise.withResolvers<AbortSignal>()
  const stalled = async (request: Request) => {
    if (request.method === 'POST' && (await request.clone().json()).method === 'tools/call') {
      posted.resolve(request.signal)
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    }
    return handle(request)
  }
  await withBridge(stalled, async (client) => {
    const call = client.callTool(
      { name: 'execute_code', arguments: { runtime: ownedRuntime('cpu'), code: '1' } },
      CallToolResultSchema,
      { timeout: 990_000 },
    )
    const signal = await posted.promise
    const rejected = expect(call).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
    await vi.advanceTimersByTimeAsync(960_000)
    await rejected
    expect(signal.aborted).toBe(true)
  })
})

it.each(['cancellation', 'timeout'])(
  'skips a queued bridge call after client %s without costing a start',
  async (end) => {
    useBridgeClock()
    const starts: [unknown, number][] = []
    const rememberOwner = vi.fn()
    const { handle, call, getMetrics } = fixture({
      rememberOwner,
      rateLimits: { executeCodePerMinute: 7 },
      callTool: async ({ params }) => {
        starts.push([params.arguments?.code, Date.now()])
        return toolResult({ ok: true })
      },
    })
    const peer = async (code: string) => {
      const result = await call(
        'execute_code',
        { runtime: ownedRuntime('cpu', otherRunPrefix), code },
        'other-run-token',
      )
      expect(result).toMatchObject({ result: { structuredContent: { ok: true } } })
    }
    await Promise.all(Array.from({ length: 7 }, () => peer('prime')))
    expect(starts).toHaveLength(7)
    await withBridge(handle, async (client) => {
      const execute = (code: string) => ({ name: 'execute_code', arguments: { runtime: ownedRuntime('cpu'), code } })
      const liveQueued = Promise.withResolvers<void>()
      const abandonedQueued = Promise.withResolvers<void>()
      rememberOwner.mockImplementationOnce(liveQueued.resolve).mockImplementationOnce(abandonedQueued.resolve)
      const live = client.callTool(execute('live'), CallToolResultSchema, { timeout: 180_000 })
      await liveQueued.promise
      const controller = new AbortController()
      const abandoned = client.callTool(execute('abandoned'), CallToolResultSchema, {
        signal: controller.signal,
        timeout: 1_000,
      })
      await abandonedQueued.promise
      expect(await getMetrics()).toContain('agents_colab_mcp_queue_depth{tool="execute_code"} 2\n')
      const rejected = expect(abandoned).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
      if (end === 'cancellation') controller.abort()
      else await vi.advanceTimersByTimeAsync(1_000)
      await rejected

      const peers = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']
      const pending = peers.map(peer)
      await vi.advanceTimersByTimeAsync(124_000)
      await expect(live).resolves.toMatchObject({ structuredContent: { ok: true } })
      await Promise.all(pending)
      expect(starts.slice(7)).toEqual(['live', ...peers].map((code) => [code, 62_000]))
      expect(await getMetrics()).toContain('agents_colab_mcp_queue_depth{tool="execute_code"} 0\n')
    })
  },
)
