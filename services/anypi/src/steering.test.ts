import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { describe, expect, test, vi } from 'vitest'

import { runCommand } from './command'
import { resolveConfig, writeModelsFile } from './config'
import { runValidationCommands } from './git'
import { loadSwarmTools } from './pi-session'
import {
  AnypiSteeringRequestError,
  buildSteeringFollowUpPrompt,
  createAnypiSteering,
  createAnypiSteeringTransport,
  createAnypiTelemetry,
  createAnypiWorkspaceDiffReader,
  encodeAnypiRunnerStatus,
  formatSteeringPrompt,
  RUNNER_STATUS_EVENT,
  RUNNER_TERMINATION_BYTES,
  runnerStatusDigest,
  type AnypiSteerableSession,
  type SteeringAck,
  type SteeringDirective,
  type SteeringTransport,
} from './steering'

const eventually = async (condition: () => boolean, label: string, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}

test('registers the mounted Swarm MCP tools and uses the assigned model and workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anypi-swarm-'))
  try {
    const bridge = join(dir, 'bridge.mjs')
    await writeFile(
      bridge,
      `export const tools = [{ name: 'swarm_wait', description: 'Park', inputSchema: {type:'object'} }];
       export const callSwarm = async (name, args, signal) => {
         signal.throwIfAborted();
         return { content: [{type: 'text', text: name}], details: args };
       };`,
    )
    const config = resolveConfig({
      AGENTS_SWARM_MCP_BRIDGE: bridge,
      AGENTS_SWARM_MODEL: 'assigned-model',
      AGENTS_SWARM_WORKSPACE: join(dir, 'checkout'),
      AGENTS_SWARM_SESSION_PATH: join(dir, 'sessions'),
      ANYPI_MODEL: 'provider-default',
    })
    expect(config).toMatchObject({
      model: 'assigned-model',
      worktree: join(dir, 'checkout'),
      sessionDir: join(dir, 'sessions'),
      allowNoVcs: true,
    })
    const [tool] = await loadSwarmTools(bridge)
    expect(tool?.name).toBe('swarm_wait')
    await expect(
      tool!.execute('call', { since: '14' }, AbortSignal.timeout(1000), undefined, {} as never),
    ).resolves.toMatchObject({ content: [{ text: 'swarm_wait' }], details: { since: '14' } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const createInMemoryQueue = () => {
  const directives: SteeringDirective[] = []
  const ackCalls: Array<{ id: string; ack: SteeringAck }> = []
  const transport: SteeringTransport = {
    list: async (after) => structuredClone(directives.filter((directive) => directive.seq > after)),
    ack: vi.fn(async (id, ack) => {
      ackCalls.push({ id, ack })
      const directive = directives.find((entry) => entry.id === id)
      if (!directive) throw new AnypiSteeringRequestError(404)
      directive.status = ack.status
      directive.note = ack.note
      directive.acknowledgedAt = new Date().toISOString()
      return { ...directive }
    }),
  }
  const enqueue = (input: Pick<SteeringDirective, 'mode' | 'message'>) => {
    const entry: SteeringDirective = {
      id: crypto.randomUUID(),
      seq: directives.length + 1,
      mode: input.mode,
      ...(input.message !== undefined ? { message: input.message } : {}),
      sender: 'supervisor',
      createdAt: new Date().toISOString(),
      status: 'queued',
    }
    directives.push(entry)
    return entry
  }
  return { directives, ackCalls, transport, enqueue }
}

describe('Anypi live steering', () => {
  test('is strictly opt-in when steering environment variables are absent', () => {
    expect(createAnypiSteeringTransport({})).toBeUndefined()
    expect(
      createAnypiSteeringTransport({
        AGENTS_STEERING_RUNNER_URL: 'http://steering.local:8091',
        AGENT_RUN_NAME: 'anypi-run',
        AGENT_RUN_NAMESPACE: 'agents',
      }),
    ).toBeUndefined()
  })

  test('applies mid-turn steer directly via Pi session.steer() and emits redacted telemetry', async () => {
    const queue = createInMemoryQueue()
    const lines: string[] = []
    const telemetry = createAnypiTelemetry({
      model: 'qwen38-flash-next-flamingo',
      effort: 'medium',
      podName: 'anypi-pod-1',
      write: (line) => lines.push(line),
    })
    const steering = createAnypiSteering({
      transport: queue.transport,
      telemetry,
      pollIntervalMs: 10,
    })

    const steeredPrompts: string[] = []
    const session: AnypiSteerableSession = {
      isStreaming: true,
      steer: vi.fn(async (text: string) => {
        steeredPrompts.push(text)
      }),
      abort: vi.fn(async () => undefined),
    }

    const binding = steering.bindSession(session)
    steering.start()
    try {
      const directive = queue.enqueue({ mode: 'steer', message: 'Use existing fixture and keep changes minimal.' })
      await eventually(() => directive.status === 'applied', 'mid-turn steer applied')
      expect(session.steer).toHaveBeenCalledWith(
        '[SUPERVISOR STEERING #1]: Use existing fixture and keep changes minimal.',
      )
      expect(steeredPrompts).toEqual(['[SUPERVISOR STEERING #1]: Use existing fixture and keep changes minimal.'])
      expect(binding.wasInterrupted()).toBe(false)
      expect(queue.ackCalls.map((call) => call.ack.status)).toEqual(['delivered', 'applied'])

      const combinedLogs = lines.join('')
      expect(combinedLogs).toContain(
        `"type":"steering_directive","id":"${directive.id}","seq":1,"mode":"steer","status":"delivered"`,
      )
      expect(combinedLogs).toContain(
        `"type":"steering_directive","id":"${directive.id}","seq":1,"mode":"steer","status":"applied"`,
      )
      expect(combinedLogs).not.toContain('Use existing fixture')
    } finally {
      binding.unbind()
      await steering.close()
    }
  })

  test('queues steer directives at idle boundary and runs follow-up prompt', async () => {
    const queue = createInMemoryQueue()
    const steering = createAnypiSteering({
      transport: queue.transport,
      pollIntervalMs: 10,
    })

    try {
      const directive = queue.enqueue({ mode: 'steer', message: 'Add regression test for edge case.' })
      const received = await steering.boundary()
      expect(received).toHaveLength(1)
      expect(received[0]?.id).toBe(directive.id)
      expect(directive.status).toBe('delivered')

      const followUp = buildSteeringFollowUpPrompt(received, '/workspace/lab')
      expect(followUp).toContain('[SUPERVISOR STEERING #1]: Add regression test for edge case.')
      expect(followUp).toContain('/workspace/lab')

      steering.settle(received, 'applied')
      await eventually(() => directive.status === 'applied', 'follow-up steer applied')
    } finally {
      await steering.close()
    }
  })

  test('interrupts active Pi session via session.abort() and schedules immediate follow-up turn', async () => {
    const queue = createInMemoryQueue()
    const steering = createAnypiSteering({
      transport: queue.transport,
      pollIntervalMs: 10,
    })

    let streaming = true
    const session: AnypiSteerableSession = {
      get isStreaming() {
        return streaming
      },
      steer: vi.fn(async () => undefined),
      abort: vi.fn(async () => {
        streaming = false
      }),
    }

    const binding = steering.bindSession(session)
    steering.start()
    try {
      const directive = queue.enqueue({ mode: 'interrupt', message: 'Stop refactoring and fix the build first.' })
      await eventually(() => binding.wasInterrupted(), 'interrupt abort called')
      expect(session.abort).toHaveBeenCalledTimes(1)
      expect(session.steer).not.toHaveBeenCalled()
      expect(directive.status).toBe('delivered')

      binding.unbind()
      const followUp = await steering.boundary()
      expect(followUp).toHaveLength(1)
      expect(formatSteeringPrompt(followUp)).toBe('[SUPERVISOR STEERING #1]: Stop refactoring and fix the build first.')

      steering.settle(followUp, 'applied')
      await eventually(() => directive.status === 'applied', 'interrupt follow-up applied')
    } finally {
      await steering.close()
    }
  })

  test('holds turn boundary on pause with paused telemetry and releases on resume', async () => {
    const queue = createInMemoryQueue()
    const lines: string[] = []
    const telemetry = createAnypiTelemetry({
      model: 'qwen38-flash-next-flamingo',
      effort: 'medium',
      write: (line) => lines.push(line),
    })
    const steering = createAnypiSteering({
      transport: queue.transport,
      telemetry,
      pollIntervalMs: 10,
    })

    steering.start()
    try {
      const pauseDirective = queue.enqueue({ mode: 'pause' })
      await eventually(() => pauseDirective.status === 'applied', 'pause applied')
      expect(pauseDirective.note).toBe('Hold at the next turn boundary')

      let released = false
      const boundaryPromise = steering.boundary().then((directives) => {
        released = true
        return directives
      })

      await eventually(() => lines.some((line) => line.includes('"paused":true')), 'paused telemetry heartbeat')
      await delay(40)
      expect(released).toBe(false)

      const resumeDirective = queue.enqueue({ mode: 'resume' })
      const drained = await boundaryPromise
      expect(drained).toEqual([])
      expect(released).toBe(true)
      expect(resumeDirective.status).toBe('applied')
      const heartbeats = lines.filter((line) => line.includes('"type":"heartbeat"'))
      expect(heartbeats.at(-1)).toContain('"paused":false')
    } finally {
      await steering.close()
    }
  })

  test('rotates kubelet token fresh per request, disables redirects, redacts tokens, and handles 404 eviction', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'anypi-steering-token-'))
    const tokenPath = join(tempDir, 'token')
    try {
      const firstToken = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0b2tlbi12MSJ9.signature-one'
      const secondToken = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0b2tlbi12MiJ9.signature-two'
      await writeFile(tokenPath, `${firstToken}\n`, 'utf8')

      const requests: Array<{
        url: string
        method: string
        auth: string | null
        runUid: string | null
        redirect: RequestRedirect | undefined
      }> = []

      const directiveId = crypto.randomUUID()
      const queued: SteeringDirective = {
        id: directiveId,
        seq: 1,
        mode: 'steer',
        message: 'Check token rotation',
        sender: 'supervisor',
        createdAt: '2026-11-28T00:00:00.000Z',
        status: 'queued',
      }

      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        requests.push({
          url,
          method: init?.method ?? 'GET',
          auth: headers.get('authorization'),
          runUid: headers.get('x-agent-run-uid'),
          redirect: init?.redirect,
        })
        if ((init?.method ?? 'GET') === 'GET') {
          return Response.json({ ok: true, directives: [queued] })
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as SteeringAck
        if (body.status === 'applied') {
          // Simulate durable eviction of terminal entry after earlier write.
          return Response.json({ ok: false, error: 'Steering directive not found' }, { status: 404 })
        }
        return Response.json({ ok: true, directive: { ...queued, status: body.status } })
      })

      const transport = createAnypiSteeringTransport(
        {
          AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
          AGENT_RUN_NAME: 'anypi-test-run',
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_UID: 'anypi-uid-1',
        },
        { fetchImpl },
      )
      expect(transport).toBeDefined()

      const controller = new AbortController()
      const listed = await transport!.list(0, controller.signal)
      expect(listed).toHaveLength(1)
      expect(requests[0]).toEqual({
        url: 'http://agents-runner-steering.agents.svc.cluster.local:8091/v1/agent-runs/anypi-test-run/steering?namespace=agents&runner=true&after=0',
        method: 'GET',
        auth: `Bearer ${firstToken}`,
        runUid: 'anypi-uid-1',
        redirect: 'error',
      })

      // Rotate the projected token file before the next request.
      await writeFile(tokenPath, `${secondToken}\n`, 'utf8')
      const acked = await transport!.ack(directiveId, { status: 'delivered' }, controller.signal)
      expect(acked.status).toBe('delivered')
      expect(requests[1]).toMatchObject({
        method: 'POST',
        auth: `Bearer ${secondToken}`,
        runUid: 'anypi-uid-1',
        redirect: 'error',
      })

      // Verify 404 eviction resilience in flushAcks and zero token leakage in errors/telemetry.
      const lines: string[] = []
      const telemetry = createAnypiTelemetry({
        model: 'qwen38-flash-next-flamingo',
        effort: 'medium',
        write: (line) => lines.push(line),
      })
      telemetry.recordError(`Bearer ${secondToken} authorization: Bearer ${firstToken}`)
      expect(lines.join('')).not.toContain(firstToken)
      expect(lines.join('')).not.toContain(secondToken)

      const steering = createAnypiSteering({ transport: transport!, telemetry, pollIntervalMs: 1_000 })
      steering.settle([queued], 'applied')
      await expect(steering.flushAcks()).resolves.toBeUndefined()
      await steering.close()
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('cleanly rejects unstarted queued directives on close()', async () => {
    const queue = createInMemoryQueue()
    const steering = createAnypiSteering({
      transport: queue.transport,
      pollIntervalMs: 10,
    })

    const directive = queue.enqueue({ mode: 'steer', message: 'Late directive before shutdown.' })
    await steering.poll()
    expect(directive.status).toBe('delivered')

    await steering.close()
    expect(directive.status).toBe('rejected')
    expect(directive.note).toBe('Runner finished before starting the follow-up')
  })

  test('emits supervision telemetry with tool activity, usage, and path-only workspace diff', async () => {
    const worktree = await mkdtemp(join(tmpdir(), 'anypi-diff-telemetry-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: worktree })
      execFileSync('git', ['config', 'user.email', 'anypi@example.invalid'], { cwd: worktree })
      execFileSync('git', ['config', 'user.name', 'Anypi Test'], { cwd: worktree })
      await writeFile(join(worktree, 'README.md'), 'initial\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: worktree })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: worktree })

      const diffReader = await createAnypiWorkspaceDiffReader(worktree)
      expect(diffReader).toBeDefined()

      await writeFile(join(worktree, 'README.md'), 'secret-file-body-do-not-emit\n', 'utf8')
      await writeFile(join(worktree, 'added.ts'), 'export const x = 1\n', 'utf8')

      const lines: string[] = []
      const telemetry = createAnypiTelemetry({
        model: 'qwen38-flash-next-flamingo',
        effort: 'medium',
        podName: 'anypi-pod-2',
        readDiff: diffReader,
        write: (line) => lines.push(line),
      })

      telemetry.start()
      telemetry.turnStarted('session-abc', 'turn-1')
      telemetry.toolStarted({ id: 'tool-1', toolName: 'bash', summary: 'command="echo hidden"' })
      telemetry.recordUsage({ input: 500, output: 120, cacheRead: 50, cacheWrite: 0, total: 670 })
      telemetry.toolCompleted({ id: 'tool-1', toolName: 'bash', isError: false })
      await telemetry.flush()
      const finalSnapshot = await telemetry.finish()

      expect(finalSnapshot).toMatchObject({
        version: 1,
        state: 'finished',
        model: 'qwen38-flash-next-flamingo',
        effort: 'medium',
        podName: 'anypi-pod-2',
        threadId: 'session-abc',
        turnId: 'turn-1',
        paused: false,
        activeTools: [],
        usage: { inputTokens: 500, outputTokens: 120, cachedInputTokens: 50, totalTokens: 670 },
        diff: {
          files: [
            { path: 'README.md', change: 'M' },
            { path: 'added.ts', change: '?' },
          ],
          truncated: false,
        },
      })
      const output = lines.join('')
      expect(output).toContain('"type":"heartbeat"')
      expect(output).toContain('"type":"tool"')
      expect(output).toContain('"type":"workspace_diff"')
      expect(output).not.toContain('secret-file-body-do-not-emit')
      expect(output).not.toContain('echo hidden')
    } finally {
      await rm(worktree, { recursive: true, force: true })
    }
  })

  test('loads Flamingo models.json and binds a real pi-coding-agent 1.7.0 AgentSession', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anypi-pi-sdk-170-'))
    try {
      const worktree = join(root, 'lab')
      await mkdir(worktree, { recursive: true })
      const config = resolveConfig({
        ANYPI_WORKSPACE: root,
        ANYPI_WORKTREE: worktree,
        ANYPI_AGENT_DIR: join(root, '.anypi'),
      })
      await mkdir(config.agentDir, { recursive: true })
      await writeFile(config.authPath, '{}\n', 'utf8')
      await writeModelsFile(config)

      const modelRuntime = await ModelRuntime.create({
        authPath: config.authPath,
        modelsPath: config.modelsPath,
        allowModelNetwork: false,
        refreshOnCreate: false,
      })
      const model = modelRuntime.getModel(config.provider, config.model)
      expect(model).toBeDefined()
      expect(model?.id).toBe('qwen38-flash-next-flamingo')

      const { session } = await createAgentSession({
        cwd: worktree,
        agentDir: config.agentDir,
        modelRuntime,
        model,
        thinkingLevel: config.thinkingLevel,
        tools: config.tools,
        sessionManager: SessionManager.inMemory(worktree),
        settingsManager: SettingsManager.inMemory({ defaultProjectTrust: 'never', quietStartup: true }),
        resourceLoader: {
          getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
          getSkills: () => ({ skills: [], diagnostics: [] }),
          getPrompts: () => ({ prompts: [], diagnostics: [] }),
          getThemes: () => ({ themes: [], diagnostics: [] }),
          getAgentsFiles: () => ({ agentsFiles: [] }),
          getSystemPrompt: () => 'Test system prompt',
          getSystemPromptSource: () => undefined,
          getAppendSystemPrompt: () => [],
          getAppendSystemPromptSources: () => [],
          extendResources: () => {},
          reload: async () => {},
        },
      })
      try {
        const queue = createInMemoryQueue()
        const steering = createAnypiSteering({ transport: queue.transport, pollIntervalMs: 1_000 })
        const binding = steering.bindSession(session)
        expect(session.isStreaming).toBe(false)
        expect(session.getActiveToolNames().length).toBeGreaterThan(0)
        binding.unbind()
        await steering.close()
      } finally {
        session.dispose()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('accumulates token usage across fresh Pi sessions in the same AgentRun', async () => {
    const telemetry = createAnypiTelemetry({
      model: 'qwen38-flash-next-flamingo',
      effort: 'medium',
      write: () => {},
    })

    telemetry.turnStarted('session-1', 'turn-1')
    telemetry.recordUsage({ input: 1000, output: 100, cacheRead: 50, cacheWrite: 10, total: 1160 })
    telemetry.turnCompleted()

    // Simulate a follow-up or repair turn spawning a fresh Pi session whose counters reset.
    telemetry.turnStarted('session-2', 'turn-2')
    telemetry.recordUsage({ input: 20, output: 5, cacheRead: 0, cacheWrite: 0, total: 25 })
    const midSnapshot = telemetry.snapshot()
    expect(midSnapshot.usage).toEqual({
      inputTokens: 1020,
      cachedInputTokens: 50,
      cacheWriteInputTokens: 10,
      outputTokens: 105,
      reasoningOutputTokens: 0,
      totalTokens: 1185,
    })

    // Within the same session, Pi reports cumulative session totals (updates replace active session only).
    telemetry.recordUsage({ input: 40, output: 15, cacheRead: 2, cacheWrite: 0, total: 57 })
    telemetry.turnCompleted()
    const finalSnapshot = await telemetry.finish()
    expect(finalSnapshot.usage).toEqual({
      inputTokens: 1040,
      cachedInputTokens: 52,
      cacheWriteInputTokens: 10,
      outputTokens: 115,
      reasoningOutputTokens: 0,
      totalTokens: 1217,
    })
  })

  test('preserves credential-prefix redaction across long single-line reasoning streams', async () => {
    const lines: string[] = []
    const telemetry = createAnypiTelemetry({
      model: 'qwen38-flash-next-flamingo',
      effort: 'medium',
      write: (line) => lines.push(line),
    })

    const secretPassword = 'super-secret-password-987654'
    const longPath = 'segment/'.repeat(80)
    telemetry.recordReasoning(`Checking https://user:${secretPassword}@host.invalid/`)
    telemetry.recordReasoning(longPath)
    telemetry.recordReasoning('\nnext line')
    await telemetry.finish()

    const combined = lines.join('')
    expect(combined).not.toContain(secretPassword)
    expect(combined).toContain('https://[REDACTED]@host.invalid/')
  })

  test('redacts named secret assignments in reasoning telemetry', async () => {
    const lines: string[] = []
    const telemetry = createAnypiTelemetry({
      model: 'qwen38-flash-next-flamingo',
      effort: 'medium',
      write: (line) => lines.push(line),
    })

    telemetry.recordReasoning('Using API_KEY=example-private-key and DATABASE_PASSWORD=example-private-password\n')
    const snapshot = await telemetry.finish()

    const combined = lines.join('') + JSON.stringify(snapshot)
    expect(combined).not.toContain('example-private-key')
    expect(combined).not.toContain('example-private-password')
    expect(combined).toContain('API_KEY=[REDACTED]')
    expect(combined).toContain('DATABASE_PASSWORD=[REDACTED]')
  })

  test('bounds oversized runner status to Kubernetes 4096-byte termination message with digest log line', () => {
    const oversizedStatus = {
      status: 'succeeded',
      telemetry: {
        version: 1,
        state: 'finished',
        recentEvents: Array.from({ length: 5 }, (_, i) => ({
          at: '2026-11-28T00:00:00.000Z',
          type: 'reasoning',
          text: `Reasoning summary event ${i}: ${'detail '.repeat(35)}`,
        })),
        diff: {
          at: '2026-11-28T00:00:00.000Z',
          files: Array.from({ length: 24 }, (_, i) => ({
            path: `services/very-long-package-directory-name/src/nested/module-${i}/implementation-file-name.ts`,
            change: 'M',
          })),
          truncated: false,
        },
      },
    }
    expect(Buffer.byteLength(JSON.stringify(oversizedStatus))).toBeGreaterThan(RUNNER_TERMINATION_BYTES)

    const encoded = encodeAnypiRunnerStatus(oversizedStatus)
    expect(Buffer.byteLength(encoded.message)).toBeLessThanOrEqual(RUNNER_TERMINATION_BYTES)
    expect(JSON.parse(encoded.message)).toEqual({ runnerStatusDigest: runnerStatusDigest(oversizedStatus) })
    expect(encoded.logLine).not.toBeNull()
    expect(JSON.parse(encoded.logLine!)).toEqual({
      event: { type: RUNNER_STATUS_EVENT, status: oversizedStatus },
    })
  })

  test('propagates AbortSignal to subprocesses and validation command loops', async () => {
    const controller = new AbortController()
    const running = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
      cwd: tmpdir(),
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('SIGTERM received')), 40)
    await expect(running).rejects.toThrow('SIGTERM received')

    const alreadyAborted = new AbortController()
    alreadyAborted.abort(new Error('aborted before validation'))
    await expect(
      runValidationCommands(['echo should-not-run'], null, tmpdir(), async () => {}, alreadyAborted.signal),
    ).rejects.toThrow('aborted before validation')
  })

  test('routes durable steering acks through agent-run-tools with lost-response recovery and fence headers', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'anypi-durable-tools-'))
    const tokenPath = join(tempDir, 'token')
    const token = 'anypi-durable-jwt-0001'
    await writeFile(tokenPath, `${token}\n`, 'utf8')

    const directiveId = '11111111-2222-4333-8444-555555555555'
    const directive: SteeringDirective = {
      id: directiveId,
      seq: 1,
      mode: 'steer',
      message: 'Keep tests passing',
      sender: 'supervisor',
      createdAt: '2026-12-14T00:00:00.000Z',
      status: 'queued',
    }

    const calls: Array<{ pathname: string; method: string; headers: Headers; body: Record<string, unknown> | null }> =
      []
    let ackExecutions = 0
    let sideEffects = 0

    try {
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        const headers = new Headers(init?.headers)
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        calls.push({ pathname: parsed.pathname, method: init?.method ?? 'GET', headers, body })

        if (parsed.pathname === '/internal/agent-run-tools/operations/execute') {
          ackExecutions += 1
          const opId = String(body?.operationId ?? '')
          if (opId === `steering-ack:${directiveId}:delivered`) {
            if (ackExecutions === 1) {
              sideEffects += 1
              throw new TypeError('socket closed before HTTP response')
            }
            return Response.json({
              outcome: 'succeeded',
              replayed: true,
              receipt: { operationId: opId, state: 'succeeded' },
              resultRef: {
                refId: 'opres_abcdef0123456789abcdef0123456789abcdef01',
                sha256: 'b'.repeat(64),
                bytes: 96,
                contentType: 'application/json',
                verifiedReadback: true,
              },
              result: { directive: { ...directive, status: 'delivered' } },
            })
          }
          if (opId === `steering-ack:${directiveId}:applied`) {
            return Response.json(
              {
                error: 'result_body_unavailable',
                message: 'Stored operation result body is missing',
              },
              { status: 410 },
            )
          }
          return Response.json({ error: 'stale_attempt', message: 'Attempt superseded' }, { status: 409 })
        }

        return Response.json({ ok: true, directives: [directive] })
      })

      const transport = createAnypiSteeringTransport(
        {
          AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
          AGENT_RUN_NAME: 'anypi-durable-run',
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_UID: 'anypi-uid-durable',
          AGENTS_DURABLE_WORKSPACE_UID: 'ws-uid-anypi',
          AGENTS_DURABLE_ATTEMPT_GENERATION: '3',
        },
        { fetchImpl, retryDelayMs: 0 },
      )!

      const controller = new AbortController()
      const listed = await transport.list(0, controller.signal)
      expect(listed).toHaveLength(1)
      expect(calls[0]?.headers.get('x-agent-run-uid')).toBe('anypi-uid-durable')
      expect(calls[0]?.headers.get('x-agent-run-workspace-uid')).toBe('ws-uid-anypi')
      expect(calls[0]?.headers.get('x-agent-run-attempt-generation')).toBe('3')

      const delivered = await transport.ack(directiveId, { status: 'delivered' }, controller.signal)
      expect(delivered.status).toBe('delivered')
      expect(sideEffects).toBe(1)
      expect(ackExecutions).toBe(2)
      expect(calls[1]?.pathname).toBe('/internal/agent-run-tools/operations/execute')
      expect(calls[2]?.pathname).toBe('/internal/agent-run-tools/operations/execute')
      expect(calls[1]?.body).toEqual(calls[2]?.body)
      expect(calls[1]?.body).toMatchObject({
        operationId: `steering-ack:${directiveId}:delivered`,
        logicalStepId: `steering-ack:${directiveId}`,
        operation: 'steering.ack',
        workspaceUid: 'ws-uid-anypi',
        attemptGeneration: 3,
      })

      // Missing S3 result body (410) fails closed without retrying.
      await expect(transport.ack(directiveId, { status: 'applied' }, controller.signal)).rejects.toMatchObject({
        status: 410,
        code: 'result_body_unavailable',
      })
      expect(ackExecutions).toBe(3)

      // Stale attempt (409) fails closed without retrying.
      await expect(transport.ack(directiveId, { status: 'rejected' }, controller.signal)).rejects.toMatchObject({
        status: 409,
        code: 'stale_attempt',
      })
      expect(ackExecutions).toBe(4)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
