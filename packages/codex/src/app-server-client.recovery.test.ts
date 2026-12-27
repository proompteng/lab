import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { CodexAppServerClient, type CodexApprovalLifecycleEvent } from './app-server-client'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const createFakeAppServer = async (scriptBody: string) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-recovery-client-'))
  tempDirs.push(dir)
  const binaryPath = join(dir, 'fake-codex')
  await writeFile(
    binaryPath,
    `#!/usr/bin/env bun
import { createInterface } from 'node:readline'
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const input = createInterface({ input: process.stdin })
input.on('close', () => process.exit(0))
${scriptBody}
`,
    { mode: 0o700 },
  )
  await chmod(binaryPath, 0o700)
  return binaryPath
}

describe('CodexAppServerClient recovery inspection and approval lifecycle', () => {
  it('inspects native thread status, pending approval flags, unresolved tools, and clientUserMessageId', async () => {
    const binaryPath = await createFakeAppServer(`
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: {} })
  if (method === 'thread/read') {
    return send({
      id,
      result: {
        thread: {
          id: params.threadId,
          status: { type: 'active', activeFlags: ['waitingOnApproval'] },
          turns: [],
        },
        readState: null,
      },
    })
  }
  if (method === 'thread/turns/list') {
    return send({
      id,
      result: {
        data: [
          {
            id: 'turn-7',
            clientTurnId: 'client-turn-7',
            status: 'inProgress',
            itemsView: 'full',
            items: [
              { type: 'userMessage', id: 'u-1', clientId: 'agentrun:run-1:op:turn-1', content: [] },
              {
                type: 'commandExecution',
                id: 'cmd-1',
                command: 'echo hi',
                cwd: '/workspace/lab',
                status: 'inProgress',
                exitCode: null,
                durationMs: null,
              },
              {
                type: 'mcpToolCall',
                id: 'mcp-1',
                server: 'colab',
                tool: 'execute_code',
                status: 'completed',
              },
            ],
            error: null,
            metadata: null,
            rootTurnId: null,
            startedAt: 100,
            completedAt: null,
            durationMs: null,
          },
        ],
        nextCursor: null,
        backwardsCursor: null,
      },
    })
  }
})
`)

    const client = new CodexAppServerClient({ binaryPath, logger: () => {} })
    try {
      const inspected = await client.inspectThreadState('thread-1')
      expect(inspected).toEqual({
        available: true,
        threadId: 'thread-1',
        sessionExists: true,
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
        waitingOnApproval: true,
        waitingOnUserInput: false,
        latestTurn: {
          id: 'turn-7',
          clientTurnId: 'client-turn-7',
          status: 'inProgress',
          itemsView: 'full',
          hasAssistantResponse: false,
          toolCalls: [
            {
              itemId: 'cmd-1',
              toolName: 'commandExecution',
              kind: 'commandExecution',
              status: 'in_progress',
              exitCode: null,
            },
            {
              itemId: 'mcp-1',
              toolName: 'colab:execute_code',
              kind: 'mcpToolCall',
              status: 'completed',
            },
          ],
        },
        unresolvedToolCallIds: ['cmd-1'],
        observedClientUserMessageIds: ['client-turn-7', 'agentrun:run-1:op:turn-1'],
      })
    } finally {
      await client.stopAndWait()
    }
  })

  it('reports explicit capability unavailability when thread/read is unsupported and falls back when thread/turns/list is unsupported', async () => {
    const unsupportedReadBinary = await createFakeAppServer(`
input.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: {} })
  if (method === 'thread/read') return send({ id, error: { code: -32601, message: 'Method not found' } })
})
`)
    const client1 = new CodexAppServerClient({ binaryPath: unsupportedReadBinary, logger: () => {} })
    try {
      const inspected = await client1.inspectThreadState('thread-unsupported')
      expect(inspected.available).toBe(false)
      expect(inspected.unavailableReason).toBe('thread/read_unsupported')
      expect(inspected.sessionExists).toBe(false)
    } finally {
      await client1.stopAndWait()
    }

    const fallbackTurnsBinary = await createFakeAppServer(`
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: {} })
  if (method === 'thread/turns/list') return send({ id, error: { code: -32601, message: 'Method not found' } })
  if (method === 'thread/read') {
    const turns = params.includeTurns
      ? [{
          id: 'turn-1',
          clientTurnId: null,
          status: 'completed',
          itemsView: 'full',
          items: [
            { type: 'userMessage', id: 'u-1', clientId: 'agentrun:run-2:op:turn-1', content: [] },
            { type: 'agentMessage', id: 'a-1', text: 'done', phase: null },
          ],
        }]
      : []
    return send({ id, result: { thread: { id: params.threadId, status: { type: 'idle' }, turns }, readState: null } })
  }
})
`)
    const client2 = new CodexAppServerClient({ binaryPath: fallbackTurnsBinary, logger: () => {} })
    try {
      const inspected = await client2.inspectThreadState('thread-fallback')
      expect(inspected.available).toBe(true)
      expect(inspected.sessionExists).toBe(true)
      expect(inspected.latestTurn?.id).toBe('turn-1')
      expect(inspected.latestTurn?.hasAssistantResponse).toBe(true)
      expect(inspected.observedClientUserMessageIds).toEqual(['agentrun:run-2:op:turn-1'])
    } finally {
      await client2.stopAndWait()
    }
  })

  it('reports missing session cleanly when thread/read returns not found', async () => {
    const binaryPath = await createFakeAppServer(`
input.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: {} })
  if (method === 'thread/read') return send({ id, error: { code: -32001, message: 'no rollout found for thread' } })
})
`)
    const client = new CodexAppServerClient({ binaryPath, logger: () => {} })
    try {
      const inspected = await client.inspectThreadState('missing-thread')
      expect(inspected.available).toBe(true)
      expect(inspected.sessionExists).toBe(false)
      expect(inspected.status).toEqual({ type: 'notLoaded' })
    } finally {
      await client.stopAndWait()
    }
  })

  it('forwards optional clientUserMessageId on turn/start and emits approval lifecycle events', async () => {
    const binaryPath = await createFakeAppServer(`
input.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') return send({ id: msg.id, result: {} })
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thread-live' } } })
  if (msg.method === 'turn/start') {
    if (msg.params.clientUserMessageId !== 'agentrun:r1:op:turn-1') {
      return send({ id: msg.id, error: { code: -32602, message: 'missing clientUserMessageId' } })
    }
    send({ id: msg.id, result: { turn: { id: 'turn-live', status: 'inProgress', items: [] } } })
    send({
      id: 'srv-approval-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-live', turnId: 'turn-live', itemId: 'cmd-9' },
    })
    return
  }
  if (msg.id === 'srv-approval-1') {
    send({
      method: 'turn/completed',
      params: { threadId: 'thread-live', turn: { id: 'turn-live', status: 'completed', items: [] } },
    })
  }
})
`)

    const approvalEvents: CodexApprovalLifecycleEvent[] = []
    const client = new CodexAppServerClient({
      binaryPath,
      logger: () => {},
      onApprovalLifecycle: (event) => approvalEvents.push(event),
    })
    try {
      const { stream } = await client.runTurnStream('run check', {
        clientUserMessageId: 'agentrun:r1:op:turn-1',
      })
      for await (const _delta of stream) {
        // drain
      }
      expect(approvalEvents).toEqual([
        {
          phase: 'requested',
          requestId: 'srv-approval-1',
          method: 'item/commandExecution/requestApproval',
          threadId: 'thread-live',
          turnId: 'turn-live',
          itemId: 'cmd-9',
        },
        {
          phase: 'resolved',
          requestId: 'srv-approval-1',
          method: 'item/commandExecution/requestApproval',
          threadId: 'thread-live',
          turnId: 'turn-live',
          itemId: 'cmd-9',
          decision: 'declined',
        },
      ])
    } finally {
      await client.stopAndWait()
    }
  })
})
