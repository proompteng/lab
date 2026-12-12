import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { StreamDelta, ThreadGoal, Turn } from '@proompteng/codex'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { AgentRunSteeringDirective, SteeringInput } from '../steering/schema'
import { runAgyCliAdapter } from './agy-cli'
import { runCodexAppServerAdapter, type CodexAppServerRunnerClient } from './codex-app-server'
import type { SteeringTransport } from './steering'
import { createWorkspaceDiffReader } from './workspace-diff'
import { runProcessCommand } from './process-command'

const systemEnv = ['CODEX_SYSTEM_PROMPT_PATH', 'CODEX_SYSTEM_PROMPT_REQUIRED', 'CODEX_SYSTEM_PROMPT_EXPECTED_HASH']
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
    ack: vi.fn(async (id, { status }) => {
      const directive = directives.find((entry) => entry.id === id)
      if (!directive) throw new Error('Unknown directive')
      directive.status = status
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
  const starts: Array<{ prompt: string; threadId?: string }> = []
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
  const goalStatuses: string[] = []
  const client: CodexAppServerRunnerClient = {
    runTurnStream: async (prompt, options) => {
      const number = starts.push({ prompt, threadId: options?.threadId })
      const id = 'turn-' + number
      const stream = async function* (): AsyncGenerator<StreamDelta, Turn, void> {
        yield { type: 'message', delta: 'step ' + number }
        return {
          id,
          clientTurnId: null,
          rootTurnId: null,
          items: [],
          itemsView: 'full',
          status: number === 1 ? await first : 'completed',
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000,
        }
      }
      return { stream: stream(), threadId: 'same-thread', turnId: id }
    },
    steerTurn,
    interruptTurn: vi.fn(async () => {}),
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
  const execution = runCodexAppServerAdapter(
    f.spec,
    { cwd: f.cwd, prompt: 'Original task', ...(enableGoal ? { goal: { objective: goal.objective } } : {}) },
    { ...f.options, createClient: () => client },
  )
  void execution.catch(() => {})
  onTestFinished(async () => {
    finishFirst('completed')
    await f.cleanup()
    await execution.catch(() => undefined)
  })
  await eventually(() => starts.length === 1, 'the first Codex turn')
  return { ...f, client, execution, starts, finishFirst, steerTurn, goalStatuses }
}

describe('live Codex steering', () => {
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
    expect(f.starts[1]).toEqual({ threadId: 'same-thread', prompt: '[SUPERVISOR STEERING #1]: Switch approaches.' })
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
