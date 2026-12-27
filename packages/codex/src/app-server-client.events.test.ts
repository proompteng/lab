import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import { CodexAppServerBootstrapTimeoutError, CodexAppServerClient } from './app-server-client'

class FakeChildProcess extends EventEmitter {
  pid = 1
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true
    this.signalCode = signal
    this.emit('exit', null, signal)
    return true
  }
}

let spawnMock: MockInstance<typeof childProcess.spawn>

const writeLine = (child: FakeChildProcess, payload: unknown) => {
  child.stdout.write(Buffer.from(`${JSON.stringify(payload)}\n`))
}

const writeLines = (child: FakeChildProcess, payloads: unknown[]) => {
  child.stdout.write(Buffer.from(`${payloads.map((payload) => JSON.stringify(payload)).join('\n')}\n`))
}

type JsonRpcRequest = { id: number; method: string; params?: unknown } & Record<string, unknown>
type JsonRpcMessage = { id?: number; method?: string; params?: unknown; result?: unknown } & Record<string, unknown>

const nextMessage = (child: FakeChildProcess) =>
  new Promise<JsonRpcMessage>((resolve) => {
    let buffer = ''
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      const line = lines.find((candidate) => candidate.trim().length > 0)
      if (!line) return
      child.stdin.off('data', onData)
      resolve(JSON.parse(line) as JsonRpcMessage)
    }
    child.stdin.on('data', onData)
  })

const nextRequest = async (child: FakeChildProcess) => (await nextMessage(child)) as JsonRpcRequest

const respondToInitialize = async (child: FakeChildProcess, inspect?: (request: JsonRpcRequest) => void) => {
  const initReq = await nextRequest(child)
  expect(initReq.method).toBe('initialize')
  inspect?.(initReq)
  writeLine(child, { id: initReq.id, result: {} })
}

const respondToThreadStart = async (
  child: FakeChildProcess,
  threadId: string,
  inspect?: (request: JsonRpcRequest) => void,
) => {
  const request = await nextRequest(child)
  expect(request.method).toBe('thread/start')
  inspect?.(request)
  writeLine(child, {
    id: request.id,
    result: {
      thread: {
        id: threadId,
        preview: '',
        modelProvider: 'test',
        createdAt: 0,
        path: '',
        turns: [],
      },
    },
  })
}

const respondToThreadResume = async (
  child: FakeChildProcess,
  threadId: string,
  inspect?: (request: JsonRpcRequest) => void,
) => {
  const request = await nextRequest(child)
  expect(request.method).toBe('thread/resume')
  inspect?.(request)
  writeLine(child, {
    id: request.id,
    result: {
      thread: {
        id: threadId,
        preview: '',
        modelProvider: 'test',
        createdAt: 0,
        path: '',
        turns: [],
      },
      model: 'gpt-6.3-astra',
      modelProvider: 'openai',
      serviceTier: null,
      cwd: '/workspace/lab',
      instructionSources: [],
      approvalPolicy: 'never',
      approvalsReviewer: { type: 'none' },
      sandbox: { type: 'dangerFullAccess' },
      permissionProfile: null,
      activePermissionProfile: null,
      reasoningEffort: 'high',
    },
  })
}

const respondToTurnStart = async (
  child: FakeChildProcess,
  turnId: string,
  inspect?: (request: JsonRpcRequest) => void,
) => {
  const request = await nextRequest(child)
  expect(request.method).toBe('turn/start')
  inspect?.(request)
  writeLine(child, {
    id: request.id,
    result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } },
  })
}

const respondToGoalSet = async (child: FakeChildProcess, inspect?: (request: JsonRpcRequest) => void) => {
  const request = await nextRequest(child)
  expect(request.method).toBe('thread/goal/set')
  inspect?.(request)
  writeLine(child, {
    id: request.id,
    result: {
      goal: {
        threadId: 'thread-1',
        objective: 'ship AgentRun goals',
        status: 'active',
        tokenBudget: 5000,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    },
  })
}

const setupClient = (options: ConstructorParameters<typeof CodexAppServerClient>[0] = {}) => {
  const child = new FakeChildProcess()
  spawnMock.mockReturnValue(child as unknown as ReturnType<typeof childProcess.spawn>)
  const client = new CodexAppServerClient({ logger: () => {}, ...options })
  return { child, client }
}

const drainStream = async (stream: AsyncGenerator<unknown, unknown, void>) => {
  const deltas: unknown[] = []
  while (true) {
    // eslint-disable-next-line no-await-in-loop
    const next = await stream.next()
    if (next.done) break
    deltas.push(next.value)
  }
  return deltas
}

const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 500)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

