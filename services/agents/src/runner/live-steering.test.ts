import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { CodexAppServerOptions, StreamDelta, ThreadGoal, Turn } from '@proompteng/codex'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { RunnerTelemetry } from '../runner-telemetry'
import type { AgentRunSteeringDirective, SteeringInput } from '../steering/schema'
import { runAgyCliAdapter } from './agy-cli'
import { runCodexAppServerAdapter, type CodexAppServerRunnerClient } from './codex-app-server'
import type { SteeringTransport } from './steering'
import { createWorkspaceDiffReader } from './workspace-diff'
import { runProcessCommand } from './process-command'

const systemEnv = [
  'CODEX_SYSTEM_PROMPT_PATH',
  'CODEX_SYSTEM_PROMPT_REQUIRED',
  'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'AGENTS_RUNNER_DISK_SCRATCH',
]
const originalEnv = Object.fromEntries(systemEnv.map((key) => [key, process.env[key]]))
beforeEach(() => {
  for (const key of systemEnv) delete process.env[key]
})
afterEach(() => {
  for (const key of systemEnv) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

const eventually = async (condition: () => boolean, label: string) => {
  const deadline = Date.now() + 3000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label)
    await delay(10)
  }
}

const fixture = async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'live-steering-'))
  const input = join(cwd, 'run.json')
  const log = join(cwd, 'runner.log')
  const status = join(cwd, 'status.json')
  await writeFile(input, JSON.stringify({ prompt: 'Original task' }))
  const controller = new AbortController()
  const directives: AgentRunSteeringDirective[] = []
  const transport: SteeringTransport = {
    list: async (after) => structuredClone(directives.filter((directive) => directive.seq > after)),
    ack: vi.fn(async (id, ack) => {
      const directive = directives.find((entry) => entry.id === id)
      if (!directive) throw new Error('Unknown directive')
      Object.assign(directive, ack)
      return { ...directive }
    }),
  }
  return {
    cwd,
    log,
    status,
    enqueue: (directive: SteeringInput) => {
      const entry = {
        ...directive,
        id: crypto.randomUUID(),
        seq: directives.length + 1,
        createdAt: new Date().toISOString(),
        status: 'queued' as const,
        sender: 'supervisor',
      }
      directives.push(entry)
      return entry as AgentRunSteeringDirective
    },
    options: {
      steeringTransport: transport,
      steeringPollIntervalMs: 10,
      abortSignal: controller.signal,
      publishTelemetry: async () => undefined,
    },
    spec: { provider: 'test', payloads: { eventFilePath: input }, artifacts: { logPath: log, statusPath: status } },
    cleanup: async () => {
      controller.abort('SIGTERM')
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

const codexFixture = async (native: boolean, enableGoal = false) => {
  const f = await fixture()
  let finishFirst: (status: Turn['status']) => void = () => {}
  const first = new Promise<Turn['status']>((resolve) => {
    finishFirst = resolve
  })
  const starts: Array<{ prompt: string; threadId?: string; effort?: string; cwd?: string | null }> = []
  const snapshots: RunnerTelemetry[] = []
  let notify: CodexAppServerOptions['onNotification']
  let goal: ThreadGoal = {
    threadId: 'same-thread',
    objective: 'complete the task',
    status: 'active',
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 0,
    updatedAt: 0,
  }
  const steerTurn = vi.fn(async () => (native ? ('applied' as const) : ('unsupported' as const)))
  const updateThreadSettings = vi
    .fn<NonNullable<CodexAppServerRunnerClient['updateThreadSettings']>>()
    .mockResolvedValue('applied')
  const interruptTurn = vi.fn(async () => {})
  const waitForThreadIdle = vi.fn(async () => ({ lastTurn: null }))
  const goalStatuses: string[] = []
  const client: CodexAppServerRunnerClient = {
    runTurnStream: async (prompt, options) => {
      const number = starts.push({ prompt, threadId: options?.threadId, effort: options?.effort, cwd: options?.cwd })
      const id = 'turn-' + number
      notify?.({ method: 'turn/started', params: { threadId: 'same-thread', turn: { id } } })
      const stream = async function* (): AsyncGenerator<StreamDelta, Turn, void> {
        yield { type: 'message', delta: 'step ' + number }
        const status = number === 1 ? await first : 'completed'
        notify?.({ method: 'turn/completed', params: { threadId: 'same-thread', turn: { id, status } } })
        return {
          id,
          clientTurnId: null,
          rootTurnId: null,
          items: [],
          itemsView: 'full',
          status,
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000,
        }
      }
      return { stream: stream(), threadId: 'same-thread', turnId: id }
    },
    steerTurn,
    updateThreadSettings,
    interruptTurn,
    waitForThreadIdle,
    stopAndWait: vi.fn(async () => {}),
    ...(enableGoal
      ? ({
          getThreadGoal: async () => goal,
          setThreadGoal: async (_thread, options) => {
            if (options.status) {
              goalStatuses.push(options.status)
              goal = { ...goal, status: options.status }
            }
            return goal
          },
        } satisfies Partial<CodexAppServerRunnerClient>)
      : {}),
  }
  const createClient = vi.fn((options: CodexAppServerOptions) => {
    notify = options.onNotification
    return client
  })
  const execution = runCodexAppServerAdapter(
    f.spec,
    {
      cwd: f.cwd,
      prompt: 'Original task',
      effort: 'high',
      ...(enableGoal ? { goal: { objective: goal.objective } } : {}),
    },
    {
      ...f.options,
      createClient,
      publishTelemetry: async (snapshot) => {
        snapshots.push(snapshot)
      },
    },
  )
  void execution.catch(() => {})
  onTestFinished(async () => {
    finishFirst('completed')
    await f.cleanup()
    await execution.catch(() => undefined)
  })
  await eventually(() => starts.length === 1, 'the first Codex turn')
  return {
    ...f,
    client,
    createClient,
    notify,
    execution,
    starts,
    finishFirst,
    steerTurn,
    interruptTurn,
    waitForThreadIdle,
    updateThreadSettings,
    goalStatuses,
    snapshots,
  }
}

describe('live Codex steering', () => {
  it('applies effort without sending text or restarting and publishes it while the turn is live', async () => {
    const f = await codexFixture(true)
    f.notify?.({
      method: 'turn/started',
      params: { threadId: 'child-thread', turn: { id: 'child-turn' } },
    })
    const directive = f.enqueue({ mode: 'steer', effort: 'max' })
    await eventually(() => directive.status === 'applied', 'settings acknowledgement')
    expect(directive.note).toBe('Updated reasoning effort to max for subsequent turns')
    expect(f.updateThreadSettings).toHaveBeenCalledExactlyOnceWith('same-thread', { effort: 'max' })
    expect(f.steerTurn).not.toHaveBeenCalled()
    expect(f.client.interruptTurn).not.toHaveBeenCalled()
    expect(f.client.stopAndWait).not.toHaveBeenCalled()
    await eventually(() => f.snapshots.at(-1)?.effort === 'max', 'live effort snapshot')
    expect(f.snapshots.at(-1)).toMatchObject({ state: 'running', threadId: 'same-thread', turnId: 'turn-1' })
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.starts).toHaveLength(1)
    expect(JSON.parse(await readFile(f.status, 'utf8'))).toMatchObject({
      effort: 'max',
      telemetry: { state: 'finished', effort: 'max' },
    })
  })

  it('steers a message with effort and carries the setting to a later follow-up', async () => {
    const f = await codexFixture(true)
    const directive = f.enqueue({ mode: 'steer', effort: 'ultra', message: 'Use plan B.' })
    await eventually(() => directive.status === 'applied', 'combined steering')
    expect(f.updateThreadSettings).toHaveBeenCalledExactlyOnceWith('same-thread', { effort: 'ultra' })
    expect(f.steerTurn).toHaveBeenCalledExactlyOnceWith(
      'same-thread',
      'turn-1',
      '[SUPERVISOR STEERING #1]: Use plan B.',
    )
    f.steerTurn.mockResolvedValueOnce('unsupported')
    f.enqueue({ mode: 'steer', message: 'Check the result.' })
    await eventually(() => f.steerTurn.mock.calls.length === 2, 'second steer')
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'ultra',
      prompt: '[SUPERVISOR STEERING #2]: Check the result.',
    })
  })

  it('interrupts and continues with a new effort on the same thread, client and workspace', async () => {
    const f = await codexFixture(true)
    const progress = join(f.cwd, 'workspace-progress')
    await writeFile(progress, 'saved')
    const directive = f.enqueue({ mode: 'interrupt', effort: 'persistent' })
    await eventually(() => f.interruptTurn.mock.calls.length === 1, 'the interrupt')
    expect(f.updateThreadSettings).toHaveBeenCalledWith('same-thread', { effort: 'persistent' })
    expect(f.client.interruptTurn).toHaveBeenCalledWith('turn-1', 'same-thread', { keepStream: true })
    expect(f.client.stopAndWait).not.toHaveBeenCalled()
    expect(directive.status).toBe('delivered')
    f.finishFirst('interrupted')
    expect(await f.execution).toBe(0)
    expect(f.createClient).toHaveBeenCalledTimes(1)
    expect(f.waitForThreadIdle).toHaveBeenNthCalledWith(1, 'same-thread', expect.objectContaining({ quietMs: 0 }))
    expect(f.updateThreadSettings).toHaveBeenCalledTimes(1)
    expect(f.starts).toHaveLength(2)
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'persistent',
      prompt: 'Continue the task from your current workspace state with updated reasoning effort (persistent).',
    })
    expect(await readFile(progress, 'utf8')).toBe('saved')
    expect(directive.status).toBe('applied')
  })

  it('keeps an interrupt and its message if a later queued effort cannot be applied', async () => {
    const f = await codexFixture(true)
    f.updateThreadSettings.mockResolvedValueOnce('unsupported').mockRejectedValueOnce(new Error('Settings failed'))
    const interrupt = f.enqueue({ mode: 'interrupt', effort: 'max', message: 'Check the saved edit.' })
    const later = f.enqueue({ mode: 'steer', effort: 'low' })
    await eventually(() => later.status === 'delivered', 'second directive')
    f.finishFirst('interrupted')
    expect(await f.execution).toBe(0)
    expect(f.interruptTurn).toHaveBeenCalledTimes(1)
    expect(interrupt.status).toBe('applied')
    expect(later.status).toBe('rejected')
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'max',
      prompt: '[SUPERVISOR STEERING #1]: Check the saved edit.',
    })
  })

  it('continues once with turn/start when the settings method is unsupported', async () => {
    const f = await codexFixture(true)
    f.updateThreadSettings.mockResolvedValue('unsupported')
    const directive = f.enqueue({ mode: 'steer', effort: 'medium' })
    await eventually(() => f.updateThreadSettings.mock.calls.length > 0, 'unsupported settings')
    expect(directive.status).toBe('delivered')
    expect(f.steerTurn).not.toHaveBeenCalled()
    expect(f.client.interruptTurn).not.toHaveBeenCalled()
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.updateThreadSettings).toHaveBeenCalledTimes(1)
    expect(f.starts).toHaveLength(2)
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'medium',
      prompt: 'Continue the task using updated reasoning effort (medium).',
    })
    expect(directive.status).toBe('applied')
  })

  it('defers a steer with both effort and message to turn/start when settings update is unsupported', async () => {
    const f = await codexFixture(true, true)
    f.updateThreadSettings.mockResolvedValue('unsupported')
    const directive = f.enqueue({ mode: 'steer', effort: 'max', message: 'Focus on the failing edge case.' })
    await eventually(() => f.updateThreadSettings.mock.calls.length > 0, 'unsupported settings with message')
    expect(directive.status).toBe('delivered')
    expect(f.steerTurn).not.toHaveBeenCalled()
    expect(f.client.interruptTurn).not.toHaveBeenCalled()
    expect(f.goalStatuses).toEqual(['paused'])
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.starts).toHaveLength(2)
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'max',
      prompt: '[SUPERVISOR STEERING #1]: Focus on the failing edge case.',
    })
    expect(f.goalStatuses).toEqual(['paused', 'active'])
    expect(directive.status).toBe('applied')
  })

  it('rejects a failed settings RPC without interrupting work or reporting a false update', async () => {
    const f = await codexFixture(true)
    f.updateThreadSettings.mockRejectedValueOnce(new Error('Invalid effort'))
    const directive = f.enqueue({ mode: 'interrupt', effort: 'max' })
    await eventually(() => directive.status === 'rejected', 'settings rejection')
    expect(f.client.interruptTurn).not.toHaveBeenCalled()
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.starts).toHaveLength(1)
    expect(f.snapshots.at(-1)?.effort).toBe('high')
  })

  it('steers the actual active turn while it is still running', async () => {
    const f = await codexFixture(true)
    const directive = f.enqueue({ mode: 'steer', message: 'Use plan B.' })
    await eventually(() => directive.status === 'applied', 'native steering acknowledgement')
    expect(f.client.steerTurn).toHaveBeenCalledWith('same-thread', 'turn-1', '[SUPERVISOR STEERING #1]: Use plan B.')
    expect(f.starts).toHaveLength(1)
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    const log = await readFile(f.log, 'utf8')
    expect(log).toContain(
      '"type":"steering_directive","id":"' + directive.id + '","seq":1,"mode":"steer","status":"delivered"',
    )
    expect(log).toContain('"mode":"steer","status":"applied"')
    expect(log).not.toContain('Use plan B.')
  })

  it('does not replay a steer when the turn ends before an ambiguous native response', async () => {
    const f = await codexFixture(true)
    f.steerTurn.mockImplementationOnce(async () => {
      f.finishFirst('completed')
      await delay(20)
      throw new Error('RPC response was lost')
    })
    const directive = f.enqueue({ mode: 'steer', message: 'An already-sent correction' })
    await f.execution
    expect(directive.status).toBe('rejected')
    expect(f.steerTurn).toHaveBeenCalledTimes(1)
    expect(f.starts).toHaveLength(1)
  })

  it('defers an unsupported turn/steer to a follow-up on the same thread', async () => {
    const f = await codexFixture(false)
    const directive = f.enqueue({ mode: 'steer', message: 'Switch approaches.' })
    await eventually(() => f.steerTurn.mock.calls.length > 0, 'the app-server response')
    expect(directive.status).toBe('delivered')
    expect(f.starts).toHaveLength(1)
    f.finishFirst('completed')
    expect(await f.execution).toBe(0)
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'high',
      prompt: '[SUPERVISOR STEERING #1]: Switch approaches.',
    })
    expect(directive.status).toBe('applied')
  })

  it('waits for turn interruption and for resume before sending the correction', async () => {
    const f = await codexFixture(true, true)
    const correction = f.enqueue({ mode: 'interrupt', message: 'Use the current workspace.' })
    const pause = f.enqueue({ mode: 'pause' })
    await eventually(() => pause.status === 'applied', 'pause acknowledgement')
    expect(f.client.interruptTurn).toHaveBeenCalledWith('turn-1', 'same-thread', { keepStream: true })
    expect(f.client.stopAndWait).not.toHaveBeenCalled()
    expect(f.starts).toHaveLength(1)
    expect(f.goalStatuses).toEqual(['paused'])
    f.finishFirst('interrupted')
    await delay(40)
    expect(f.starts).toHaveLength(1)
    expect(correction.status).toBe('delivered')
    const resume = f.enqueue({ mode: 'resume' })
    expect(await f.execution).toBe(0)
    expect(resume.status).toBe('applied')
    expect(f.goalStatuses).toEqual(['paused', 'active'])
    expect(correction.status).toBe('applied')
    expect(f.starts[1]).toEqual({
      threadId: 'same-thread',
      cwd: f.cwd,
      effort: 'high',
      prompt: '[SUPERVISOR STEERING #1]: Use the current workspace.',
    })
    expect(await readFile(f.log, 'utf8')).toContain('"paused":true')
  })
})

