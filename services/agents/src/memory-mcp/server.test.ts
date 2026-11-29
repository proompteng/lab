import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, it, vi } from 'vitest'

import { memoryIdentityFixture } from './__tests__/identity'
import { createMemoryMcpHandler, maxMemoryMcpRequestBytes } from './server'

const setup = () => {
  const identity = memoryIdentityFixture()
  const store = {
    get: vi.fn(),
    list: vi.fn(),
    persist: vi.fn(),
    retire: vi.fn(),
    retrieve: vi.fn(async () => []),
  }
  return { ...identity, store, handle: createMemoryMcpHandler({ verify: identity.verify, store }) }
}

const validNote = {
  namespace: 'engineering',
  summary: 'A controller behavior was verified',
  content: 'Wait for the controller to publish the exact runtime UID before relying on the status.',
  commit: 'a'.repeat(40),
  verification: 'Controller job test passed',
  tags: ['agentrun'],
}

const request = (method: string, params?: object, token = 'test-projected-token', path = '/mcp') =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
const toolCall = (name: string, args: object) => request('tools/call', { name, arguments: args })

it('rejects anonymous, invalid-audience and non-AgentRun requests before storage', async () => {
  const { handle, review, job, store } = setup()
  expect((await handle(request('tools/list', undefined, ''))).status).toBe(401)
  expect((await handle(request('tools/list', undefined, 'unknown-token'))).status).toBe(401)
  const audiences = review.audiences
  review.audiences = ['unrelated']
  expect((await handle(request('tools/list'))).status).toBe(401)
  review.audiences = audiences
  job.metadata.ownerReferences = []
  expect((await handle(toolCall('persist_memory', validNote))).status).toBe(403)
  expect(store.persist).not.toHaveBeenCalled()
})

it('does not forward control-plane tools, methods or HTTP routes', async () => {
  const { handle, store } = setup()
  for (const name of ['create_agent_run', 'cancel_agent_run', 'rerun_agent_run', 'execute_sql', '__proto__']) {
    const result = await (await handle(toolCall(name, {}))).json()
    expect(result.result).toMatchObject({ isError: true, structuredContent: { error: 'tool_not_exposed' } })
  }
  expect((await handle(request('tools/list', undefined, undefined, '/v1/agent-runs'))).status).toBe(404)
  expect(store.persist).not.toHaveBeenCalled()
  expect(store.retire).not.toHaveBeenCalled()
})

it.each([
  'sk-proj-fakeCredential',
  'ghp_testCredential',
  'github_pat_testCredential',
  'AKIA0000000000000000',
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'postgres://demo:fake-password@localhost/db',
  'RefreshToken: fake-value',
  'Bearer not-a-real-token',
  'fixture@example.test',
  '000-00-0000',
  '(202) 555-0123',
  'g\u200bhp_testCredential',
])('rejects sensitive submissions without echoing input (%s)', async (content) => {
  const { handle, store } = setup()
  const response = await handle(toolCall('persist_memory', { ...validNote, content }))
  const body = await response.text()
  expect(body).not.toContain(content)
  expect(JSON.parse(body).result).toMatchObject({ isError: true, structuredContent: { error: 'sensitive_input' } })
  expect(store.persist).not.toHaveBeenCalled()
})

it('checks every write field and refuses spoofed provenance or oversized notes', async () => {
  const { handle, store } = setup()
  for (const patch of [
    { namespace: 'fixture@example.test' },
    { summary: 'ghp_testCredential' },
    { tags: ['sk-proj-fakeCredential'] },
    { verification: 'Bearer not-a-real-token' },
    { artifactUri: 's3://agents-artifacts/github_pat_testCredential' },
  ]) {
    const result = await (await handle(toolCall('persist_memory', { ...validNote, ...patch }))).json()
    expect(result.result.structuredContent.error).toBe('sensitive_input')
  }
  for (const patch of [
    { metadata: { agentRunUid: 'forged' } },
    { repository: 'another/repository' },
    { commit: 'abc' },
    { content: '🚀'.repeat(2_001) },
    { artifactUri: 'https://example.test/upload?secret=not-allowed' },
  ]) {
    const result = await (await handle(toolCall('persist_memory', { ...validNote, ...patch }))).json()
    expect(result.result.structuredContent.error).toBe('argument_denied')
  }
  const huge = await handle(toolCall('persist_memory', { ...validNote, content: 'a'.repeat(maxMemoryMcpRequestBytes) }))
  expect(huge.status).toBe(413)
  const retire = await (
    await handle(
      toolCall('memory_retire', {
        id: '11111111-1111-4111-8111-111111111111',
        replacementId: '22222222-2222-4222-8222-222222222222',
        retirementReason: 'Do not store fixture@example.test',
      }),
    )
  ).json()
  expect(retire.result.structuredContent.error).toBe('sensitive_input')
  const search = await (await handle(toolCall('retrieve_memory', { query: 'github_pat_testCredential' }))).json()
  expect(search.result.structuredContent.error).toBe('sensitive_input')
  expect(store.persist).not.toHaveBeenCalled()
  expect(store.retrieve).not.toHaveBeenCalled()
  expect(store.get).not.toHaveBeenCalled()
  expect(store.retire).not.toHaveBeenCalled()
})

it('runs the bundled stdio bridge through HTTP with a rotating projected token', async () => {
  const { handle, rotate, store } = setup()
  const directory = await mkdtemp(join(tmpdir(), 'agents-memory-bridge-'))
  const tokenPath = join(directory, 'token')
  const client = new Client({ name: 'memory-test', version: '1' })
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const result = await handle(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method,
        headers: new Headers(request.headers as Record<string, string>),
        ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      }),
    )
    response.writeHead(result.status, Object.fromEntries(result.headers))
    response.end(Buffer.from(await result.arrayBuffer()))
  })
  try {
    const entry = fileURLToPath(new URL('../../scripts/codex/memory-mcp-bridge.ts', import.meta.url))
    const outfile = join(directory, 'bridge.js')
    await promisify(execFile)('bun', ['build', entry, '--target', 'bun', '--outfile', outfile])
    await writeFile(tokenPath, 'test-projected-token\n')
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test TCP address')
    await client.connect(
      new StdioClientTransport({
        command: 'bun',
        args: [outfile],
        env: { AGENTS_MEMORY_MCP_URL: `http://127.0.0.1:${address.port}/mcp`, AGENTS_MEMORY_MCP_TOKEN_PATH: tokenPath },
      }),
      { timeout: 5000 },
    )
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'retrieve_memory',
      'persist_memory',
      'memory_list',
      'memory_get',
      'memory_retire',
    ])
    rotate('new-projected-token')
    await writeFile(tokenPath, 'new-projected-token\n')
    const result = await client.callTool(
      { name: 'retrieve_memory', arguments: { query: 'AgentRun state' } },
      CallToolResultSchema,
    )
    expect(result.structuredContent).toEqual({ memories: [] })
    expect(store.retrieve).toHaveBeenCalledOnce()
  } finally {
    await client.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { force: true, recursive: true })
  }
})
