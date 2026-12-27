import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { expect, it } from 'vitest'

import { swarmRunnerScript } from './runner-script'

it('renews a parked MCP call without a model response and rereads the rotated token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agents-swarm-bridge-'))
  const entry = join(dir, 'bridge.mjs')
  const token = join(dir, 'token')
  await Promise.all([writeFile(entry, swarmRunnerScript), writeFile(token, 'old-fixture')])
  const received: unknown[] = []
  const server = createServer(async (request, response) => {
    let input = ''
    for await (const part of request) input += String(part)
    const message = JSON.parse(input)
    received.push({
      url: request.url,
      authorization: request.headers.authorization,
      uid: request.headers['x-swarm-uid'],
      workspaceUid: request.headers['x-swarm-workspace-uid'],
      attempt: request.headers['x-swarm-attempt'],
      operationId: request.headers['x-swarm-operation-id'],
      message,
    })
    const timedOut = received.length === 1
    if (timedOut) await writeFile(token, 'rotated-fixture')
    response.setHeader('Content-Type', 'application/json')
    response.end(
      JSON.stringify({
        id: message.id,
        jsonrpc: '2.0',
        result: { structuredContent: timedOut ? { timedOut } : { posts: ['woke'] } },
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      AGENTS_SWARM_URL: 'http://127.0.0.1:' + address.port,
      AGENTS_SWARM_NAME: 'hive',
      AGENTS_SWARM_UID: 'swarm-uid',
      AGENTS_SWARM_WORKSPACE_UID: 'ws-pvc-uid-1',
      AGENTS_SWARM_ATTEMPT: '2',
      AGENTS_SWARM_OPERATION_ID: 'sm-12345678-worker-s2',
      AGENTS_SWARM_TOKEN_PATH: token,
      AGENT_RUN_NAME: 'agent-run',
      AGENT_RUN_UID: 'agent-uid',
      AGENT_RUN_NAMESPACE: 'test-agents',
    },
  })
  const lines = createInterface({ input: child.stdout })
  try {
    const reply = once(lines, 'line', { signal: AbortSignal.timeout(5000) })
    const message = {
      id: 17,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'swarm_wait', arguments: { since: '12' } },
    }
    child.stdin.write(JSON.stringify(message) + '\n')
    expect(JSON.parse((await reply)[0])).toEqual({
      id: 17,
      jsonrpc: '2.0',
      result: { structuredContent: { posts: ['woke'] } },
    })
    const expected = {
      url: '/v1/swarms/hive/mcp?namespace=test-agents',
      uid: 'swarm-uid',
      workspaceUid: 'ws-pvc-uid-1',
      attempt: '2',
      operationId: 'sm-12345678-worker-s2',
      message,
    }
    expect(received).toEqual([
      { ...expected, authorization: 'Bearer old-fixture' },
      { ...expected, authorization: 'Bearer rotated-fixture' },
    ])
  } finally {
    lines.close()
    const exited = once(child, 'exit')
    child.kill()
    await exited
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