const agyFixture = async () => {
  const f = await fixture()
  const filename = join(f.cwd, 'mock-agy')
  const script = [
    '#!/usr/bin/env bun',
    "import { existsSync, appendFileSync, writeFileSync } from 'node:fs'",
    'const emit = (value) => console.log(JSON.stringify(value))',
    "const resume = process.argv.includes('--resume')",
    'const input = JSON.parse((await Bun.stdin.text()).trim()).message.content',
    "appendFileSync('inputs', JSON.stringify({ input, args: process.argv.slice(2) }) + '\\n')",
    "if (!resume) writeFileSync('workspace-progress', 'saved')",
    "if (!existsSync('workspace-progress')) process.exit(2)",
    "emit({ event: 'init', conversation_id: 'test-conversation' })",
    "emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'previous step completed' } })",
    'if (!resume) {',
    " process.on('SIGINT', () => { writeFileSync('interrupted', 'SIGINT'); process.exit(130) })",
    " writeFileSync('ready', '')",
    " while (!existsSync('finish-first')) await Bun.sleep(10)",
    '}',
    "emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'test-conversation' } })",
  ].join('\n')
  await writeFile(filename, script, { mode: 0o700 })
  const execution = runAgyCliAdapter(
    f.spec,
    { cwd: f.cwd, binaryPath: filename },
    {
      ...f.options,
      env: { HOME: f.cwd, PATH: process.env.PATH },
      sigkillGraceMs: 200,
    },
  )
  void execution.catch(() => {})
  onTestFinished(async () => {
    await writeFile(join(f.cwd, 'finish-first'), '')
    await f.cleanup()
    await execution.catch(() => undefined)
  })
  await eventually(() => existsSync(join(f.cwd, 'ready')), 'the agy child')
  const inputs = async () =>
    (await readFile(join(f.cwd, 'inputs'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { ...f, execution, inputs }
}

describe('live agy-cli steering', () => {
  it('rejects unsupported effort changes without interrupting the child', async () => {
    const f = await agyFixture()
    const directive = f.enqueue({ mode: 'interrupt', effort: 'persistent' })
    await eventually(() => directive.status === 'rejected', 'unsupported effort acknowledgement')
    await writeFile(join(f.cwd, 'finish-first'), '')
    expect(await f.execution).toBe(0)
    expect(existsSync(join(f.cwd, 'interrupted'))).toBe(false)
    expect(await f.inputs()).toHaveLength(1)
  })

  it('uses the next resumed session and holds it while paused', async () => {
    const f = await agyFixture()
    const correction = f.enqueue({ mode: 'steer', message: 'Apply the review feedback.' })
    const pause = f.enqueue({ mode: 'pause' })
    await eventually(() => pause.status === 'applied', 'pause acknowledgement')
    await writeFile(join(f.cwd, 'finish-first'), '')
    await delay(50)
    expect(await f.inputs()).toHaveLength(1)
    expect(correction.status).toBe('delivered')
    const resume = f.enqueue({ mode: 'resume' })
    expect(await f.execution).toBe(0)
    expect(resume.status).toBe('applied')
    expect(correction.status).toBe('applied')
    const [, next] = await f.inputs()
    expect(next.args.slice(-2)).toEqual(['--resume', 'test-conversation'])
    expect(next.input).toContain('[SUPERVISOR STEERING #1]: Apply the review feedback.')
    expect(next.input).toContain('Prior step summary:\nprevious step completed')
    expect(await readFile(f.log, 'utf8')).toContain('"paused":true')
  })

  it('interrupts only the child with SIGINT and relaunches in the same workspace', async () => {
    const f = await agyFixture()
    const directive = f.enqueue({ mode: 'interrupt', message: 'Correct the current work.' })
    expect(await f.execution).toBe(0)
    expect(await readFile(join(f.cwd, 'interrupted'), 'utf8')).toBe('SIGINT')
    expect(await readFile(join(f.cwd, 'workspace-progress'), 'utf8')).toBe('saved')
    const [, next] = await f.inputs()
    expect(next.args.slice(-2)).toEqual(['--resume', 'test-conversation'])
    expect(next.input).toContain('[SUPERVISOR STEERING #1]: Correct the current work.')
    expect(directive.status).toBe('applied')
  })
})

it('reports only file changes from the initial checkout, even after the runner commits', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'steering-diff-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const git = async (...args: string[]) => {
    const result = await runProcessCommand('git', args, { cwd, timeoutMs: 3000 })
    expect(result.exitCode).toBe(0)
  }
  await git('init')
  await writeFile(join(cwd, 'tracked'), 'initial')
  await git('add', 'tracked')
  const commit = (message: string) =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', message)
  await commit('baseline')
  const reader = await createWorkspaceDiffReader(cwd)
  await writeFile(join(cwd, 'tracked'), 'do-not-include-content')
  await git('add', 'tracked')
  await commit('edit')
  await writeFile(join(cwd, 'new'), 'do-not-include-content')
  const snapshot = await reader?.()
  expect(snapshot?.files).toEqual([
    { path: 'tracked', change: 'M' },
    { path: 'new', change: '?' },
  ])
  expect(JSON.stringify(snapshot)).not.toContain('do-not-include-content')
})