describe('CodexAppServerClient v2 notifications', () => {
  beforeEach(() => {
    spawnMock = vi.spyOn(childProcess, 'spawn')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('allows 60 seconds for the initialize handshake before stopping the child', async () => {
    const schedule = vi.spyOn(globalThis, 'setTimeout')
    const { child, client } = setupClient()
    const readiness = client.ensureReady().catch((error) => error)
    try {
      const [expire, timeoutMs] = schedule.mock.calls[0] ?? []
      expect(timeoutMs).toBe(60_000)
      expect(child.killed).toBe(false)
      expire?.()

      expect(await readiness).toBeInstanceOf(CodexAppServerBootstrapTimeoutError)
      expect(child.killed).toBe(true)
    } finally {
      client.stop()
    }
  })

  it('waits for child exit and escalates if startup shutdown ignores SIGTERM', async () => {
    const gracePeriod = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(gracePeriod.signal)
    const { child, client } = setupClient()
    const readiness = client.ensureReady().catch((error) => error)
    const forced = Promise.withResolvers<void>()
    const kill = vi.spyOn(child, 'kill').mockImplementation((signal) => {
      child.killed = true
      if (signal === 'SIGKILL') forced.resolve()
      return true
    })

    const stopping = client.stopAndWait()
    expect(kill).toHaveBeenCalledTimes(1)
    gracePeriod.abort()
    await forced.promise
    expect(kill).toHaveBeenLastCalledWith('SIGKILL')
    child.signalCode = 'SIGKILL'
    child.emit('exit', null, child.signalCode)
    await stopping
    expect(await readiness).toMatchObject({ message: expect.stringContaining('SIGKILL') })
  })

  it('propagates child spawn errors instead of treating them as bootstrap timeouts', async () => {
    const { child, client } = setupClient()
    const error = new Error('spawn codex ENOENT')
    const ready = client.ensureReady()
    child.emit('error', error)
    await expect(ready).rejects.toBe(error)
  })

  it('observes continuation notifications after the requested turn stream has closed', async () => {
    const observed = vi.fn()
    const { child, client } = setupClient({ onNotification: observed })
    await respondToInitialize(child)
    const started = client.runTurnStream('task')
    await respondToThreadStart(child, 'thread-observed')
    await respondToTurnStart(child, 'first-turn')
    const { stream } = await started
    writeLine(child, {
      method: 'turn/completed',
      params: {
        threadId: 'thread-observed',
        turn: { id: 'first-turn', rootTurnId: null, items: [], itemsView: 'full', status: 'completed', error: null },
      },
    })
    await drainStream(stream)
    const continuation = {
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread-observed', turnId: 'next-turn', tokenUsage: { total: { totalTokens: 42 } } },
    }
    writeLine(child, continuation)
    expect(observed).toHaveBeenCalledWith(continuation)
    client.stop()
  })

  it('binds sparse item notifications and keeps reasoning, quota, usage and tools flowing without info chatter', async () => {
    const observed = vi.fn()
    const logger = vi.fn()
    const { child, client } = setupClient({ onNotification: observed, logger })
    try {
      await respondToInitialize(child)
      const started = client.runTurnStream('task')
      await respondToThreadStart(child, 'thread-1')
      await respondToTurnStart(child, 'turn-1')
      const { stream } = await started
      const send = (method: string, params: unknown) => writeLine(child, { method, params })
      send('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'reasoning', type: 'reasoning' } })
      send('item/reasoning/summaryPartAdded', { itemId: 'reasoning', summaryIndex: 0 })
      send('item/reasoning/summaryTextDelta', { itemId: 'reasoning', delta: 'known item' })
      send('item/reasoning/summaryTextDelta', { itemId: 'other', threadId: 'different-thread', delta: 'wrong thread' })
      send('item/reasoning/summaryTextDelta', { itemId: 'unbound', delta: 'single-stream fallback' })
      send('account/rateLimits/updated', { rateLimits: { primary: null, secondary: null } })
      send('thread/tokenUsage/updated', { threadId: 'thread-1', tokenUsage: { total: { inputTokens: 2 } } })
      send('item/completed', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          id: 'cmd',
          type: 'commandExecution',
          command: 'test',
          exitCode: 0,
        },
      })
      send('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } })
      expect(await drainStream(stream)).toEqual([
        { type: 'reasoning', delta: 'known item' },
        { type: 'reasoning', delta: 'single-stream fallback' },
        { type: 'rate_limits', rateLimits: { primary: null, secondary: null } },
        { type: 'usage', usage: { total: { inputTokens: 2 } } },
        expect.objectContaining({ type: 'tool', toolKind: 'command', id: 'cmd' }),
      ])
      expect(observed).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            itemId: 'reasoning',
            turnId: 'turn-1',
            threadId: 'thread-1',
            delta: 'known item',
          },
        }),
      )
      expect(observed).toHaveBeenCalledWith(
        expect.objectContaining({
          inferredTurn: true,
          params: {
            itemId: 'unbound',
            turnId: 'turn-1',
            threadId: 'thread-1',
            delta: 'single-stream fallback',
          },
        }),
      )
      expect(
        logger.mock.calls
          .filter(([, message]) =>
            [
              'inferring turn for notification without turnId',
              'agent reasoning delta',
              'account rate limits updated',
              'codex app-server notification',
            ].includes(message),
          )
          .map(([level]) => level),
      ).toEqual(Array(6).fill('debug'))
    } finally {
      client.stop()
    }
  })

  it('opts into experimental app-server APIs during initialize', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child, (request) => {
      expect(request.params).toMatchObject({
        clientInfo: {
          name: 'lab',
          title: 'lab app-server client',
          version: '0.0.0',
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      })
    })
    await client.ensureReady()
    client.stop()
  })

  it('loads all persisted items for the requested continuation turn', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()
    const firstRequest = nextRequest(child)
    const result = client.getTurnItems('thread-1', 'continuation-2')
    const first = await firstRequest
    expect(first).toMatchObject({
      method: 'thread/items/list',
      params: {
        threadId: 'thread-1',
        turnId: 'continuation-2',
        cursor: null,
        limit: 100,
        sortDirection: 'asc',
      },
    })
    const secondRequest = nextRequest(child)
    writeLine(child, {
      id: first.id,
      result: {
        data: [{ turnId: 'continuation-2', item: { type: 'agentMessage', id: 'message-1', text: 'first' } }],
        nextCursor: 'page-2',
        backwardsCursor: null,
      },
    })
    const second = await secondRequest
    expect(second).toMatchObject({
      method: 'thread/items/list',
      params: { turnId: 'continuation-2', cursor: 'page-2' },
    })
    writeLine(child, {
      id: second.id,
      result: {
        data: [{ turnId: 'continuation-2', item: { type: 'agentMessage', id: 'message-2', text: 'last' } }],
        nextCursor: null,
        backwardsCursor: null,
      },
    })
    expect(await result).toEqual([
      { type: 'agentMessage', id: 'message-1', text: 'first' },
      { type: 'agentMessage', id: 'message-2', text: 'last' },
    ])
    client.stop()
  })

  it('advertises and handles attestation generation only when a handler is configured', async () => {
    const onAttestationGenerate = vi.fn(async () => ({ token: 'opaque-attestation-token' }))
    const { child, client } = setupClient({ onAttestationGenerate })
    await respondToInitialize(child, (request) => {
      expect(request.params).toMatchObject({
        capabilities: { requestAttestation: true },
      })
    })
    await client.ensureReady()

    writeLine(child, { id: 40, method: 'attestation/generate', params: {} })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 40,
      result: { token: 'opaque-attestation-token' },
    })
    expect(onAttestationGenerate).toHaveBeenCalledWith({})

    client.stop()
  })

  it('returns protocol-valid defaults for unattended tool requests', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    writeLine(child, {
      id: 42,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'input-1',
        questions: [],
        autoResolutionMs: null,
      },
    })
    await expect(nextMessage(child)).resolves.toEqual({ id: 42, result: { answers: {} } })

    writeLine(child, {
      id: 43,
      method: 'item/tool/call',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        callId: 'call-1',
        namespace: null,
        tool: 'browser.click',
        arguments: { ref: 'button-1' },
      },
    })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 43,
      result: {
        contentItems: [
          {
            type: 'inputText',
            text: 'Dynamic tool handler is not configured for browser.click',
          },
        ],
        success: false,
      },
    })

    client.stop()
  })

  it('delegates user-input and dynamic tool requests to configured handlers', async () => {
    const onRequestUserInput = vi.fn(async () => ({
      answers: { choice: { answers: ['continue'] } },
    }))
    const onDynamicToolCall = vi.fn(async () => ({
      contentItems: [{ type: 'inputText' as const, text: 'clicked' }],
      success: true,
    }))
    const { child, client } = setupClient({ onRequestUserInput, onDynamicToolCall })
    await respondToInitialize(child)
    await client.ensureReady()

    const inputParams = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'input-1',
      questions: [
        {
          id: 'choice',
          header: 'Action',
          question: 'Continue?',
          isOther: false,
          isSecret: false,
          options: null,
        },
      ],
      autoResolutionMs: null,
    }
    writeLine(child, { id: 44, method: 'item/tool/requestUserInput', params: inputParams })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 44,
      result: { answers: { choice: { answers: ['continue'] } } },
    })
    expect(onRequestUserInput).toHaveBeenCalledWith(inputParams)

    const params = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call-1',
      namespace: 'browser',
      tool: 'click',
      arguments: { ref: 'button-1' },
    }
    writeLine(child, { id: 45, method: 'item/tool/call', params })

    await expect(nextMessage(child)).resolves.toEqual({
      id: 45,
      result: {
        contentItems: [{ type: 'inputText', text: 'clicked' }],
        success: true,
      },
    })
    expect(onDynamicToolCall).toHaveBeenCalledWith(params)

    client.stop()
  })

  it('declines permission escalation and rejects auth refresh without a real handler', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    writeLine(child, {
      id: 46,
      method: 'item/permissions/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        environmentId: null,
        startedAtMs: 1_784_277_045_000,
        cwd: '/workspace/lab',
        reason: 'needs network access',
        permissions: { network: { enabled: true }, fileSystem: null },
      },
    })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 46,
      result: {
        permissions: {},
        scope: 'turn',
        strictAutoReview: true,
      },
    })

    writeLine(child, {
      id: 47,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'account-old' },
    })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 47,
      error: {
        code: -32_000,
        message: 'ChatGPT auth token refresh handler is not configured',
      },
    })

    client.stop()
  })

  it('delegates ChatGPT token refresh to a configured refresh handler', async () => {
    const onChatgptAuthTokensRefresh = vi.fn(async () => ({
      accessToken: 'fresh-access-token',
      chatgptAccountId: 'account-1',
      chatgptPlanType: 'pro' as const,
    }))
    const { child, client } = setupClient({ onChatgptAuthTokensRefresh })
    await respondToInitialize(child)
    await client.ensureReady()

    const params = { reason: 'unauthorized' as const, previousAccountId: 'account-old' }
    writeLine(child, { id: 48, method: 'account/chatgptAuthTokens/refresh', params })
    await expect(nextMessage(child)).resolves.toEqual({
      id: 48,
      result: {
        accessToken: 'fresh-access-token',
        chatgptAccountId: 'account-1',
        chatgptPlanType: 'pro',
      },
    })
    expect(onChatgptAuthTokensRefresh).toHaveBeenCalledWith(params)

    client.stop()
  })

  it('returns a JSON-RPC error for unsupported server request methods', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    writeLine(child, { id: 49, method: 'future/request', params: {} })

    await expect(nextMessage(child)).resolves.toEqual({
      id: 49,
      error: {
        code: -32_000,
        message: 'Unsupported codex app-server request method: future/request',
      },
    })

    client.stop()
  })

  it('advertises configured dynamic tools when creating a thread', async () => {
    const dynamicTools = [
      {
        type: 'function' as const,
        name: 'linear_graphql',
        description: 'Query Linear GraphQL',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
    ]
    const { child, client } = setupClient({
      dynamicTools,
      onDynamicToolCall: async () => ({ contentItems: [], success: true }),
    })
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1', (request) => {
      expect(request.params).toMatchObject({ dynamicTools })
    })
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
    client.stop()
  })

  it('rejects JSON-RPC error objects with their message instead of Object stringification', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello', {
      goal: {
        objective: 'ship AgentRun goals',
      },
    })
    await respondToThreadStart(child, 'thread-1')
    const request = await nextRequest(child)
    expect(request.method).toBe('thread/goal/set')
    writeLine(child, {
      id: request.id,
      error: {
        code: -32600,
        message: 'thread/goal/set requires experimentalApi capability',
      },
    })

    await expect(runPromise).rejects.toThrow('thread/goal/set requires experimentalApi capability (code -32600)')
    client.stop()
  })

  it('resumes existing threads with current runtime config before starting a turn', async () => {
    const { child, client } = setupClient({
      cwd: '/workspace/lab',
      approval: 'never',
      sandbox: 'danger-full-access',
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'high',
      threadConfig: { mcp_servers: {}, web_search: 'live' },
      persistExtendedHistory: true,
    })
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello', {
      threadId: 'thread-existing',
      baseInstructions: 'system prompt',
      developerInstructions: 'developer prompt',
    })
    await respondToThreadResume(child, 'thread-existing', (request) => {
      expect(request.params).toMatchObject({
        threadId: 'thread-existing',
        model: 'gpt-6.3-astra',
        cwd: '/workspace/lab',
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        config: { mcp_servers: {}, web_search: 'live' },
        baseInstructions: 'system prompt',
        developerInstructions: 'developer prompt',
        excludeTurns: true,
      })
      expect(request.params).not.toHaveProperty('persistExtendedHistory')
      expect(request.params).not.toHaveProperty('historyMode')
    })
    await respondToTurnStart(child, 'turn-1')
    const { threadId } = await runPromise

    expect(threadId).toBe('thread-existing')
    client.stop()
  })

  it('maps extended history compatibility to paginated history for new threads', async () => {
    const { child, client } = setupClient({ persistExtendedHistory: true })
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1', (request) => {
      expect(request.params).toMatchObject({ historyMode: 'paginated' })
      expect(request.params).not.toHaveProperty('persistExtendedHistory')
    })
    await respondToTurnStart(child, 'turn-1')
    await runPromise
    client.stop()
  })

  it('fails the active stream when error notifications use the canonical turn id from turn/started', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'response-turn-id')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/started',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'canonical-turn-id',
          status: 'inProgress',
          items: [],
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    })
    writeLine(child, {
      method: 'error',
      params: {
        error: {
          message: 'Quota exceeded. Check your plan and billing details.',
          codexErrorInfo: 'usageLimitExceeded',
          additionalDetails: null,
        },
        willRetry: false,
        threadId: 'thread-1',
        turnId: 'canonical-turn-id',
      },
    })

    await expect(stream.next()).resolves.toMatchObject({
      value: {
        type: 'error',
        error: {
          error: {
            message: 'Quota exceeded. Check your plan and billing details.',
          },
        },
      },
      done: false,
    })
    await expect(stream.next()).rejects.toThrow('Quota exceeded. Check your plan and billing details.')
    client.stop()
  })

  it('keeps the active stream open when app-server error notifications are retryable', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'response-turn-id')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/started',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'canonical-turn-id',
          status: 'inProgress',
          items: [],
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    })
    writeLine(child, {
      method: 'error',
      params: {
        error: {
          message: 'Reconnecting... 2/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          additionalDetails: 'Stream disconnected before completion.',
        },
        willRetry: true,
        threadId: 'thread-1',
        turnId: 'canonical-turn-id',
      },
    })

    await expect(stream.next()).resolves.toMatchObject({
      value: {
        type: 'error',
        error: {
          error: {
            message: 'Reconnecting... 2/5',
          },
          willRetry: true,
        },
      },
      done: false,
    })

    writeLine(child, {
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'canonical-turn-id', status: 'completed', items: [], error: null },
      },
    })

    await expect(withTimeout(stream.next(), 'retryable error stream completion')).resolves.toMatchObject({
      done: true,
      value: { id: 'canonical-turn-id', status: 'completed' },
    })
    client.stop()
  })

  it('omits the CLI approval flag for structured rejection policies', async () => {
    const { child, client } = setupClient({
      approval: {
        granular: {
          sandbox_approval: true,
          rules: false,
          skill_approval: false,
          request_permissions: false,
          mcp_elicitations: false,
        },
      },
    })

    const [binaryPath, args] = spawnMock.mock.calls[0] ?? []
    expect(binaryPath).toBe('codex')
    expect(args).toEqual(['--sandbox', 'danger-full-access', '--model', 'gpt-6.3-astra', 'app-server'])

    await respondToInitialize(child)
    await client.ensureReady()
    client.stop()
  })

  it('applies CLI config overrides before launching the app server', async () => {
    const { child, client } = setupClient({
      cliConfigOverrides: ['mcp_servers={}', 'notify=[]'],
    })

    const [binaryPath, args] = spawnMock.mock.calls[0] ?? []
    expect(binaryPath).toBe('codex')
    expect(args).toEqual([
      '--sandbox',
      'danger-full-access',
      '-c',
      'mcp_servers={}',
      '-c',
      'notify=[]',
      '--ask-for-approval',
      'never',
      '--model',
      'gpt-6.3-astra',
      'app-server',
    ])

    await respondToInitialize(child)
    await client.ensureReady()
    client.stop()
  })

  it('declines MCP elicitation requests with a protocol-valid response', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const responsePromise = nextMessage(child)
    writeLine(child, {
      id: 42,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: null,
        serverName: 'memories',
        mode: 'url',
        message: 'Open the auth page',
        url: 'https://example.com/auth',
        elicitationId: 'elic-1',
      },
    })

    await expect(responsePromise).resolves.toEqual({
      id: 42,
      result: { action: 'decline', content: null },
    })

    client.stop()
  })

  it('emits usage deltas from thread/tokenUsage/updated', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    const tokenUsage = {
      total: { totalTokens: 12, inputTokens: 6, cachedInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 2 },
      last: { totalTokens: 12, inputTokens: 6, cachedInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 2 },
      modelContextWindow: 2048,
    }

    writeLine(child, {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        tokenUsage,
      },
    })

    const delta = await stream.next()
    expect(delta.value).toEqual({ type: 'usage', usage: tokenUsage })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('does not drop same-chunk turn notifications before runTurnStream returns', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')

    const request = await nextRequest(child)
    expect(request.method).toBe('turn/start')
    writeLines(child, [
      {
        id: request.id,
        result: { turn: { id: 'turn-1', status: 'inProgress', items: [], error: null } },
      },
      {
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'item-1',
          delta: 'done',
        },
      },
      {
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
      },
    ])

    const { stream, turnId } = await runPromise
    expect(turnId).toBe('turn-1')
    await expect(withTimeout(stream.next(), 'same-chunk message delta')).resolves.toEqual({
      done: false,
      value: { type: 'message', delta: 'done' },
    })
    await expect(withTimeout(stream.next(), 'same-chunk turn completion')).resolves.toMatchObject({
      done: true,
      value: { id: 'turn-1', status: 'completed' },
    })
    client.stop()
  })

  it('routes active deltas and releases all turn entries across 1,024 seeded notification sequences', async () => {
    for (let seed = 1; seed <= 1_024; seed++) {
      let state = seed
      const roll = (n: number) => {
        state ^= state << 13
        state ^= state >>> 17
        state ^= state << 5
        return (state >>> 0) % n
      }
      const { child, client } = setupClient()
      const threadId = 'chaos-thread'
      const notify = (method: string, params: object) => ({ method, params })
      const turn = (id: string, status: 'inProgress' | 'completed') => ({ id, status, items: [], error: null })
      const ended = (id: string) => notify('turn/completed', { threadId, turn: turn(id, 'completed') })
      const started = (id: string) => notify('turn/started', { threadId, turn: turn(id, 'inProgress') })
      const delta = (text: string, identity: object) => notify('item/agentMessage/delta', { delta: text, ...identity })
      try {
        await respondToInitialize(child)
        const first = client.runTurnStream('first')
        await respondToThreadStart(child, threadId)
        await respondToTurnStart(child, 'old')
        const { stream: old } = await first
        writeLines(child, [
          started('old'),
          delta('first', { threadId, turnId: 'old', itemId: 'old-item' }),
          ended('old'),
        ])
        await drainStream(old)

        const next = client.runTurnStream('second', { threadId })
        await respondToThreadResume(child, threadId)
        const request = await nextRequest(child)
        expect(request.method).toBe('turn/start')
        const expected: { type: string; delta: string }[] = []
        const events: unknown[] = []
        for (let index = 0; index < 12; index++) {
          const text = `active-${seed}-${index}`
          const identity = [
            { threadId, turnId: 'new', itemId: 'active-item' },
            { threadId, itemId: 'active-item' },
            { itemId: 'active-item' },
            {},
          ][roll(4)]!
          const message = delta(text, identity)
          if (roll(2)) events.push(started('old'))
          if (roll(2)) events.push(ended('old'))
          if (roll(3) === 0)
            events.push(
              notify('error', {
                threadId,
                turnId: 'old',
                willRetry: false,
                error: { message: 'late failure' },
              }),
            )
          events.push(delta('late explicit', { threadId, turnId: 'old', itemId: 'late-item' }))
          if (roll(2)) events.push(delta('late sparse', { itemId: roll(2) ? 'old-item' : 'late-item' }))
          if (roll(2)) events.push(started('new'))
          events.push(message)
          if (roll(2)) events.push(message)
          expected.push({ type: 'message', delta: text })
        }
        if (roll(4) === 0) {
          writeLines(child, events)
          client.stop()
          await expect(next, `seed ${seed} pending close`).rejects.toThrow()
        } else {
          const split = roll(events.length)
          const stopMidTurn = roll(2) === 0
          const responseId = roll(4) === 0 ? 'provisional' : 'new'
          writeLines(child, [
            ...events.slice(0, split),
            ...(responseId === 'provisional' ? [started('new')] : []),
            { id: request.id, result: { turn: turn(responseId, 'inProgress') } },
            ...events.slice(split),
            ...(stopMidTurn ? [] : [ended('new'), ended('new')]),
          ])
          if (stopMidTurn) {
            if (roll(2)) vi.spyOn(child, 'kill').mockReturnValue(true)
            client.stop()
          }
          const { stream, turnId } = await next
          expect(turnId, `seed ${seed}`).toBe('new')
          const observed: unknown[] = []
          const consume = async () => {
            for await (const value of stream) observed.push(value)
          }
          if (stopMidTurn)
            await expect(withTimeout(consume(), `seed ${seed} close`)).rejects.toThrow(/codex app-server/)
          else await withTimeout(consume(), `seed ${seed} completion`)
          expect(observed, `seed ${seed}`).toEqual(expected)
          client.stop()
        }
        writeLines(child, [ended('new'), delta('after close', { threadId, turnId: 'new', itemId: 'zombie' })])
        expect(client['turnStreams'].size, `seed ${seed}`).toBe(0)
        expect(client['pendingTurnStreams'].size, `seed ${seed}`).toBe(0)
        expect(client['itemTurnMap'].size, `seed ${seed}`).toBe(0)
        expect(client['retiredTurns'].size + client['retiredItems'].size, `seed ${seed}`).toBe(0)
      } finally {
        client.stop()
      }
    }
  }, 15_000)

  it('releases a turn when a consumer closes the iterator before reading it', async () => {
    const { child, client } = setupClient()
    try {
      await respondToInitialize(child)
      const first = client.runTurnStream('first')
      await respondToThreadStart(child, 'thread-reused')
      await respondToTurnStart(child, 'turn-1')
      const { stream } = await first
      writeLine(child, {
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread-reused', turnId: 'turn-1', itemId: 'first', delta: 'unconsumed' },
      })
      await stream.return(null)
      expect(client['turnStreams'].size).toBe(0)
      expect(client['itemTurnMap'].size).toBe(0)
    } finally {
      client.stop()
    }
  })

  it('omits summary override from turn/start payload by default', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1', (request) => {
      const params = request.params as Record<string, unknown>
      expect(params).not.toHaveProperty('summary')
    })
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('updates settings on the active thread and forwards the notification without touching the stream', async () => {
    const onNotification = vi.fn()
    const logger = vi.fn()
    const { child, client } = setupClient({ onNotification, logger })
    await respondToInitialize(child)
    await client.ensureReady()
    const run = client.runTurnStream('task')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await run

    const update = client.updateThreadSettings('thread-1', { effort: 'persistent' })
    const request = await nextRequest(child)
    expect(request.method).toBe('thread/settings/update')
    expect(request.params).toEqual({ threadId: 'thread-1', effort: 'persistent' })
    const notification = {
      method: 'thread/settings/updated',
      params: { threadId: 'thread-1', threadSettings: { effort: 'persistent' } },
    }
    writeLines(child, [notification, { id: request.id, result: {} }])
    await expect(update).resolves.toBe('applied')
    expect(onNotification).toHaveBeenCalledWith(notification)
    expect(logger.mock.calls.some(([level]) => level === 'warn' || level === 'error')).toBe(false)
    expect(JSON.stringify(logger.mock.calls)).not.toContain('threadSettings')

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    expect(await stream.next()).toMatchObject({ done: true, value: { status: 'completed' } })
  })

  it('only treats missing thread/settings/update methods as unsupported', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()
    const update = async (code: number, message: string) => {
      const result = client.updateThreadSettings('thread-1', { effort: 'max' })
      const request = await nextRequest(child)
      writeLine(child, { id: request.id, error: { code, message } })
      return result
    }
    await expect(update(-32601, 'Method not found')).resolves.toBe('unsupported')
    await expect(update(-32600, 'Invalid request: unknown variant `thread/settings/update`')).resolves.toBe(
      'unsupported',
    )
    await expect(update(-32600, 'Invalid effort')).rejects.toThrow('Invalid effort')
  })

  it('targets an expected turn for steering and keeps the stream open through an interrupt', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()
    const run = client.runTurnStream('task')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await run

    const unsupported = client.steerTurn('thread-1', 'turn-1', 'correct it')
    const request = await nextRequest(child)
    expect(request).toMatchObject({
      method: 'turn/steer',
      params: {
        threadId: 'thread-1',
        expectedTurnId: 'turn-1',
        input: [{ type: 'text', text: 'correct it', text_elements: [] }],
      },
    })
    writeLine(child, { id: request.id, error: { code: -32601, message: 'Method not found' } })
    expect(await unsupported).toBe('unsupported')

    const legacy = client.steerTurn('thread-1', 'turn-1', 'correct it')
    const legacyRequest = await nextRequest(child)
    writeLine(child, {
      id: legacyRequest.id,
      error: { code: -32600, message: 'Invalid request: unknown variant `turn/steer`' },
    })
    expect(await legacy).toBe('unsupported')

    const inactive = client.steerTurn('thread-1', 'turn-1', 'queue this')
    const inactiveRequest = await nextRequest(child)
    writeLine(child, { id: inactiveRequest.id, error: { code: -32600, message: 'no active turn to steer' } })
    expect(await inactive).toBe('inactive')

    const steer = client.steerTurn('thread-1', 'turn-1', 'try this')
    const steerRequest = await nextRequest(child)
    writeLine(child, { id: steerRequest.id, result: { turnId: 'turn-1' } })
    expect(await steer).toBe('applied')

    const stop = client.interruptTurn('turn-1', 'thread-1', { keepStream: true })
    const interrupt = await nextRequest(child)
    expect(interrupt).toMatchObject({ method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } })
    writeLine(child, { id: interrupt.id, result: {} })
    await stop
    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted', items: [], error: null } },
    })
    expect(await stream.next()).toMatchObject({ done: true, value: { status: 'interrupted' } })
  })

  it('sets a thread goal before starting a turn when a goal is provided', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello', {
      goal: {
        objective: ' ship AgentRun goals ',
        tokenBudget: 5000,
      },
    })
    await respondToThreadStart(child, 'thread-1')
    await respondToGoalSet(child, (request) => {
      expect(request.params).toEqual({
        threadId: 'thread-1',
        objective: 'ship AgentRun goals',
        status: 'active',
        tokenBudget: 5000,
      })
    })
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('emits command tool deltas from item lifecycle', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-1',
          command: 'echo hi',
          cwd: '/tmp',
          processId: null,
          status: 'inProgress',
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    })

    const started = await stream.next()
    expect(started.value).toEqual({
      type: 'tool',
      toolKind: 'command',
      id: 'cmd-1',
      status: 'started',
      title: 'echo hi',
      detail: undefined,
      data: { status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null },
    })

    writeLine(child, {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        delta: 'aGkNCg==',
      },
    })

    const output = await stream.next()
    expect(output.value).toEqual({
      type: 'tool',
      toolKind: 'command',
      id: 'cmd-1',
      status: 'delta',
      title: 'command output',
      detail: 'hi\r\n',
    })

    writeLine(child, {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-1',
          command: 'echo hi',
          cwd: '/tmp',
          processId: null,
          status: 'completed',
          commandActions: [],
          aggregatedOutput: 'aGkNCg==',
          exitCode: 0,
          durationMs: 10,
        },
      },
    })

    const completed = await stream.next()
    expect(completed.value).toEqual({
      type: 'tool',
      toolKind: 'command',
      id: 'cmd-1',
      status: 'completed',
      title: 'echo hi',
      detail: undefined,
      data: { status: 'completed', aggregatedOutput: 'hi\r\n', exitCode: 0, durationMs: 10 },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('drops terminal noise from command output deltas', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    const noise = 'G1s/MjVsDRtbSw3io74=DRtbSw3io70=DRtbSw3io7s=G1s/MjVoDRtbSw=='
    writeLine(child, {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        delta: `${noise}14\n`,
      },
    })

    const output = await stream.next()
    expect(output.value).toEqual({
      type: 'tool',
      toolKind: 'command',
      id: 'cmd-1',
      status: 'delta',
      title: 'command output',
      detail: '14\n',
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('strips embedded reasoning details from command output deltas', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        delta: 'Installing\n<details type="reasoning" done="true"><summary>Thought</summary>\nWaiting</details>\nDone',
      },
    })

    const output = await stream.next()
    expect(output.value).toEqual({
      type: 'tool',
      toolKind: 'command',
      id: 'cmd-1',
      status: 'delta',
      title: 'command output',
      detail: 'Installing\n\nDone',
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('emits mcp tool deltas from item lifecycle', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'mcpToolCall',
          id: 'mcp-1',
          server: 'memories',
          tool: 'retrieve',
          status: 'inProgress',
          arguments: { query: 'hello' },
          result: null,
          error: null,
          durationMs: null,
        },
      },
    })

    const started = await stream.next()
    expect(started.value).toEqual({
      type: 'tool',
      toolKind: 'mcp',
      id: 'mcp-1',
      status: 'started',
      title: 'memories:retrieve',
      data: { status: 'inProgress', arguments: { query: 'hello' }, result: null, error: null },
    })

    writeLine(child, {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'mcpToolCall',
          id: 'mcp-1',
          server: 'memories',
          tool: 'retrieve',
          status: 'completed',
          arguments: { query: 'hello' },
          result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } },
          error: null,
          durationMs: 15,
        },
      },
    })

    const completed = await stream.next()
    expect(completed.value).toEqual({
      type: 'tool',
      toolKind: 'mcp',
      id: 'mcp-1',
      status: 'completed',
      title: 'memories:retrieve',
      data: {
        status: 'completed',
        arguments: { query: 'hello' },
        result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } },
        error: null,
      },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('emits dynamic tool and image generation lifecycle events', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'dynamicToolCall',
          id: 'dyn-1',
          tool: 'browser.click',
          arguments: { ref: 'button-1' },
          status: 'inProgress',
          contentItems: null,
          success: null,
          durationMs: null,
        },
      },
    })

    const started = await stream.next()
    expect(started.value).toEqual({
      type: 'tool',
      toolKind: 'dynamicTool',
      id: 'dyn-1',
      status: 'started',
      title: 'browser.click',
      data: {
        status: 'inProgress',
        arguments: { ref: 'button-1' },
        contentItems: null,
        success: null,
        durationMs: null,
      },
    })

    writeLine(child, {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'imageGeneration',
          id: 'img-1',
          status: 'completed',
          revisedPrompt: 'astronaut cat',
          result: 'https://example.com/cat.png',
        },
      },
    })

    const completed = await stream.next()
    expect(completed.value).toEqual({
      type: 'tool',
      toolKind: 'imageGeneration',
      id: 'img-1',
      status: 'completed',
      title: 'image generation',
      detail: 'astronaut cat',
      data: {
        status: 'completed',
        revisedPrompt: 'astronaut cat',
        result: 'https://example.com/cat.png',
      },
    })

    writeLine(child, {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'imageGeneration',
          id: 'img-2',
          status: 'completed',
          revisedPrompt: null,
          fileId: 'file-image-2',
          savedPath: '/workspace/cat.png',
          failure: null,
          generationId: 'generation-2',
        },
      },
    })
    expect((await stream.next()).value).toEqual({
      type: 'tool',
      toolKind: 'imageGeneration',
      id: 'img-2',
      status: 'completed',
      title: 'image generation',
      detail: 'file-image-2',
      data: {
        status: 'completed',
        revisedPrompt: null,
        fileId: 'file-image-2',
        savedPath: '/workspace/cat.png',
      },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('emits plan deltas from turn/plan/updated', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'turn/plan/updated',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        explanation: 'doing stuff',
        plan: [
          { step: 'a', status: 'pending' },
          { step: 'b', status: 'inProgress' },
          { step: 'c', status: 'completed' },
        ],
      },
    })

    const delta = await stream.next()
    expect(delta.value).toEqual({
      type: 'plan',
      explanation: 'doing stuff',
      plan: [
        { step: 'a', status: 'pending' },
        { step: 'b', status: 'in_progress' },
        { step: 'c', status: 'completed' },
      ],
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })

  it('skips duplicate deltas for one item without dropping identical text from a different item', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta: 'Cool',
      },
    })

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta: 'Cool',
      },
    })

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-2', delta: 'Cool' },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })

    const deltas = await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
    expect(deltas).toEqual([
      { type: 'message', delta: 'Cool' },
      { type: 'message', delta: 'Cool' },
    ])
  })

  it('splits embedded reasoning details out of agent message deltas', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta:
          'Working\n<details type="reasoning" done="true"><summary>Thought</summary>\nInvestigating</details>\nDone',
      },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })

    const deltas = await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
    expect(deltas).toEqual([
      { type: 'message', delta: 'Working\n' },
      { type: 'reasoning', delta: '\nInvestigating' },
      { type: 'message', delta: '\nDone' },
    ])
  })

  it('splits reasoning details that span multiple agent message deltas', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta: 'Working\n<details type="reasoning" done="true"><summary>Thought</summary>\nInvest',
      },
    })

    writeLine(child, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        delta: 'igating</details>\nDone',
      },
    })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })

    const deltas = await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
    expect(deltas).toEqual([
      { type: 'message', delta: 'Working\n' },
      { type: 'reasoning', delta: '\nInvest' },
      { type: 'reasoning', delta: 'igating' },
      { type: 'message', delta: '\nDone' },
    ])
  })

  it('emits reasoning deltas from item/reasoning/textDelta', async () => {
    const { child, client } = setupClient()
    await respondToInitialize(child)
    await client.ensureReady()

    const runPromise = client.runTurnStream('hello')
    await respondToThreadStart(child, 'thread-1')
    await respondToTurnStart(child, 'turn-1')
    const { stream } = await runPromise

    writeLine(child, {
      method: 'item/reasoning/textDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'reasoning-1',
        delta: 'thinking',
        contentIndex: 0,
      },
    })

    const delta = await stream.next()
    expect(delta.value).toEqual({ type: 'reasoning', delta: 'thinking' })

    writeLine(child, {
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [], error: null } },
    })
    await drainStream(stream as unknown as AsyncGenerator<unknown, unknown, void>)
  })
})
