import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  CodexAppServerBootstrapTimeoutError,
  type CodexAppServerOptions,
  type CodexAppServerTurnOptions,
  type StreamDelta,
  type Turn,
} from '@proompteng/codex'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { observeJobRunner } from '../server/agents-controller/runner-status'
import { RUNNER_STATUS_EVENT, RUNNER_TERMINATION_BYTES } from '../runner-status'
import { runnerErrorMessage } from '../runner-redact'
import type { AgentRunSteeringDirective, SteeringInput } from '../steering/schema'
import { resolveWorkspaceMirrorPath } from '../workspace-cache'

import {
  CodexRunnerArtifactError,
  CodexRunnerCancellationError,
  CodexRunnerClientError,
  CodexRunnerInputError,
  CodexRunnerTurnError,
  CodexRunnerWorkspaceError,
  DEFAULT_CODEX_BINARY_PATH,
  describeRunnerError,
  GIT_CHECKOUT_TIMEOUT_MS,
  GIT_COMMAND_TIMEOUT_MS,
  prepareRunnerWorkspace,
  readRunnerWorkspaceTmpfsBytes,
  resolveCodexBinaryPath,
  runCodexAppServerAdapter,
  type CodexAppServerRunnerClient,
  type CommandRunner,
  type RunCodexAppServerAdapterOptions,
} from './codex-app-server'

vi.mock('node:timers/promises', async (importOriginal) => {
  const timers = await importOriginal<typeof import('node:timers/promises')>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

it('omits tmpfs usage when the workspace mount is unavailable', async () => {
  expect(await readRunnerWorkspaceTmpfsBytes('/dev/null/not-a-workspace')).toBeUndefined()
})

const makeStream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
  yield { type: 'message', delta: 'done' }
  return null
}

const makeTurn = (status: Turn['status'], error: Turn['error'] = null): Turn => ({
  id: `turn-${status}`,
  clientTurnId: null,
  rootTurnId: null,
  items: [],
  itemsView: 'full',
  status,
  error,
  startedAt: 1,
  completedAt: 2,
  durationMs: 1000,
})

const fakeAppServerPath = fileURLToPath(new URL('../../scripts/codex/fake-app-server.ts', import.meta.url))

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })
  return { promise, resolve, reject }
}

const makeRunFiles = async (prefix = 'agents-codex-runner-') => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return { dir, runPath: join(dir, 'run.json'), statusPath: join(dir, 'status.json'), logPath: join(dir, 'runner.log') }
}

const NORMALIZED_PROMPT = 'run the normalized Codex adapter contract'
const runnerEnvKeys = [
  'AGENT_RUN_NAME',
  'AGENT_RUN_UID', // Unit tests must not write telemetry to the enclosing AgentRun's object.
  'AGENTS_DURABLE_WORKSPACE',
  'AGENTS_FAKE_CODEX_APP_SERVER_ARTIFACT',
  'AGENTS_RUNNER_DISK_SCRATCH', // Do not scan the enclosing AgentRun's scratch volumes.
  'AGENTS_SWARM_WORKSPACE',
  'CODEX_AUTH',
  'CODEX_SYSTEM_PROMPT_PATH',
  'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
  'CODEX_SYSTEM_PROMPT_REQUIRED',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GIT_ASKPASS',
  'GIT_TERMINAL_PROMPT',
  'OTEL_EXPORTER_OTLP_ENDPOINT', // Never export synthetic runs to the enclosing AgentRun's collector.
  'VCS_TOKEN',
]
const originalRunnerEnv = Object.fromEntries(runnerEnvKeys.map((key) => [key, process.env[key]]))

describe('codex app-server runner adapter', () => {
  beforeEach(() => {
    for (const key of runnerEnvKeys) delete process.env[key]
  })

  afterEach(() => {
    for (const key of runnerEnvKeys) {
      const value = originalRunnerEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it.each([
    { name: 'VCS without a workspace', vcs: { repository: 'example/repo' }, message: 'adapter.codex.cwd is required' },
    {
      name: 'invalid remote',
      vcs: { repository: 'example/repo', cloneBaseUrl: 'https://url-secret@example.test?query' },
      cwd: 'checkout',
      message: 'Invalid VCS clone URL',
    },
    {
      name: 'missing Git auth',
      vcs: { repository: 'example/repo', mode: 'read-write' },
      cwd: 'checkout',
      message: 'Read-write VCS checkout requires Git credentials',
    },
    { name: 'workspace is a file', cwd: 'run.json', message: 'is not a directory' },
  ])('fails $name before starting a client or running Git', async ({ vcs, cwd, message }) => {
    const { dir, runPath, statusPath } = await makeRunFiles('agents-preflight-')
    const createClient = vi.fn()
    const runCommand = vi.fn()
    await writeFile(runPath, JSON.stringify({ vcs }))
    await expect(
      runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath } },
        { prompt: NORMALIZED_PROMPT, cwd: cwd ? join(dir, cwd) : undefined },
        { createClient, runCommand },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerWorkspaceError)
    expect(createClient).not.toHaveBeenCalled()
    expect(runCommand).not.toHaveBeenCalled()
    const status = await readFile(statusPath, 'utf8')
    expect(JSON.parse(status)).toMatchObject({ status: 'failed', error: expect.stringContaining(message) })
    expect(status).not.toContain('url-secret')
  })

  it('fails with an actionable error for a checkout with no origin', async () => {
    const { dir, runPath, statusPath } = await makeRunFiles('agents-preflight-origin-')
    expect(spawnSync('git', ['init', dir]).status).toBe(0)
    await writeFile(runPath, JSON.stringify({ vcs: { repository: 'example/repo' } }))
    const createClient = vi.fn()
    await expect(
      runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath } },
        { cwd: dir, prompt: NORMALIZED_PROMPT },
        { createClient },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerWorkspaceError)
    expect(createClient).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(statusPath, 'utf8'))).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('the workspace must be a valid checkout with an origin remote'),
    })
  })

  it('does not fall back to base on head fetch auth failures and redacts Git diagnostics', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles('agents-preflight-remote-')
    await mkdir(join(dir, '.git'))
    await writeFile(runPath, JSON.stringify({ vcs: { repository: 'example/repo', headBranch: 'feature' } }))
    const controller = new AbortController()
    const createClient = vi.fn()
    const runCommand = vi.fn<NonNullable<RunCodexAppServerAdapterOptions['runCommand']>>(async (_, args) => {
      const denied = args[0] === 'fetch' && args.at(-1)?.includes('feature')
      return {
        exitCode: denied ? 128 : 0,
        stdout: '',
        stderr: denied
          ? '403 https://secret-user:secret-pass@example.test/repo\nAuthorization: Bearer sample-secret'
          : '',
      }
    })
    const failure = await runCodexAppServerAdapter(
      { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath, logPath } },
      { cwd: dir, prompt: NORMALIZED_PROMPT },
      { createClient, runCommand, abortSignal: controller.signal },
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CodexRunnerWorkspaceError)
    expect(createClient).not.toHaveBeenCalled()
    expect(runCommand.mock.calls.map(([, args]) => args[0])).toEqual(['remote', 'fetch', 'fetch'])
    expect(runCommand).toHaveBeenLastCalledWith(
      'git',
      expect.any(Array),
      expect.objectContaining({
        signal: controller.signal,
        timeoutMs: 45_000,
        env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }),
      }),
    )
    for (const output of [
      describeRunnerError(failure),
      await readFile(logPath, 'utf8'),
      await readFile(statusPath, 'utf8'),
    ]) {
      expect(output).toContain('check the remote, branch, and VCS credentials')
      expect(output).toContain('https://[REDACTED]@example.test/repo')
      expect(output).not.toMatch(/secret-user|secret-pass|sample-secret/)
    }
  })

  it('checks executable and mounted Codex auth before app-server spawn', async () => {
    const { dir, runPath } = await makeRunFiles('agents-preflight-codex-')
    await writeFile(runPath, '{}')
    const spec = { provider: 'codex', payloads: { eventFilePath: runPath } }
    await expect(
      runCodexAppServerAdapter(spec, { binaryPath: join(dir, 'missing'), prompt: NORMALIZED_PROMPT }),
    ).rejects.toMatchObject({
      operation: 'check-executable',
      cause: expect.objectContaining({ message: expect.stringContaining('AGENTS_CODEX_BINARY') }),
    })
    const authPath = join(dir, 'auth.json')
    await writeFile(authPath, 'invalid auth JSON with unprefixed-secret')
    process.env.CODEX_AUTH = authPath
    const failure = await runCodexAppServerAdapter(spec, {
      binaryPath: process.execPath,
      prompt: NORMALIZED_PROMPT,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CodexRunnerInputError)
    expect(describeRunnerError(failure)).toContain(`mount a readable Codex auth.json at ${authPath}`)
    expect(describeRunnerError(failure)).not.toContain('unprefixed-secret')
  })

  it('retains a completed structured log and telemetry when workspace preparation fails', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles('runner-failed-log-')
    const authPath = join(dir, 'auth.json')
    await writeFile(authPath, JSON.stringify({ tokens: { access_token: 'fixture' } }))
    process.env.CODEX_AUTH = authPath
    await writeFile(
      runPath,
      JSON.stringify({ implementation: { text: 'task' }, parameters: { repository: 'proompteng/lab', base: 'main' } }),
    )
    const uploadArtifacts = vi.fn(async (artifacts) => {
      expect(await readFile(logPath, 'utf8')).toContain('"state":"finished"')
      return artifacts.map((artifact: { name: string; key?: string }) => ({
        ...artifact,
        url: `s3://agents-artifacts/${artifact.key}`,
      }))
    })
    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
          providerSpec: {
            outputArtifacts: [
              { name: 'runner-result', path: join(dir, 'result.json'), key: 'runs/result.json' },
              { name: 'runner-log', path: logPath },
            ],
          },
        },
        { prompt: 'task', cwd: join(dir, 'workspace') },
        {
          runCommand: async () => {
            throw new Error('checkout unavailable')
          },
          uploadArtifacts,
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerWorkspaceError)
    expect(uploadArtifacts).toHaveBeenCalledOnce()
    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      status: 'failed',
      telemetry: { state: 'finished' },
      artifacts: {
        outputArtifacts: [
          { name: 'runner-result' },
          {
            name: 'runner-log',
            key: 'runs/result.json.events.jsonl',
            url: 's3://agents-artifacts/runs/result.json.events.jsonl',
          },
        ],
      },
    })
    const log = await readFile(logPath, 'utf8')
    expect(log).toContain('checkout unavailable')
    expect(log).toContain('"phase":"git_checkout","outcome":"failed"')
  })

  it('preserves an explicit runner-log key when runner-result also declares a key', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles('codex-explicit-log-key-')
    await writeFile(
      runPath,
      JSON.stringify({ implementation: { text: 'task' }, parameters: { repository: 'proompteng/lab', base: 'main' } }),
    )
    const uploadArtifacts = vi.fn(async (artifacts: Array<{ name: string; path?: string; key?: string }>) =>
      artifacts.map((artifact) => ({
        ...artifact,
        url: `s3://agents-artifacts/${artifact.key}`,
      })),
    )
    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
          providerSpec: {
            outputArtifacts: [
              {
                name: 'runner-result',
                path: join(dir, 'result.json'),
                key: 'agentruns/agents/run-1/uid-1/result.json',
              },
              {
                name: 'runner-log',
                path: logPath,
                key: 'agentruns/agents/run-1/uid-1/custom.log',
              },
            ],
          },
        },
        { prompt: 'task', cwd: join(dir, 'workspace') },
        {
          createClient: vi.fn(),
          runCommand: async () => {
            throw new Error('checkout unavailable')
          },
          uploadArtifacts,
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerWorkspaceError)
    expect(uploadArtifacts).toHaveBeenCalledOnce()
    expect(uploadArtifacts.mock.calls[0]?.[0]).toEqual([
      {
        name: 'runner-log',
        path: logPath,
        key: 'agentruns/agents/run-1/uid-1/custom.log',
      },
    ])
  })

  it('keeps long artifact references and Unicode previews within the termination byte limit', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles('runner-status-budget-')
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'task' } }))
    const stdout = vi.spyOn(process.stdout, 'write')
    onTestFinished(() => stdout.mockRestore())
    await runCodexAppServerAdapter(
      {
        provider: 'codex',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
        providerSpec: {
          outputArtifacts: [
            { name: 'runner-result', path: join(dir, 'result.json'), key: 'r'.repeat(512) },
            { name: 'runner-log', path: logPath },
            { name: 'extra', path: join(dir, 'extra.json'), key: 'e'.repeat(512) },
          ],
        },
      },
      { prompt: 'task' },
      {
        createClient: () => ({
          runTurnStream: async () => ({
            threadId: 'thread',
            turnId: 'turn',
            stream: (async function* () {
              yield { type: 'message' as const, delta: '界'.repeat(256) }
              return makeTurn('completed')
            })(),
          }),
        }),
        uploadArtifacts: async (artifacts) =>
          artifacts.map((artifact) => ({ ...artifact, url: `s3://agents-artifacts/${artifact.key}` })),
      },
    )
    const message = await readFile(statusPath, 'utf8')
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(RUNNER_TERMINATION_BYTES)
    expect(JSON.parse(message)).toHaveProperty('runnerStatusDigest')
    const logs = stdout.mock.calls.map(([line]) => String(line)).join('')
    expect(logs).toContain(RUNNER_STATUS_EVENT)
    const kube = {
      list: vi.fn(async () => ({
        items: [
          {
            metadata: { name: 'pod' },
            status: { containerStatuses: [{ name: 'agent-runner', state: { terminated: { message } } }] },
          },
        ],
      })),
      logs: vi.fn(async () => `${logs}later diagnostic\n`),
    }
    const { status: retained } = await observeJobRunner(kube, 'agents', 'job', 'Complete')
    expect(retained).toMatchObject({
      status: 'succeeded',
      telemetry: { state: 'finished', trajectory: { commandTotal: 0, commandFailed: 0, inferredTurns: 0 } },
      result: { text: '界'.repeat(256) },
    })
    expect(retained?.artifacts?.outputArtifacts).toHaveLength(3)
    expect(retained?.artifacts?.outputArtifacts?.[0]?.url).toBe(`s3://agents-artifacts/${'r'.repeat(512)}`)
    expect(kube.logs).toHaveBeenCalledWith(
      expect.objectContaining({ pod: 'pod', namespace: 'agents', container: 'agent-runner', limitBytes: 1_048_576 }),
    )
  })

  it('uses the latest effort at each boundary without adding an empty prompt or an extra turn', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, '{}')
    const queue: AgentRunSteeringDirective[] = []
    const enqueue = (input: SteeringInput) => {
      queue.push({
        ...input,
        id: crypto.randomUUID(),
        seq: queue.length + 1,
        createdAt: new Date().toISOString(),
        sender: 'supervisor',
        status: 'queued',
      })
    }
    enqueue({ mode: 'steer', effort: 'low' })
    enqueue({ mode: 'interrupt', effort: 'max' })
    const updateThreadSettings = vi
      .fn<NonNullable<CodexAppServerRunnerClient['updateThreadSettings']>>()
      .mockResolvedValue('applied')
    const turns: Array<{ prompt: string; options?: CodexAppServerTurnOptions }> = []
    const exitCode = await runCodexAppServerAdapter(
      { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath } },
      { prompt: NORMALIZED_PROMPT, effort: 'persistent' },
      {
        steeringTransport: {
          list: async (after) => queue.filter((directive) => directive.seq > after),
          ack: async (id, ack) => Object.assign(queue.find((entry) => entry.id === id)!, ack),
        },
        createClient: () => ({
          updateThreadSettings,
          runTurnStream: async (prompt, options) => {
            turns.push({ prompt, options })
            if (turns.length === 1) {
              enqueue({ mode: 'steer', message: 'Check this.', effort: 'medium' })
              enqueue({ mode: 'steer', effort: 'xhigh' })
            } else if (turns.length === 2) {
              enqueue({ mode: 'steer', effort: 'persistent' })
            }
            return { threadId: 'thread', turnId: `turn-${turns.length}`, stream: makeStream() }
          },
        }),
      },
    )
    expect(exitCode).toBe(0)
    expect(turns).toMatchObject([
      { prompt: NORMALIZED_PROMPT, options: { effort: 'max' } },
      { prompt: '[SUPERVISOR STEERING #3]: Check this.', options: { threadId: 'thread', effort: 'xhigh' } },
    ])
    expect(updateThreadSettings.mock.calls).toEqual([
      ['thread', { effort: 'xhigh' }],
      ['thread', { effort: 'persistent' }],
    ])
    expect(queue.map(({ status }) => status)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied'])
    expect(JSON.parse(await readFile(statusPath, 'utf8'))).toMatchObject({
      threadId: 'thread',
      turnId: 'turn-2',
      effort: 'persistent',
      telemetry: { effort: 'persistent' },
    })
  })

  it('does not turn a transient steering poll failure into an execution error', async () => {
    const { runPath, statusPath, logPath } = await makeRunFiles('runner-steering-')
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'task' } }))
    const list = vi.fn(async () => []).mockRejectedValueOnce(new Error('transient queue timeout'))
    await expect(
      runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { logPath, statusPath } },
        { prompt: 'task' },
        {
          steeringTransport: { list, ack: vi.fn() },
          createClient: () => ({
            runTurnStream: async () => ({ threadId: 'thread', turnId: 'turn', stream: makeStream() }),
          }),
        },
      ),
    ).resolves.toBe(0)
    expect(list).toHaveBeenCalledTimes(2)
    const { telemetry } = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(telemetry).toMatchObject({ state: 'finished', errors: 0 })
    expect(telemetry).not.toHaveProperty('lastError')
    expect(await readFile(logPath, 'utf8')).not.toMatch(/Steering queue temporarily unavailable|steering_unavailable/)
  })

  it('uses an absolute Codex binary path by default for Bun child-process spawning', () => {
    expect(resolveCodexBinaryPath({}, {})).toBe(DEFAULT_CODEX_BINARY_PATH)
    expect(resolveCodexBinaryPath({}, { AGENTS_CODEX_BINARY: '/custom/agents-codex' })).toBe('/custom/agents-codex')
    expect(resolveCodexBinaryPath({}, { CODEX_BINARY: '/custom/codex' })).toBe('/custom/codex')
    expect(resolveCodexBinaryPath({ binaryPath: '/adapter/codex' }, { AGENTS_CODEX_BINARY: '/env/codex' })).toBe(
      '/adapter/codex',
    )
  })

  describe('app-server bootstrap', () => {
    let runPath: string
    beforeEach(async () => {
      const files = await makeRunFiles()
      runPath = files.runPath
      await writeFile(runPath, '{}')
    })

    const run = (options: RunCodexAppServerAdapterOptions) =>
      runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath } },
        { prompt: NORMALIZED_PROMPT, bootstrapTimeoutMs: 123 },
        options,
      )

    const holdRetryBackoff = () => {
      const started = deferred<number | undefined>()
      const elapsed = deferred()
      vi.mocked(delay).mockImplementationOnce(async (ms, value) => {
        started.resolve(ms)
        await elapsed.promise
        return value
      })
      onTestFinished(() => {
        elapsed.resolve()
        vi.mocked(delay).mockReset()
      })
      return { started: started.promise, release: elapsed.resolve }
    }

    it('stops the timed-out child before creating a replacement and starts exactly one turn', async () => {
      const backoff = holdRetryBackoff()
      const stopStarted = deferred()
      const shutdown = deferred()
      const runUnreadyTurn = vi.fn()
      const runTurnStream = vi.fn(async () => ({ stream: makeStream(), threadId: 'thread-1', turnId: 'turn-1' }))
      const stopAndWait = vi.fn(async () => {
        stopStarted.resolve()
        await shutdown.promise
      })
      const stop = vi.fn()
      const createClient = vi
        .fn()
        .mockReturnValueOnce({
          ensureReady: async () => {
            throw new CodexAppServerBootstrapTimeoutError(123)
          },
          stopAndWait,
          runTurnStream: runUnreadyTurn,
        })
        .mockReturnValueOnce({ ensureReady: async () => {}, runTurnStream, stop })

      const result = run({ createClient })
      await stopStarted.promise
      expect(createClient).toHaveBeenCalledTimes(1)
      expect(createClient).toHaveBeenCalledWith(expect.objectContaining({ bootstrapTimeoutMs: 123 }))
      shutdown.resolve()
      expect(await Promise.race([backoff.started, result])).toBe(2_000)
      expect(createClient).toHaveBeenCalledTimes(1)
      backoff.release()

      await expect(result).resolves.toBe(0)
      expect(createClient).toHaveBeenCalledTimes(2)
      expect(stopAndWait).toHaveBeenCalledTimes(1)
      expect(runUnreadyTurn).not.toHaveBeenCalled()
      expect(runTurnStream).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it.each([
      { description: 'two initialize timeouts', cause: new CodexAppServerBootstrapTimeoutError(123), attempts: 2 },
      { description: 'a non-timeout initialize failure', cause: new Error('initialize request rejected'), attempts: 1 },
    ])('fails after $description without starting a turn', async ({ cause, attempts }) => {
      const backoff = attempts === 2 ? holdRetryBackoff() : null
      const stop = vi.fn()
      const runTurnStream = vi.fn()
      const createClient = vi.fn(() => ({
        ensureReady: async () => {
          throw cause
        },
        runTurnStream,
        stop,
      }))

      const result = expect(run({ createClient })).rejects.toMatchObject({ operation: 'create-client', cause })
      if (backoff) {
        expect(await Promise.race([backoff.started, result])).toBe(2_000)
        backoff.release()
      }
      await result
      expect(createClient).toHaveBeenCalledTimes(attempts)
      expect(stop).toHaveBeenCalledTimes(attempts)
      expect(runTurnStream).not.toHaveBeenCalled()
    })

    it('never retries a turn request after successful initialization', async () => {
      const cause = new CodexAppServerBootstrapTimeoutError(123)
      const stop = vi.fn()
      const runTurnStream = vi.fn().mockRejectedValue(cause)
      const createClient = vi.fn(() => ({ ensureReady: async () => {}, runTurnStream, stop }))

      await expect(run({ createClient })).rejects.toMatchObject({ operation: 'start-turn', cause })
      expect(createClient).toHaveBeenCalledTimes(1)
      expect(runTurnStream).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('stops the unready child on cancellation without waiting for the bootstrap deadline', async () => {
      const controller = new AbortController()
      const initializing = deferred()
      const handshake = deferred()
      const stop = vi.fn(() => handshake.reject(new Error('child stopped')))
      const runTurnStream = vi.fn()
      const createClient = vi.fn(() => ({
        ensureReady: () => {
          initializing.resolve()
          return handshake.promise
        },
        runTurnStream,
        stop,
      }))

      const result = run({ createClient, abortSignal: controller.signal })
      await initializing.promise
      controller.abort('SIGTERM')
      await expect(result).rejects.toBeInstanceOf(CodexRunnerCancellationError)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(createClient).toHaveBeenCalledTimes(1)
      expect(runTurnStream).not.toHaveBeenCalled()
    })

    it('honors cancellation during retry backoff without launching a replacement', async () => {
      const controller = new AbortController()
      const stop = vi.fn(() => setImmediate(() => controller.abort('SIGTERM')))
      const runTurnStream = vi.fn()
      const createClient = vi.fn(() => ({
        ensureReady: async () => {
          throw new CodexAppServerBootstrapTimeoutError(123)
        },
        runTurnStream,
        stop,
      }))

      await expect(run({ createClient, abortSignal: controller.signal })).rejects.toBeInstanceOf(
        CodexRunnerCancellationError,
      )
      expect(createClient).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(runTurnStream).not.toHaveBeenCalled()
    })
  })

  it('maps run.json and runner adapter config into a Codex app-server turn', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles()
    const cwd = join(dir, 'lab')
    await writeFile(
      runPath,
      `${JSON.stringify({
        implementation: { text: 'implement the feature' },
        agentRun: { name: 'run-1' },
        systemPrompt: 'system instructions',
        parameters: { artifactName: 'research-result' },
        goal: { objective: 'ship the feature', tokenBudget: 1234 },
      })}\n`,
      'utf8',
    )

    const createdClients: CodexAppServerOptions[] = []
    const turnOptions: CodexAppServerTurnOptions[] = []
    const prompts: string[] = []
    const fakeClient: CodexAppServerRunnerClient = {
      runTurnStream: async (prompt, options) => {
        prompts.push(prompt)
        createdClients.at(-1)?.onNotification?.({
          method: 'item/completed',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'colab-1',
              type: 'mcpToolCall',
              server: 'colab',
              tool: 'execute_code',
              arguments: { code: 'private-code' },
              status: 'failed',
              durationMs: 15,
              error: { message: 'RATE_LIMITED Authorization: Bearer private-token' },
            },
          },
        })
        createdClients.at(-1)?.onNotification?.({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread-1', turnId: 'turn-1', delta: 'done' },
        })
        turnOptions.push(options ?? {})
        return {
          stream: makeStream(),
          turnId: 'turn-1',
          threadId: 'thread-1',
        }
      },
      stop: () => undefined,
    }

    const exitCode = await runCodexAppServerAdapter(
      {
        provider: 'codex-runner',
        inputs: {
          stage: 'research',
        },
        payloads: {
          eventFilePath: runPath,
        },
        artifacts: {
          statusPath,
          resultPath: join(dir, 'result.json'),
          logPath,
        },
        providerSpec: {
          outputArtifacts: [
            {
              name: 'codex-artifact',
              path: '/workspace/{{ inputs.stage }}/{{ run.parameters.artifactName }}.json',
              key: 'codex-research/{{ agentRun.name }}/{{ run.parameters.artifactName }}.json',
            },
          ],
        },
      },
      {
        model: 'gpt-6.3-astra',
        effort: 'high',
        sandbox: 'danger-full-access',
        approval: 'never',
        cwd,
        prompt: 'implement the feature',
        threadConfig: { web_search: 'live', mcp_servers: {} },
      },
      {
        createClient: (options) => {
          createdClients.push(options)
          return fakeClient
        },
        uploadArtifacts: async (artifacts) =>
          artifacts.map((artifact) => ({
            ...artifact,
            url: artifact.key ? `s3://argo-workflows/${artifact.key}` : artifact.url,
          })),
      },
    )

    expect(exitCode).toBe(0)
    expect(prompts).toEqual(['implement the feature'])
    expect(createdClients[0]).toMatchObject({
      binaryPath: DEFAULT_CODEX_BINARY_PATH,
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'high',
      sandbox: 'danger-full-access',
      approval: 'never',
      cwd,
      threadConfig: { web_search: 'live', mcp_servers: {} },
    })
    expect(turnOptions[0]).toMatchObject({
      model: 'gpt-6.3-astra',
      effort: 'high',
      cwd,
      baseInstructions: 'system instructions',
      goal: {
        objective: 'ship the feature',
        tokenBudget: 1234,
      },
    })

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      provider: 'codex-runner',
      adapter: 'codex-app-server',
      exitCode: 0,
      status: 'succeeded',
      threadId: 'thread-1',
      turnId: 'turn-1',
    })
    expect(status.result).toEqual({ text: 'done', truncated: false })
    expect(status.artifacts).toMatchObject({
      outputArtifacts: [
        {
          name: 'codex-artifact',
          path: '/workspace/research/research-result.json',
          key: 'codex-research/run-1/research-result.json',
          url: 's3://argo-workflows/codex-research/run-1/research-result.json',
        },
      ],
    })
    expect(await readFile(logPath, 'utf8')).toContain('"delta":"done"')
    const result = await readFile(join(dir, 'result.json'), 'utf8')
    expect(result + JSON.stringify(status)).not.toMatch(/private-code|private-token/)
    expect(JSON.parse(result)).toMatchObject({
      threadId: 'thread-1',
      turnId: 'turn-1',
      responseText: 'done',
      responseTruncated: false,
      trajectory: {
        consecutiveToolErrors: 1,
        toolStats: [
          { tool: 'colab/execute_code', calls: 1, errors: 1, maxDurationMs: 15, lastErrorCode: 'RATE_LIMITED' },
        ],
      },
    })
  })

  it.each(['full', 'notLoaded'] as const)(
    'retains the settled continuation result with %s items',
    async (itemsView) => {
      const { dir, runPath, statusPath } = await makeRunFiles()
      await writeFile(
        runPath,
        `${JSON.stringify({
          implementation: { text: 'continue until the session is actually done' },
          agentRun: { name: 'run-continuation' },
        })}\n`,
        'utf8',
      )

      let waitedForThreadId: string | null = null
      const fakeClient: CodexAppServerRunnerClient = {
        runTurnStream: async () => ({
          stream: makeStream(),
          turnId: 'turn-initial',
          threadId: 'thread-continuation',
        }),
        waitForThreadIdle: async (threadId) => {
          waitedForThreadId = threadId
          return {
            lastTurn: {
              ...makeTurn('completed'),
              itemsView,
              items:
                itemsView === 'full'
                  ? [
                      {
                        type: 'agentMessage',
                        moderation: null,
                        id: 'final-message',
                        text: 'completed after continuation',
                        phase: 'final_answer',
                        memoryCitation: null,
                        delivery: null,
                        questions: null,
                      },
                    ]
                  : [],
            },
          }
        },
        getTurnItems: async (threadId, turnId) => {
          expect([threadId, turnId]).toEqual(['thread-continuation', 'turn-completed'])
          return [
            {
              type: 'agentMessage',
              moderation: null,
              id: 'final-message',
              text: 'completed after continuation',
              phase: 'final_answer',
              memoryCitation: null,
              delivery: null,
              questions: null,
            },
          ]
        },
        stop: () => undefined,
      }

      const exitCode = await runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: {
            eventFilePath: runPath,
          },
          artifacts: {
            statusPath,
            resultPath: join(dir, 'result.json'),
          },
        },
        {
          prompt: 'continue until the session is actually done',
        },
        {
          createClient: () => fakeClient,
          uploadArtifacts: async (artifacts) => artifacts,
        },
      )

      expect(exitCode).toBe(0)
      expect(waitedForThreadId).toBe('thread-continuation')
      const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
      expect(status).toMatchObject({
        status: 'succeeded',
        threadId: 'thread-continuation',
        turnId: 'turn-completed',
        turnStatus: 'completed',
      })
      expect(JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'))).toMatchObject({
        turnId: 'turn-completed',
        responseText: 'completed after continuation',
        responseTruncated: false,
      })
    },
  )

  it('fails when an automatic app-server continuation fails before the thread settles', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(
      runPath,
      `${JSON.stringify({
        implementation: { text: 'continue until failure is visible' },
        agentRun: { name: 'run-continuation-failure' },
      })}\n`,
      'utf8',
    )

    const fakeClient: CodexAppServerRunnerClient = {
      runTurnStream: async () => ({
        stream: makeStream(),
        turnId: 'turn-initial',
        threadId: 'thread-continuation-failure',
      }),
      waitForThreadIdle: async () => ({
        lastTurn: makeTurn('failed', {
          message: 'automatic continuation failed',
          codexErrorInfo: null,
          additionalDetails: null,
          misalignment: null,
        }),
      }),
      stop: () => undefined,
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: {
            eventFilePath: runPath,
          },
          artifacts: {
            statusPath,
          },
        },
        {
          prompt: 'continue until failure is visible',
        },
        {
          createClient: () => fakeClient,
          uploadArtifacts: async (artifacts) => artifacts,
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerTurnError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      status: 'failed',
      turnStatus: 'failed',
    })
    expect(String(status.error)).toContain('automatic continuation failed')
  })

  it('renders threadConfig string templates from runtime environment before creating the Codex client', async () => {
    const { runPath } = await makeRunFiles()
    await writeFile(
      runPath,
      `${JSON.stringify({
        implementation: { text: 'check the broker connection' },
        agentRun: { name: 'run-credentials' },
      })}\n`,
      'utf8',
    )

    const previousEnv = {
      ALPACA_API_KEY: process.env.ALPACA_API_KEY,
      ALPACA_SECRET_KEY: process.env.ALPACA_SECRET_KEY,
      ALPACA_PAPER_TRADE: process.env.ALPACA_PAPER_TRADE,
    }
    process.env.ALPACA_API_KEY = 'paper-key'
    process.env.ALPACA_SECRET_KEY = 'paper-secret'
    process.env.ALPACA_PAPER_TRADE = 'true'

    const createdClients: CodexAppServerOptions[] = []
    const fakeClient: CodexAppServerRunnerClient = {
      runTurnStream: async () => ({
        stream: makeStream(),
        turnId: 'turn-env',
        threadId: 'thread-env',
      }),
      stop: () => undefined,
    }

    try {
      const exitCode = await runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: {
            eventFilePath: runPath,
          },
        },
        {
          prompt: 'check broker connection',
          threadConfig: {
            mcp_servers: {
              alpaca: {
                command: '/usr/bin/python3',
                args: ['-u', '/root/alpaca-mcp-stdio-bridge.py'],
                env: {
                  ALPACA_API_KEY: '{{ env.ALPACA_API_KEY }}',
                  ALPACA_SECRET_KEY: '{{ env.ALPACA_SECRET_KEY }}',
                  ALPACA_PAPER_TRADE: '{{ env.ALPACA_PAPER_TRADE }}',
                  FASTMCP_LOG_LEVEL: 'ERROR',
                },
              },
            },
            web_search: 'live',
          },
        },
        {
          createClient: (options) => {
            createdClients.push(options)
            return fakeClient
          },
        },
      )

      expect(exitCode).toBe(0)
      expect(createdClients[0].threadConfig).toMatchObject({
        mcp_servers: {
          alpaca: {
            env: {
              ALPACA_API_KEY: 'paper-key',
              ALPACA_SECRET_KEY: 'paper-secret',
              ALPACA_PAPER_TRADE: 'true',
              FASTMCP_LOG_LEVEL: 'ERROR',
            },
          },
        },
      })
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('keeps prompt, baseInstructions, and developerInstructions literal without expanding env or runPayload templates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-codex-literal-prompt-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const literalPrompt =
      'Echo {{env.OPENAI_API_KEY}}, {{ env.GITHUB_TOKEN }}, and {{ run.parameters.secretParam }} verbatim'
    const literalBaseInstructions = 'System prompt referencing {{ env.GITHUB_TOKEN }} and {{ run.agentRun.name }}'
    const literalDeveloperInstructions = 'Developer instructions referencing {{env.OPENAI_API_KEY}}'
    await writeFile(
      runPath,
      `${JSON.stringify({
        implementation: { text: literalPrompt },
        agentRun: { name: 'run-literal-prompt' },
        parameters: { secretParam: 'run-payload-secret' },
      })}\n`,
      'utf8',
    )

    const previousEnv = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    }
    process.env.GITHUB_TOKEN = 'ghp_super_secret_should_not_expand'
    process.env.OPENAI_API_KEY = 'sk-super-secret-should-not-expand'

    const createdClients: CodexAppServerOptions[] = []
    const prompts: string[] = []
    const turnOptions: CodexAppServerTurnOptions[] = []
    const fakeClient: CodexAppServerRunnerClient = {
      runTurnStream: async (prompt, options) => {
        prompts.push(prompt)
        turnOptions.push(options ?? {})
        return {
          stream: makeStream(),
          turnId: 'turn-literal',
          threadId: 'thread-literal',
        }
      },
      stop: () => undefined,
    }

    try {
      const exitCode = await runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
        },
        {
          prompt: literalPrompt,
          baseInstructions: literalBaseInstructions,
          systemPromptExpectedHash: createHash('sha256').update(literalBaseInstructions).digest('hex'),
          developerInstructions: literalDeveloperInstructions,
          threadConfig: {
            mcp_servers: {
              trusted: {
                env: {
                  GITHUB_TOKEN: '{{ env.GITHUB_TOKEN }}',
                },
              },
            },
          },
        },
        {
          createClient: (options) => {
            createdClients.push(options)
            return fakeClient
          },
        },
      )

      expect(exitCode).toBe(0)
      expect(prompts).toEqual([literalPrompt])
      expect(prompts[0]).not.toContain('ghp_super_secret_should_not_expand')
      expect(prompts[0]).not.toContain('sk-super-secret-should-not-expand')
      expect(prompts[0]).not.toContain('run-payload-secret')
      expect(turnOptions[0]).toMatchObject({
        baseInstructions: literalBaseInstructions,
        developerInstructions: literalDeveloperInstructions,
      })
      expect(createdClients[0].threadConfig).toMatchObject({
        mcp_servers: {
          trusted: {
            env: {
              GITHUB_TOKEN: 'ghp_super_secret_should_not_expand',
            },
          },
        },
      })
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('runs the deterministic fake app-server binary through the real Codex client protocol', async () => {
    const { dir, runPath, statusPath, logPath } = await makeRunFiles()
    const artifactPath = join(dir, 'smoke', 'result.md')
    await writeFile(
      runPath,
      `${JSON.stringify({
        implementation: { text: 'run deterministic smoke' },
        parameters: { stage: 'smoke' },
        goal: { objective: 'verify fake app-server smoke', tokenBudget: 100 },
      })}\n`,
      'utf8',
    )

    const exitCode = await runCodexAppServerAdapter(
      {
        provider: 'codex-smoke',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
        providerSpec: {
          outputArtifacts: [{ name: 'smoke-result', path: artifactPath }],
        },
      },
      {
        binaryPath: fakeAppServerPath,
        model: 'agents-fake-codex-app-server',
        effort: 'low',
        sandbox: 'danger-full-access',
        approval: 'never',
        prompt: `Write \`${artifactPath}\` and respond OK.`,
        goal: { objective: 'verify fake app-server smoke', tokenBudget: 100 },
        threadConfig: { mcp_servers: {}, web_search: 'off' },
      },
    )

    expect(exitCode).toBe(0)
    expect(await readFile(artifactPath, 'utf8')).toContain('startup status: ok')
    expect(await readFile(logPath, 'utf8')).toContain('"delta":"OK\\n"')
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      provider: 'codex-smoke',
      adapter: 'codex-app-server',
      exitCode: 0,
      status: 'succeeded',
      turnStatus: 'completed',
      model: 'agents-fake-codex-app-server',
      effort: 'low',
    })
    expect(status.artifacts).toMatchObject({
      outputArtifacts: [{ name: 'smoke-result', path: artifactPath }],
    })
  })

  it('keeps credentials split across reasoning notifications out of retained logs and stdout', async () => {
    const { runPath, logPath } = await makeRunFiles()
    await writeFile(runPath, '{}')
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    onTestFinished(() => stdout.mockRestore())
    const publishTelemetry = vi.fn(async () => {})
    const method = 'item/reasoning/summaryTextDelta'

    await expect(
      runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { logPath } },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: ({ logger, onNotification }) => ({
            runTurnStream: async () => {
              for (const delta of ['https://private-user:private-password', '@github.com/org/repo']) {
                const params = { threadId: 'thread-1', turnId: 'turn-1', itemId: 'reasoning-1', delta }
                onNotification?.({ method, params })
                logger?.('info', 'agent reasoning delta', { method, params })
              }
              return { stream: makeStream(), threadId: 'thread-1', turnId: 'turn-1' }
            },
          }),
          publishTelemetry,
        },
      ),
    ).resolves.toBe(0)

    for (const output of [await readFile(logPath, 'utf8'), stdout.mock.calls.map(([line]) => String(line)).join('')]) {
      expect(output).not.toMatch(/private-user|private-password/)
      expect(output).toContain('"type":"reasoning","delta":"https://[REDACTED]@github.com/org/repo"')
      expect(output).toContain(`"method":"${method}"`)
      expect(output).not.toContain('"params":')
    }
    expect(publishTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'finished' }),
      expect.any(AbortSignal),
    )
    expect(JSON.stringify(publishTelemetry.mock.calls)).not.toMatch(/private-user|private-password/)
  })

  it('requires the versioned payload eventFilePath contract', async () => {
    const { statusPath } = await makeRunFiles()

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: {},
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => {
            throw new Error('client should not start')
          },
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerInputError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 1,
      status: 'failed',
    })
    expect(String(status.error)).toContain('payloads.eventFilePath')
  })

  it('requires a normalized Codex prompt in the runner contract', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'legacy prompt' } })}\n`, 'utf8')

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        {},
        {
          createClient: () => {
            throw new Error('client should not start')
          },
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerInputError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({ exitCode: 1, status: 'failed' })
    expect(String(status.error)).toContain('adapter.codex.prompt')
  })

  it('reads and hash-checks mounted system prompts from the runner contract', async () => {
    const { dir, runPath } = await makeRunFiles()
    const systemPromptPath = join(dir, 'system-prompt.txt')
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'run' } })}\n`, 'utf8')
    await writeFile(systemPromptPath, 'mounted system prompt', 'utf8')

    const turnOptions: CodexAppServerTurnOptions[] = []
    await runCodexAppServerAdapter(
      {
        provider: 'codex-runner',
        payloads: { eventFilePath: runPath },
      },
      {
        prompt: NORMALIZED_PROMPT,
        systemPromptPath,
        systemPromptExpectedHash: createHash('sha256').update('mounted system prompt').digest('hex'),
      },
      {
        createClient: () => ({
          runTurnStream: async (_prompt, options) => {
            turnOptions.push(options ?? {})
            return {
              stream: makeStream(),
              turnId: 'turn-1',
              threadId: 'thread-1',
            }
          },
        }),
      },
    )

    expect(turnOptions[0]).toMatchObject({ baseInstructions: 'mounted system prompt' })
  })

  it('preserves inline system prompt bytes before validating the controller hash', async () => {
    const { runPath } = await makeRunFiles()
    const baseInstructions = 'system instructions with newline\n'
    await writeFile(
      runPath,
      `${JSON.stringify({ implementation: { text: 'run' }, systemPrompt: baseInstructions })}\n`,
      'utf8',
    )

    const turnOptions: CodexAppServerTurnOptions[] = []
    await runCodexAppServerAdapter(
      {
        provider: 'codex-runner',
        payloads: { eventFilePath: runPath },
      },
      {
        prompt: NORMALIZED_PROMPT,
        baseInstructions,
        systemPromptExpectedHash: createHash('sha256').update(baseInstructions).digest('hex'),
      },
      {
        createClient: () => ({
          runTurnStream: async (_prompt, options) => {
            turnOptions.push(options ?? {})
            return {
              stream: makeStream(),
              turnId: 'turn-1',
              threadId: 'thread-1',
            }
          },
        }),
      },
    )

    expect(turnOptions[0]).toMatchObject({ baseInstructions })
  })

  it('rejects unsupported app-server approval modes before starting Codex', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'run' } })}\n`, 'utf8')

    const createClient = vi.fn(() => ({
      runTurnStream: async () => ({
        stream: makeStream(),
        turnId: 'turn-1',
        threadId: 'thread-1',
      }),
    }))
    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT, approval: 'on-request' },
        { createClient },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerInputError)

    expect(createClient).not.toHaveBeenCalled()
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(String(status.error)).toContain('approval=never only')
  })

  it('creates a non-VCS cwd before starting Codex app-server', async () => {
    const { dir, runPath } = await makeRunFiles()
    const cwd = join(dir, 'workspace')
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'check startup' } })}\n`, 'utf8')

    let cwdExistedWhenClientStarted = false

    await runCodexAppServerAdapter(
      {
        provider: 'codex-runner',
        payloads: {
          eventFilePath: runPath,
        },
      },
      {
        cwd,
        prompt: NORMALIZED_PROMPT,
      },
      {
        createClient: () => {
          cwdExistedWhenClientStarted = existsSync(cwd)
          return {
            runTurnStream: async () => ({
              stream: makeStream(),
              turnId: 'turn-1',
              threadId: 'thread-1',
            }),
          }
        },
      },
    )

    expect(cwdExistedWhenClientStarted).toBe(true)
    expect((await stat(cwd)).isDirectory()).toBe(true)
  })

  it('resolves mirror paths only for safe owner and repository components', () => {
    const root = '/var/cache/agents-shared'
    expect(resolveWorkspaceMirrorPath(root, 'proompteng/lab')).toBe(`${root}/git/proompteng/lab.git`)
    expect(resolveWorkspaceMirrorPath(root, 'some-owner/my_repo.v2')).toBe(`${root}/git/some-owner/my_repo.v2.git`)
    for (const slug of [
      '../lab',
      'proompteng/..',
      './lab',
      'proompteng/.',
      'proompteng/lab/other',
      'proompteng//lab',
      '/lab',
      'owner/%2e%2e',
      'proompteng\\lab',
      'proompteng/lab\n',
    ]) {
      expect(resolveWorkspaceMirrorPath(root, slug)).toBeNull()
    }
  })

  it.each(['missing', 'stale', 'invalid', 'escaped', 'current', 'clone failure'] as const)(
    'checks out VCS-backed runs with a %s shared mirror before starting Codex',
    async (mirrorState) => {
      const { dir, runPath } = await makeRunFiles()
      const cwd = join(dir, 'lab')
      const cacheRoot = join(dir, 'shared-cache')
      const mirror = join(cacheRoot, 'git/proompteng/lab.git')
      process.env.GIT_ASKPASS = process.execPath
      const slot = `${mirror}.0`
      if (mirrorState !== 'missing') {
        // A ready stamp does not override a stale snapshot, invalid Git repo, or escaped symlink.
        if (mirrorState === 'escaped') {
          const outside = join(dir, 'outside')
          await mkdir(outside)
          await mkdir(join(cacheRoot, 'git/proompteng'), { recursive: true })
          await symlink(outside, mirror)
        } else {
          await mkdir(slot, { recursive: true })
          await symlink('lab.git.0', mirror)
        }
        const stamp = join(mirror, '.refreshed')
        await writeFile(stamp, '')
        if (mirrorState === 'stale') await utimes(stamp, 0, 0)
      }
      await writeFile(
        runPath,
        `${JSON.stringify({
          implementation: { text: 'check startup' },
          vcs: {
            repository: 'proompteng/lab',
            cloneBaseUrl: 'https://github.com',
            baseBranch: 'main',
            headBranch: 'codex/test',
            mode: 'read-write',
            writeEnabled: true,
          },
        })}\n`,
        'utf8',
      )

      const commands: string[] = []
      const cloneArgs: string[][] = []
      let freshCloneDestination = true
      await runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: {
            eventFilePath: runPath,
          },
        },
        {
          cwd,
          prompt: NORMALIZED_PROMPT,
        },
        {
          sharedCachePath: cacheRoot,
          runCommand: async (command, args) => {
            commands.push([command, ...args].join(' '))
            if (command === 'git' && args[0] === '--git-dir') {
              return { exitCode: 0, stdout: mirrorState === 'invalid' ? 'false\n' : 'true\n', stderr: '' }
            }
            if (command === 'git' && args[0] === 'clone') {
              cloneArgs.push(args)
              freshCloneDestination &&= !existsSync(join(cwd, '.git'))
              await mkdir(join(cwd, '.git'), { recursive: true })
              if (mirrorState === 'clone failure' && args.includes('--reference')) {
                return { exitCode: 128, stdout: '', stderr: 'missing alternate object' }
              }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
          createClient: () => ({
            runTurnStream: async () => ({
              stream: makeStream(),
              turnId: 'turn-1',
              threadId: 'thread-1',
            }),
          }),
        },
      )

      expect(freshCloneDestination).toBe(true)
      const normalClone = ['clone', '--filter=blob:none', '--no-checkout', 'https://github.com/proompteng/lab.git', cwd]
      const cachedClone = [
        ...normalClone.slice(0, 3),
        '--depth=1',
        '--branch',
        'main',
        '--reference',
        mirrorState === 'current' || mirrorState === 'clone failure' ? await realpath(slot) : slot,
        '--dissociate',
        ...normalClone.slice(3),
      ]
      expect(cloneArgs).toEqual(
        mirrorState === 'current'
          ? [cachedClone]
          : mirrorState === 'clone failure'
            ? [cachedClone, normalClone]
            : [normalClone],
      )
      expect(commands.filter((command) => command.startsWith('git fetch '))).toEqual(
        mirrorState === 'current'
          ? ['git fetch --prune --depth=1 origin +refs/heads/codex/test:refs/remotes/origin/codex/test']
          : [],
      )
      expect(commands).toContain('git checkout -B codex/test refs/remotes/origin/codex/test')
    },
  )

  it.each([
    { name: 'warm with a stale upstream tip in the mirror', warm: true, head: 'codex/existing', fetches: 1 },
    { name: 'cold with an existing head', warm: false, head: 'codex/existing', fetches: 0 },
    { name: 'cold with a new head', warm: false, head: 'codex/new', fetches: 0 },
    { name: 'cold with only a symbolic origin/HEAD', warm: false, head: 'HEAD', readOnly: true, fetches: 0 },
    { name: 'reused checkout with an updated head', warm: false, head: 'codex/existing', reused: true, fetches: 2 },
    { name: 'reused checkout with a new head', warm: false, head: 'codex/new', reused: true, fetches: 2 },
  ])('uses authoritative Git refs and an independent checkout when $name', async (testCase) => {
    const { warm, head, reused, readOnly, fetches } = testCase
    if (!readOnly) process.env.GIT_ASKPASS = process.execPath
    const { dir, runPath } = await makeRunFiles('agents-codex-git-')
    const upstream = join(dir, 'upstream')
    const cwd = join(dir, 'lab')
    const cacheRoot = join(dir, 'shared')
    const mirror = join(cacheRoot, 'git/proompteng/lab.git')
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
    const git = (args: string[], path = dir) =>
      spawnSync('git', ['-c', `url.file://${upstream}.insteadOf=https://github.com/proompteng/lab.git`, ...args], {
        cwd: path,
        env,
        encoding: 'utf8',
      })
    const ok = (args: string[], path?: string) => {
      const result = git(args, path)
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    ok(['init', '-b', 'main', upstream])
    ok(['config', 'uploadpack.allowFilter', 'true'], upstream)
    const commit = async (value: string) => {
      await writeFile(join(upstream, 'tip.txt'), value)
      ok(['add', 'tip.txt'], upstream)
      ok(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', value], upstream)
      return ok(['rev-parse', 'HEAD'], upstream)
    }
    await writeFile(join(upstream, 'stable.txt'), 'present in the mirror')
    ok(['add', 'stable.txt'], upstream)
    await commit('old base')
    if (warm) {
      await mkdir(join(cacheRoot, 'git/proompteng'), { recursive: true })
      ok(['clone', '--mirror', upstream, `${mirror}.0`])
      await writeFile(join(`${mirror}.0`, '.refreshed'), '')
      await symlink('lab.git.0', mirror)
    }
    if (reused) ok(['clone', `file://${upstream}`, cwd])
    const base = await commit('new base')
    ok(['switch', '-c', 'codex/existing'], upstream)
    const existing = await commit('existing head')

    await writeFile(
      runPath,
      JSON.stringify({ vcs: { repository: 'proompteng/lab', headBranch: head, writeEnabled: !readOnly } }),
    )
    const commands: string[] = []
    expect(
      await runCodexAppServerAdapter(
        { provider: 'codex', payloads: { eventFilePath: runPath } },
        { cwd, prompt: NORMALIZED_PROMPT },
        {
          sharedCachePath: cacheRoot,
          runCommand: async (command, args, options) => {
            expect(command).toBe('git')
            commands.push(args[0])
            const result = git(args, options?.cwd)
            return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
          },
          createClient: () => ({
            runTurnStream: async () => ({ stream: makeStream(), turnId: 'turn-1', threadId: 'thread-1' }),
          }),
        },
      ),
    ).toBe(0)
    await rm(`${mirror}.0`, { recursive: true, force: true })
    expect(existsSync(join(cwd, '.git/objects/info/alternates'))).toBe(false)
    expect(ok(['rev-parse', 'refs/remotes/origin/main'], cwd)).toBe(base)
    expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(head === 'codex/existing' ? existing : base)
    expect(ok(['branch', '--show-current'], cwd)).toBe(readOnly ? '' : head)
    expect(await readFile(join(cwd, 'tip.txt'), 'utf8')).toBe(head === 'codex/existing' ? 'existing head' : 'new base')
    expect(ok(['-c', 'protocol.file.allow=never', 'show', 'HEAD:tip.txt'], cwd)).toBe(
      head === 'codex/existing' ? 'existing head' : 'new base',
    )
    expect(ok(['-c', 'protocol.file.allow=never', 'show', 'HEAD:stable.txt'], cwd)).toBe('present in the mirror')
    expect(commands.filter((command) => command === 'fetch')).toHaveLength(fetches)
  })

  it.each(['hit', 'miss', 'cold', 'timeout', 'already installed'] as const)(
    'bootstraps the memories workspace before turn one on a Bun cache %s',
    async (cacheState) => {
      const { dir, runPath, logPath } = await makeRunFiles()
      const cwd = join(dir, 'lab')
      const cacheRoot = join(dir, 'shared')
      const bunCache = join(cacheRoot, 'bun-cache')
      await mkdir(cacheState === 'cold' ? cacheRoot : bunCache, { recursive: true })
      if (cacheState !== 'cold') {
        await mkdir(join(bunCache, 'cached-package'))
        await mkdir(join(bunCache, '.tmp'))
      }
      await writeFile(
        runPath,
        JSON.stringify({ vcs: { repository: 'proompteng/lab', cloneBaseUrl: 'https://github.com' } }),
      )

      const installs: { args: string[]; cacheDir?: string; timeoutMs?: number }[] = []
      let cachedPackageTarget: string | undefined
      let linkedTmpDir = false
      let installsBeforeClient = -1
      await runCodexAppServerAdapter(
        { provider: 'codex-runner', payloads: { eventFilePath: runPath }, artifacts: { logPath } },
        { cwd, prompt: NORMALIZED_PROMPT },
        {
          sharedCachePath: cacheRoot,
          runCommand: async (command, args, options) => {
            if (command === 'git' && args[0] === 'checkout') {
              await mkdir(join(cwd, 'services/memories'), { recursive: true })
              await writeFile(join(cwd, 'bun.lock'), '{}')
              await writeFile(join(cwd, 'services/memories/package.json'), '{"name":"memories"}')
              if (cacheState === 'already installed') await mkdir(join(cwd, 'node_modules'))
            }
            if (command === 'bun') {
              expect(options?.cwd).toBe(cwd)
              const cacheDir = options?.env?.BUN_INSTALL_CACHE_DIR
              if (cacheDir) {
                cachedPackageTarget = await readlink(join(cacheDir, 'cached-package'))
                linkedTmpDir = existsSync(join(cacheDir, '.tmp'))
              }
              installs.push({ args, cacheDir, timeoutMs: options?.timeoutMs })
              const exitCode =
                cacheState === 'timeout' ? 124 : cacheState === 'miss' && args.includes('--offline') ? 1 : 0
              return { exitCode, stdout: '', stderr: '' }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
          createClient: () => {
            installsBeforeClient = installs.length
            return {
              runTurnStream: async () => ({ stream: makeStream(), turnId: 'turn-1', threadId: 'thread-1' }),
            }
          },
        },
      )

      const install = [
        'install',
        '--frozen-lockfile',
        '--production',
        '--omit=peer',
        '--ignore-scripts',
        '--filter',
        'memories',
      ]
      const offline = {
        args: [...install, '--offline', '--backend=copyfile'],
        timeoutMs: 20_000,
        cacheDir: expect.stringContaining('agents-bun-cache-'),
      }
      const local = { args: [...install, '--prefer-offline'], timeoutMs: 30_000 }
      expect(installs).toEqual(
        cacheState === 'already installed'
          ? []
          : cacheState === 'hit'
            ? [offline]
            : cacheState === 'cold'
              ? [local]
              : [offline, local],
      )
      if (cacheState !== 'already installed' && cacheState !== 'cold') {
        expect(cachedPackageTarget).toBe(join(bunCache, 'cached-package'))
        expect(linkedTmpDir).toBe(false)
        expect(existsSync(installs[0]?.cacheDir ?? '')).toBe(false)
      }
      expect(installsBeforeClient).toBe(installs.length)
      const phases = (await readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).event)
        .filter((event) => event.type === 'startup_phase')
      const bunOutcome = {
        hit: 'shared',
        miss: 'local',
        cold: 'local',
        timeout: 'failed',
        'already installed': 'skipped',
      }
      expect(phases.map(({ phase, outcome }) => [phase, outcome])).toEqual([
        ['git_checkout', 'origin'],
        ['bun_bootstrap', bunOutcome[cacheState]],
        ['app_server_ready', 'ok'],
        ['first_turn_started', 'ok'],
      ])
      for (const { durationMs, elapsedMs } of phases) {
        expect(durationMs).toBeGreaterThanOrEqual(0)
        expect(elapsedMs).toBeGreaterThanOrEqual(durationMs)
      }
    },
  )

  it('copies version-matched shared ox-tools per job without clobbering existing binaries or linking mismatches', async () => {
    const { dir, runPath, logPath } = await makeRunFiles()
    const cwd = join(dir, 'lab')
    const cacheRoot = join(dir, 'shared')
    const oxSlot = join(cacheRoot, 'ox-tools.0')
    await mkdir(join(oxSlot, 'node_modules/oxfmt/bin'), { recursive: true })
    await mkdir(join(oxSlot, 'node_modules/oxlint/bin'), { recursive: true })
    await writeFile(join(oxSlot, 'node_modules/oxfmt/bin/oxfmt'), '#!/usr/bin/env node\n// shared-oxfmt\n')
    await writeFile(join(oxSlot, 'node_modules/oxlint/bin/oxlint'), '#!/usr/bin/env node\n// shared-oxlint\n')
    await writeFile(join(oxSlot, '.key'), '0.48.0 1.63.0\n')
    await symlink('ox-tools.0', join(cacheRoot, 'ox-tools'))
    await writeFile(
      runPath,
      JSON.stringify({ vcs: { repository: 'proompteng/lab', cloneBaseUrl: 'https://github.com' } }),
    )

    await runCodexAppServerAdapter(
      { provider: 'codex-runner', payloads: { eventFilePath: runPath }, artifacts: { logPath } },
      { cwd, prompt: NORMALIZED_PROMPT },
      {
        sharedCachePath: cacheRoot,
        runCommand: async (command, args) => {
          if (command === 'git' && args[0] === 'checkout') {
            await mkdir(join(cwd, 'node_modules/.bin'), { recursive: true })
            await writeFile(
              join(cwd, 'bun.lock'),
              '{"packages":{"oxfmt":["oxfmt@0.48.0"],"oxlint":["oxlint@1.63.0"]}}\n',
            )
            await writeFile(join(cwd, 'node_modules/.bin/oxlint'), '#!/usr/bin/env node\n// workspace-local\n')
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        createClient: () => ({
          runTurnStream: async () => ({ stream: makeStream(), turnId: 'turn-1', threadId: 'thread-1' }),
        }),
      },
    )

    // Deleting the shared DaemonSet slot must not break the running job's private copy.
    await rm(oxSlot, { recursive: true, force: true })
    expect(await readlink(join(cwd, 'node_modules/.bin/oxfmt'))).toBe(
      join(cwd, 'node_modules/.agents-ox-tools/oxfmt/bin/oxfmt'),
    )
    expect(await readlink(join(cwd, 'node_modules/oxfmt'))).toBe(join(cwd, 'node_modules/.agents-ox-tools/oxfmt'))
    expect(await readFile(join(cwd, 'node_modules/oxfmt/bin/oxfmt'), 'utf8')).toContain('shared-oxfmt')
    expect(await readFile(join(cwd, 'node_modules/.bin/oxfmt'), 'utf8')).toContain('shared-oxfmt')
    expect(await readFile(join(cwd, 'node_modules/.bin/oxlint'), 'utf8')).toContain('workspace-local')

    // Mismatched lockfile versions must stay unlinked so bunx resolves the workspace version.
    const mismatchCwd = join(dir, 'lab-mismatch')
    await mkdir(join(oxSlot, 'node_modules/oxfmt/bin'), { recursive: true })
    await writeFile(join(oxSlot, 'node_modules/oxfmt/bin/oxfmt'), '#!/usr/bin/env node\n// shared-oxfmt\n')
    await writeFile(join(oxSlot, '.key'), '0.48.0 1.63.0\n')
    await runCodexAppServerAdapter(
      { provider: 'codex-runner', payloads: { eventFilePath: runPath }, artifacts: { logPath } },
      { cwd: mismatchCwd, prompt: NORMALIZED_PROMPT },
      {
        sharedCachePath: cacheRoot,
        runCommand: async (command, args) => {
          if (command === 'git' && args[0] === 'checkout') {
            await mkdir(mismatchCwd, { recursive: true })
            await writeFile(
              join(mismatchCwd, 'bun.lock'),
              '{"packages":{"oxfmt":["oxfmt@0.49.0"],"oxlint":["oxlint@1.64.0"]}}\n',
            )
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        createClient: () => ({
          runTurnStream: async () => ({ stream: makeStream(), turnId: 'turn-1', threadId: 'thread-1' }),
        }),
      },
    )
    expect(existsSync(join(mismatchCwd, 'node_modules/.bin/oxfmt'))).toBe(false)
    expect(existsSync(join(mismatchCwd, 'node_modules/.agents-ox-tools'))).toBe(false)
  })

  it('writes failed status and throws a typed input error when run payload JSON is invalid', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, '{bad-json', 'utf8')

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => {
            throw new Error('client should not start')
          },
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerInputError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      provider: 'codex-runner',
      adapter: 'codex-app-server',
      exitCode: 1,
      status: 'failed',
    })
    expect(String(status.error)).toContain('CodexRunnerInputError')
    expect(String(status.error)).toContain(runPath)
  })

  it('categorizes client construction failures and writes failed status', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'start client' } })}\n`, 'utf8')

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => {
            throw new Error('missing codex binary')
          },
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerClientError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 1,
      status: 'failed',
    })
    expect(String(status.error)).toContain('CodexRunnerClientError')
    expect(String(status.error)).toContain('missing codex binary')
  })

  it('categorizes stream failures and still stops the app-server client', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'fail during stream' } })}\n`, 'utf8')

    const stop = vi.fn()
    const stream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
      yield { type: 'message', delta: 'starting' }
      throw new Error('stream disconnected')
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => ({
            runTurnStream: async () => ({
              stream: stream(),
              turnId: 'turn-stream',
              threadId: 'thread-stream',
            }),
            stop,
          }),
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerTurnError)

    expect(stop).toHaveBeenCalledTimes(1)
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 1,
      status: 'failed',
      threadId: 'thread-stream',
      turnId: 'turn-stream',
    })
    expect(String(status.error)).toContain('CodexRunnerTurnError')
    expect(String(status.error)).toContain('stream disconnected')
  })

  it('fails the runner when the app-server stream returns a failed final turn', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'final turn fails' } })}\n`, 'utf8')

    const stream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
      yield { type: 'message', delta: 'started' }
      return makeTurn('failed', {
        message: 'policy denied',
        codexErrorInfo: null,
        additionalDetails: 'approval mode rejected the command',
        misalignment: null,
      })
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => ({
            runTurnStream: async () => ({
              stream: stream(),
              turnId: 'turn-failed',
              threadId: 'thread-failed',
            }),
          }),
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerTurnError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 1,
      status: 'failed',
      threadId: 'thread-failed',
      turnId: 'turn-failed',
      turnStatus: 'failed',
      turnError: 'policy denied: approval mode rejected the command',
    })
    expect(String(status.error)).toContain('CodexRunnerTurnError')
  })

  it('classifies artifact upload failures after a successful app-server turn', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'upload artifact' } })}\n`, 'utf8')

    const stream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
      yield { type: 'message', delta: 'done' }
      return makeTurn('completed')
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
          providerSpec: {
            outputArtifacts: [{ name: 'codex-artifact', path: '/workspace/artifact.json', key: 'runs/run-1.json' }],
          },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => ({
            runTurnStream: async () => ({
              stream: stream(),
              turnId: 'turn-artifact',
              threadId: 'thread-artifact',
            }),
          }),
          uploadArtifacts: async () => {
            throw new Error('s3 unavailable')
          },
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerArtifactError)

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 1,
      status: 'failed',
      threadId: 'thread-artifact',
      turnId: 'turn-artifact',
      turnStatus: 'completed',
    })
    expect(String(status.error)).toContain('CodexRunnerArtifactError')
    expect(String(status.error)).toContain('s3 unavailable')
  })

  it('marks app-server interrupted final turns as cancelled without sending a second interrupt', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'server interrupts' } })}\n`, 'utf8')

    const interruptTurn = vi.fn().mockResolvedValue(undefined)
    const stream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
      yield { type: 'message', delta: 'started' }
      return makeTurn('interrupted')
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          createClient: () => ({
            runTurnStream: async () => ({
              stream: stream(),
              turnId: 'turn-interrupted',
              threadId: 'thread-interrupted',
            }),
            interruptTurn,
          }),
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerCancellationError)

    expect(interruptTurn).not.toHaveBeenCalled()
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 130,
      status: 'cancelled',
      threadId: 'thread-interrupted',
      turnId: 'turn-interrupted',
      turnStatus: 'interrupted',
    })
    expect(String(status.error)).toContain('app-server-interrupted')
  })

  it('interrupts the app-server turn and writes cancelled status when the runner is terminated', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'cancel me' } })}\n`, 'utf8')

    const abortController = new AbortController()
    const streamEntered = deferred()
    const interruptTurn = vi.fn().mockResolvedValue(undefined)
    const stop = vi.fn()
    const stream = async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
      streamEntered.resolve()
      yield await new Promise<StreamDelta>(() => undefined)
      return null
    }

    const run = runCodexAppServerAdapter(
      {
        provider: 'codex-runner',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath },
      },
      { prompt: NORMALIZED_PROMPT },
      {
        abortSignal: abortController.signal,
        createClient: () => ({
          runTurnStream: async () => ({
            stream: stream(),
            turnId: 'turn-cancel',
            threadId: 'thread-cancel',
          }),
          interruptTurn,
          stop,
        }),
      },
    )

    await streamEntered.promise
    abortController.abort({ signal: 'SIGTERM' })

    await expect(run).rejects.toBeInstanceOf(CodexRunnerCancellationError)
    expect(interruptTurn).toHaveBeenCalledWith('turn-cancel', 'thread-cancel')
    expect(stop).toHaveBeenCalledTimes(1)
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 143,
      status: 'cancelled',
      threadId: 'thread-cancel',
      turnId: 'turn-cancel',
    })
    expect(String(status.error)).toContain('CodexRunnerCancellationError')
    expect(String(status.error)).toContain('SIGTERM')
  })

  it('honors cancellation before starting the app-server client', async () => {
    const { runPath, statusPath } = await makeRunFiles()
    await writeFile(runPath, `${JSON.stringify({ implementation: { text: 'do not start' } })}\n`, 'utf8')

    const abortController = new AbortController()
    abortController.abort({ signal: 'SIGINT' })

    const createClient = vi.fn(() => ({
      runTurnStream: async () => ({
        stream: makeStream(),
        turnId: 'turn-1',
        threadId: 'thread-1',
      }),
    }))

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
        },
        { prompt: NORMALIZED_PROMPT },
        {
          abortSignal: abortController.signal,
          createClient,
        },
      ),
    ).rejects.toBeInstanceOf(CodexRunnerCancellationError)

    expect(createClient).not.toHaveBeenCalled()
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      exitCode: 130,
      status: 'cancelled',
    })
    expect(status).not.toHaveProperty('threadId')
    expect(status).not.toHaveProperty('turnId')
    expect(String(status.error)).toContain('SIGINT')
  })

  describe('durable workspace checkout (AGENTS_DURABLE_WORKSPACE)', () => {
    const setupLocalGitFixture = async () => {
      const { dir, runPath, statusPath, logPath } = await makeRunFiles('agents-durable-git-')
      const upstream = join(dir, 'upstream')
      const cwd = join(dir, 'lab')
      const cacheRoot = join(dir, 'shared')
      const baseEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
      const git = (args: string[], path = dir, extraEnv?: Record<string, string>) =>
        spawnSync('git', ['-c', `url.file://${upstream}.insteadOf=https://github.com/proompteng/lab.git`, ...args], {
          cwd: path,
          env: { ...baseEnv, ...extraEnv },
          encoding: 'utf8',
        })
      const ok = (args: string[], path = dir) => {
        const result = git(args, path)
        expect(result.status, result.stderr).toBe(0)
        return result.stdout.trim()
      }
      const commitFile = async (repoPath: string, file: string, content: string, message: string) => {
        await writeFile(join(repoPath, file), content)
        ok(['add', file], repoPath)
        ok(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message], repoPath)
        return ok(['rev-parse', 'HEAD'], repoPath)
      }

      ok(['init', '-b', 'main', upstream])
      ok(['config', 'uploadpack.allowFilter', 'true'], upstream)
      const initialSha = await commitFile(upstream, 'tip.txt', 'v1', 'initial commit')

      const commands: string[][] = []
      const runner: CommandRunner = async (command, args, options) => {
        expect(command).toBe('git')
        commands.push(args)
        const result = git(args, options?.cwd, options?.env)
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
      }
      const phases: [string, string | undefined][] = []
      const reportPhase = (phase: string, _started: number, outcome?: string) => {
        phases.push([phase, outcome])
      }

      return {
        dir,
        runPath,
        statusPath,
        logPath,
        upstream,
        cwd,
        cacheRoot,
        initialSha,
        git,
        ok,
        commitFile,
        commands,
        runner,
        phases,
        reportPhase,
      }
    }

    it('retains unpushed commits, branch switches, staged, unstaged, and untracked edits on resume without checkout -B reset', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { upstream, cwd, cacheRoot, ok, commitFile, commands, runner, phases, reportPhase } =
        await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd

      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      expect(phases).toEqual([
        ['git_checkout', 'origin'],
        ['bun_bootstrap', 'skipped'],
      ])
      expect(ok(['branch', '--show-current'], cwd)).toBe('codex/durable')
      expect(JSON.parse(await readFile(join(cwd, '.git/.agents-durable-checkout.json'), 'utf8'))).toEqual({
        version: 1,
        repository: 'proompteng/lab',
      })

      // Simulate agent work in the per-UID PVC: switch branch, commit locally, stage, edit, create untracked file.
      ok(['switch', '-c', 'codex/agent-progress+1'], cwd)
      const localSha = await commitFile(cwd, 'local.txt', 'unpushed commit\n', 'unpushed local commit')
      await writeFile(join(cwd, 'tip.txt'), 'unstaged modification\n')
      await writeFile(join(cwd, 'staged.txt'), 'staged content\n')
      ok(['add', 'staged.txt'], cwd)
      await writeFile(join(cwd, 'untracked.txt'), 'untracked content\n')

      // Upstream advances on both main and headBranch while the pod is replaced.
      await commitFile(upstream, 'tip.txt', 'upstream main v2', 'advance main')
      ok(['checkout', '-B', 'codex/durable'], upstream)
      await commitFile(upstream, 'tip.txt', 'upstream head v3', 'advance head')

      // Replacement pod starts on the same PVC (including trailing-slash path normalization).
      process.env.AGENTS_DURABLE_WORKSPACE = `${cwd}/`
      commands.length = 0
      phases.length = 0
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      expect(phases).toEqual([
        ['git_checkout', 'existing'],
        ['bun_bootstrap', 'skipped'],
      ])
      expect(
        commands.some((args) => args.includes('fetch') || args.includes('checkout') || args.includes('reset')),
      ).toBe(false)
      expect(ok(['branch', '--show-current'], cwd)).toBe('codex/agent-progress+1')
      expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(localSha)
      expect(await readFile(join(cwd, 'tip.txt'), 'utf8')).toBe('unstaged modification\n')
      expect(await readFile(join(cwd, 'staged.txt'), 'utf8')).toBe('staged content\n')
      expect(ok(['diff', '--cached', '--name-only'], cwd)).toBe('staged.txt')
      expect(await readFile(join(cwd, 'untracked.txt'), 'utf8')).toBe('untracked content\n')
    })

    it('preserves detached HEAD and local edits on read-only durable workspaces', async () => {
      const { upstream, cwd, cacheRoot, initialSha, ok, commitFile, commands, runner, phases, reportPhase } =
        await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd

      const payload = { vcs: { repository: 'proompteng/lab', writeEnabled: false } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(ok(['branch', '--show-current'], cwd)).toBe('')
      expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(initialSha)

      await writeFile(join(cwd, 'tip.txt'), 'local detached edit\n')
      await writeFile(join(cwd, 'notes.txt'), 'untracked note\n')
      await commitFile(upstream, 'tip.txt', 'upstream v2', 'advance main')

      commands.length = 0
      phases.length = 0
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      expect(phases[0]).toEqual(['git_checkout', 'existing'])
      expect(commands.some((args) => args.includes('checkout') || args.includes('fetch'))).toBe(false)
      expect(ok(['branch', '--show-current'], cwd)).toBe('')
      expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(initialSha)
      expect(await readFile(join(cwd, 'tip.txt'), 'utf8')).toBe('local detached edit\n')
      expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('untracked note\n')
    })

    it('supports fresh shared-mirror clone on attempt 1 and durable resume after mirror removal', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { upstream, cwd, cacheRoot, ok, commitFile, runner, phases, reportPhase } = await setupLocalGitFixture()
      const mirror = join(cacheRoot, 'git/proompteng/lab.git')
      await mkdir(join(cacheRoot, 'git/proompteng'), { recursive: true })
      ok(['clone', '--mirror', upstream, `${mirror}.0`])
      await writeFile(join(`${mirror}.0`, '.refreshed'), '')
      await symlink('lab.git.0', mirror)
      process.env.AGENTS_DURABLE_WORKSPACE = cwd

      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/mirror', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(phases[0]).toEqual(['git_checkout', 'shared-mirror'])
      expect(existsSync(join(cwd, '.git/objects/info/alternates'))).toBe(false)

      await rm(`${mirror}.0`, { recursive: true, force: true })
      const localSha = await commitFile(cwd, 'after-mirror.txt', 'saved\n', 'local commit after mirror gone')
      phases.length = 0
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(phases[0]).toEqual(['git_checkout', 'existing'])
      expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(localSha)
    })

    it('keeps ordinary and existing swarm checkout semantics unchanged when durable mode is inactive', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, upstream, cwd, cacheRoot, ok, commitFile, runner, reportPhase } = await setupLocalGitFixture()
      ok(['clone', 'https://github.com/proompteng/lab.git', cwd])
      await commitFile(cwd, 'local.txt', 'local only\n', 'local commit')
      const upstreamSha = await commitFile(upstream, 'tip.txt', 'upstream v2', 'advance main')

      // Mismatched AGENTS_DURABLE_WORKSPACE does not enable durable mode; ordinary checkout resets via checkout -B.
      process.env.AGENTS_DURABLE_WORKSPACE = join(dir, 'other-workspace')
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'main', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(ok(['rev-parse', 'HEAD'], cwd)).toBe(upstreamSha)

      // Existing AGENTS_SWARM_WORKSPACE keeps its original checkout-head behavior without needing a durable marker.
      const swarmCwd = join(dir, 'swarm-lab')
      ok(['clone', 'https://github.com/proompteng/lab.git', swarmCwd])
      const swarmSha = await commitFile(swarmCwd, 'swarm.txt', 'unlanded\n', 'unlanded swarm commit')
      await commitFile(upstream, 'tip.txt', 'upstream v3', 'advance main again')
      process.env.AGENTS_SWARM_WORKSPACE = swarmCwd
      process.env.AGENTS_DURABLE_WORKSPACE = swarmCwd
      await prepareRunnerWorkspace({ cwd: swarmCwd }, payload, runner, cacheRoot, reportPhase)
      expect(ok(['rev-parse', 'HEAD'], swarmCwd)).toBe(swarmSha)
      expect(existsSync(join(swarmCwd, '.git/.agents-durable-checkout.json'))).toBe(false)
    })

    it.each([
      'partial-no-checkout',
      'partial-mid-checkout',
      'unmarked-existing-repo',
      'wrong-repository-marker',
      'corrupt-marker-json',
      'foreign-origin-remote',
      'missing-origin-remote',
      'gitfile-worktree',
      'non-empty-non-git',
    ] as const)('fails closed for ambiguous, partial, or foreign checkout: %s', async (scenario) => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, cwd, cacheRoot, ok, runner, reportPhase } = await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }

      if (scenario === 'partial-no-checkout') {
        ok(['clone', '--no-checkout', 'https://github.com/proompteng/lab.git', cwd])
      } else if (scenario === 'partial-mid-checkout') {
        ok(['clone', 'https://github.com/proompteng/lab.git', cwd])
        await writeFile(join(cwd, '.git/index.lock'), '')
        await writeFile(join(cwd, 'wip.txt'), 'preserve me')
      } else if (scenario === 'unmarked-existing-repo') {
        ok(['clone', 'https://github.com/proompteng/lab.git', cwd])
      } else if (scenario === 'gitfile-worktree') {
        const external = join(dir, 'external-repo')
        ok(['clone', 'https://github.com/proompteng/lab.git', external])
        await mkdir(cwd, { recursive: true })
        await writeFile(join(cwd, '.git'), `gitdir: ${join(external, '.git')}\n`)
      } else if (scenario === 'non-empty-non-git') {
        await mkdir(cwd, { recursive: true })
        await writeFile(join(cwd, 'existing.txt'), 'keep')
      } else {
        await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
        if (scenario === 'wrong-repository-marker') {
          await writeFile(
            join(cwd, '.git/.agents-durable-checkout.json'),
            `${JSON.stringify({ version: 1, repository: 'other/repo' })}\n`,
          )
        } else if (scenario === 'corrupt-marker-json') {
          await writeFile(join(cwd, '.git/.agents-durable-checkout.json'), '{corrupt')
        } else if (scenario === 'foreign-origin-remote') {
          ok(['remote', 'set-url', 'origin', 'https://github.com/other/repo.git'], cwd)
        } else if (scenario === 'missing-origin-remote') {
          ok(['remote', 'remove', 'origin'], cwd)
        }
      }

      await expect(prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)).rejects.toThrow()
      if (scenario === 'partial-no-checkout') expect(existsSync(join(cwd, '.git'))).toBe(true)
      if (scenario === 'partial-mid-checkout') expect(await readFile(join(cwd, 'wip.txt'), 'utf8')).toBe('preserve me')
    })

    it.each([
      'symlinked-cwd-vcs',
      'symlinked-cwd-non-vcs',
      'symlinked-git-dir',
      'dangling-git-symlink',
      'symlinked-git-config',
      'symlinked-git-head',
      'symlinked-head-ref',
      'symlinked-marker',
      'objects-alternates',
      'commondir-redirect',
      'core-worktree-escape',
    ] as const)('fails closed against symlink and git-metadata escape hazard: %s', async (hazard) => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, cwd, cacheRoot, ok, runner, reportPhase } = await setupLocalGitFixture()
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }

      if (hazard === 'symlinked-cwd-vcs' || hazard === 'symlinked-cwd-non-vcs') {
        const target = join(dir, 'real-target')
        await mkdir(target, { recursive: true })
        await symlink(target, cwd)
        process.env.AGENTS_DURABLE_WORKSPACE = cwd
        await expect(
          prepareRunnerWorkspace(
            { cwd },
            hazard === 'symlinked-cwd-vcs' ? payload : {},
            runner,
            cacheRoot,
            reportPhase,
          ),
        ).rejects.toThrow(/symlink/i)
        return
      }

      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      if (hazard === 'symlinked-git-dir') {
        const externalGit = join(dir, 'external-git')
        await mkdir(externalGit, { recursive: true })
        await rm(join(cwd, '.git'), { recursive: true, force: true })
        await symlink(externalGit, join(cwd, '.git'))
      } else if (hazard === 'dangling-git-symlink') {
        await rm(join(cwd, '.git'), { recursive: true, force: true })
        await symlink(join(dir, 'missing-git'), join(cwd, '.git'))
      } else if (hazard === 'symlinked-git-config') {
        const externalCfg = join(dir, 'external-config')
        await writeFile(externalCfg, await readFile(join(cwd, '.git/config'), 'utf8'))
        await rm(join(cwd, '.git/config'))
        await symlink(externalCfg, join(cwd, '.git/config'))
      } else if (hazard === 'symlinked-git-head') {
        const externalHead = join(dir, 'external-head')
        await writeFile(externalHead, 'ref: refs/heads/codex/durable\n')
        await rm(join(cwd, '.git/HEAD'))
        await symlink(externalHead, join(cwd, '.git/HEAD'))
      } else if (hazard === 'symlinked-head-ref') {
        const externalRef = join(dir, 'external-ref')
        await writeFile(externalRef, ok(['rev-parse', 'HEAD'], cwd) + '\n')
        await rm(join(cwd, '.git/refs/heads/codex/durable'))
        await symlink(externalRef, join(cwd, '.git/refs/heads/codex/durable'))
      } else if (hazard === 'symlinked-marker') {
        const externalMarker = join(dir, 'external-marker.json')
        await writeFile(externalMarker, `${JSON.stringify({ version: 1, repository: 'proompteng/lab' })}\n`)
        await rm(join(cwd, '.git/.agents-durable-checkout.json'))
        await symlink(externalMarker, join(cwd, '.git/.agents-durable-checkout.json'))
      } else if (hazard === 'objects-alternates') {
        await mkdir(join(cwd, '.git/objects/info'), { recursive: true })
        await writeFile(join(cwd, '.git/objects/info/alternates'), `${dir}\n`)
      } else if (hazard === 'commondir-redirect') {
        await writeFile(join(cwd, '.git/commondir'), '../..\n')
      } else if (hazard === 'core-worktree-escape') {
        const outside = join(dir, 'outside-worktree')
        await mkdir(outside, { recursive: true })
        ok(['config', 'core.worktree', outside], cwd)
      }

      await expect(prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)).rejects.toThrow()
    })

    it('skips shared ox-tools and bun bootstrap when node_modules or bun.lock is symlinked in durable mode', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, cwd, cacheRoot, runner, phases, reportPhase } = await setupLocalGitFixture()
      const oxSlot = join(cacheRoot, 'ox-tools.0')
      await mkdir(join(oxSlot, 'node_modules/oxfmt/bin'), { recursive: true })
      await writeFile(join(oxSlot, 'node_modules/oxfmt/bin/oxfmt'), '#!/usr/bin/env node\n// shared-oxfmt\n')
      await writeFile(join(oxSlot, '.key'), '0.48.0 1.63.0\n')
      await symlink('ox-tools.0', join(cacheRoot, 'ox-tools'))

      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      const outsideBin = join(dir, 'outside-node-modules')
      await mkdir(outsideBin, { recursive: true })
      await symlink(outsideBin, join(cwd, 'node_modules'))
      await writeFile(join(cwd, 'bun.lock'), '{"packages":{"oxfmt":["oxfmt@0.48.0"],"oxlint":["oxlint@1.63.0"]}}\n')

      phases.length = 0
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(phases).toEqual([
        ['git_checkout', 'existing'],
        ['bun_bootstrap', 'skipped'],
      ])
      expect(existsSync(join(outsideBin, '.bin'))).toBe(false)
      expect(existsSync(join(outsideBin, '.agents-ox-tools'))).toBe(false)
    })

    it('rejects embedded URL credentials in durable mode without running git or leaking secrets', async () => {
      const { runPath, statusPath, cwd } = await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      const createClient = vi.fn()
      const runCommand = vi.fn()
      await writeFile(
        runPath,
        JSON.stringify({
          vcs: {
            repository: 'proompteng/lab',
            cloneBaseUrl: 'https://x-access-token:ghp_durable_secret_123@github.com',
            writeEnabled: true,
          },
        }),
      )

      await expect(
        runCodexAppServerAdapter(
          { provider: 'codex', payloads: { eventFilePath: runPath }, artifacts: { statusPath } },
          { cwd, prompt: NORMALIZED_PROMPT },
          { createClient, runCommand },
        ),
      ).rejects.toBeInstanceOf(CodexRunnerWorkspaceError)
      expect(createClient).not.toHaveBeenCalled()
      expect(runCommand).not.toHaveBeenCalled()
      const statusRaw = await readFile(statusPath, 'utf8')
      expect(statusRaw).toContain('forbids embedded URL credentials')
      expect(statusRaw).not.toContain('ghp_durable_secret_123')
    })

    it.each([
      ['remote.origin.pushurl', 'https://evil.example/proompteng/lab.git'],
      ['url.https://evil.example/.insteadOf', 'https://github.com/'],
      ['credential.helper', '!sh -c "exit 1"'],
      ['http.extraHeader', 'Authorization: Bearer leaked'],
      ['core.askPass', '/bin/echo'],
      ['include.path', '/tmp/external-gitconfig'],
    ] as const)('rejects disallowed local git config key %s on durable resume', async (key, value) => {
      process.env.GIT_ASKPASS = process.execPath
      const { cwd, cacheRoot, ok, runner, reportPhase } = await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      ok(['config', '--local', key, value], cwd)
      await expect(prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)).rejects.toThrow(
        /disallowed git remote or credential config/i,
      )
    })

    it('never executes restored Git hooks or core.fsmonitor during durable workspace preparation', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, cwd, cacheRoot, ok, runner, reportPhase } = await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)

      const canary = join(dir, 'hook-ran')
      const hookDir = join(cwd, '.git/custom-hooks')
      await mkdir(hookDir, { recursive: true })
      const hookScript = `#!/bin/sh\necho ran > ${JSON.stringify(canary)}\nexit 1\n`
      await writeFile(join(hookDir, 'post-checkout'), hookScript)
      await chmod(join(hookDir, 'post-checkout'), 0o700)
      const fsmon = join(dir, 'fsmonitor.sh')
      await writeFile(fsmon, hookScript)
      await chmod(fsmon, 0o700)
      ok(['config', '--local', 'core.hooksPath', hookDir], cwd)
      ok(['config', '--local', 'core.fsmonitor', fsmon], cwd)

      await prepareRunnerWorkspace({ cwd }, payload, runner, cacheRoot, reportPhase)
      expect(existsSync(canary)).toBe(false)
    })

    it('falls back to origin with extended checkout timeout when shared mirror clone throws TimeoutError', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { upstream, cwd, cacheRoot, ok, runner, phases, reportPhase } = await setupLocalGitFixture()
      const mirror = join(cacheRoot, 'git/proompteng/lab.git')
      await mkdir(join(cacheRoot, 'git/proompteng'), { recursive: true })
      ok(['clone', '--mirror', upstream, `${mirror}.0`])
      await writeFile(join(`${mirror}.0`, '.refreshed'), '')
      await symlink('lab.git.0', mirror)
      process.env.AGENTS_DURABLE_WORKSPACE = cwd

      const timeouts: { subcommand: string; timeoutMs?: number }[] = []
      let mirrorFailedOnce = false
      const flakyMirrorRunner: CommandRunner = async (command, args, options) => {
        if (command === 'git') {
          const sub = args.find(
            (arg, idx) => !arg.startsWith('-') && args[idx - 1] !== '-c' && args[idx - 1] !== '--git-dir',
          )
          if (sub) timeouts.push({ subcommand: sub, timeoutMs: options?.timeoutMs })
          if (sub === 'clone' && args.includes('--reference') && !mirrorFailedOnce) {
            mirrorFailedOnce = true
            await mkdir(join(cwd, '.git'), { recursive: true })
            throw new DOMException(`command timed out after ${options?.timeoutMs ?? 0}ms`, 'TimeoutError')
          }
        }
        return runner(command, args, options)
      }

      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/mirror-timeout', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, flakyMirrorRunner, cacheRoot, reportPhase)

      expect(mirrorFailedOnce).toBe(true)
      expect(phases[0]).toEqual(['git_checkout', 'origin'])
      expect(
        timeouts.filter((t) => t.subcommand === 'clone').every((t) => t.timeoutMs === GIT_CHECKOUT_TIMEOUT_MS),
      ).toBe(true)
      expect(
        timeouts.filter((t) => t.subcommand === 'checkout').every((t) => t.timeoutMs === GIT_CHECKOUT_TIMEOUT_MS),
      ).toBe(true)
      expect(
        timeouts.filter((t) => t.subcommand === 'rev-parse').every((t) => t.timeoutMs === GIT_COMMAND_TIMEOUT_MS),
      ).toBe(true)
      expect(existsSync(join(cwd, '.git/.agents-durable-checkout.json'))).toBe(true)
      expect(ok(['branch', '--show-current'], cwd)).toBe('codex/mirror-timeout')
    })

    it('cleans partial fresh checkout and retries once on transient git checkout timeout (pwqlp regression)', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { cwd, cacheRoot, ok, runner, phases, reportPhase } = await setupLocalGitFixture()
      process.env.AGENTS_DURABLE_WORKSPACE = cwd

      let checkoutTimedOutOnce = false
      const flakyCheckoutRunner: CommandRunner = async (command, args, options) => {
        if (command === 'git' && args.includes('checkout') && !checkoutTimedOutOnce) {
          checkoutTimedOutOnce = true
          await writeFile(join(cwd, 'partial-file.txt'), 'half written')
          throw new DOMException(`command timed out after ${options?.timeoutMs ?? 0}ms`, 'TimeoutError')
        }
        return runner(command, args, options)
      }

      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/pwqlp-recovery', writeEnabled: true } }
      await prepareRunnerWorkspace({ cwd }, payload, flakyCheckoutRunner, cacheRoot, reportPhase)

      expect(checkoutTimedOutOnce).toBe(true)
      expect(phases[0]).toEqual(['git_checkout', 'origin'])
      expect(existsSync(join(cwd, 'partial-file.txt'))).toBe(false)
      expect(existsSync(join(cwd, '.git/.agents-durable-checkout.json'))).toBe(true)
      expect(ok(['branch', '--show-current'], cwd)).toBe('codex/pwqlp-recovery')
    })

    it('cleans fresh partial directory on persistent timeout and never retries auth or abort errors', async () => {
      process.env.GIT_ASKPASS = process.execPath
      const { dir, cacheRoot, runner, reportPhase } = await setupLocalGitFixture()

      // 1. Persistent timeout cleans up fresh partial checkout so a later attempt starts clean, and formats non-empty error.
      const timeoutCwd = join(dir, 'fresh-timeout')
      process.env.AGENTS_DURABLE_WORKSPACE = timeoutCwd
      let cloneAttempts = 0
      const alwaysTimeoutRunner: CommandRunner = async (command, args, options) => {
        if (command === 'git' && args.includes('clone')) {
          cloneAttempts += 1
          await mkdir(join(timeoutCwd, '.git'), { recursive: true })
          throw new DOMException('command timed out after 180000ms', 'TimeoutError')
        }
        return runner(command, args, options)
      }
      const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/timeout', writeEnabled: true } }
      const timeoutErr = await prepareRunnerWorkspace(
        { cwd: timeoutCwd },
        payload,
        alwaysTimeoutRunner,
        cacheRoot,
        reportPhase,
      ).catch((error: unknown) => error)
      expect(timeoutErr).toBeInstanceOf(DOMException)
      expect(cloneAttempts).toBe(2)
      expect(existsSync(join(timeoutCwd, '.git'))).toBe(false)
      expect(runnerErrorMessage(timeoutErr)).toContain('command timed out after 180000ms')
      expect(describeRunnerError(timeoutErr)).toContain('command timed out after 180000ms')

      // 2. Auth error (403) does not retry and produces a non-empty error message via runnerErrorMessage.
      const authCwd = join(dir, 'fresh-auth')
      process.env.AGENTS_DURABLE_WORKSPACE = authCwd
      let authAttempts = 0
      const authFailRunner: CommandRunner = async (command, args, options) => {
        if (command === 'git' && args.includes('clone')) {
          authAttempts += 1
          return { exitCode: 128, stdout: '', stderr: 'remote: Repository not found (403)' }
        }
        return runner(command, args, options)
      }
      const authErr = await prepareRunnerWorkspace(
        { cwd: authCwd },
        payload,
        authFailRunner,
        cacheRoot,
        reportPhase,
      ).catch((error: unknown) => error)
      expect(authErr).toBeInstanceOf(CodexRunnerWorkspaceError)
      expect(authAttempts).toBe(1)
      expect(runnerErrorMessage(authErr)).toContain('Repository not found (403)')
      expect(describeRunnerError(authErr)).toContain('CodexRunnerWorkspaceError')

      // 3. Cancellation (AbortError) does not retry.
      const abortCwd = join(dir, 'fresh-abort')
      process.env.AGENTS_DURABLE_WORKSPACE = abortCwd
      let abortAttempts = 0
      const abortRunner: CommandRunner = async (command, args, options) => {
        if (command === 'git' && args.includes('clone')) {
          abortAttempts += 1
          throw new DOMException('The operation was aborted', 'AbortError')
        }
        return runner(command, args, options)
      }
      await expect(
        prepareRunnerWorkspace({ cwd: abortCwd }, payload, abortRunner, cacheRoot, reportPhase),
      ).rejects.toThrow('The operation was aborted')
      expect(abortAttempts).toBe(1)
    })

    it('saves idle (not terminal cancelled) on clean live steering interrupt and fails closed on unresolved tool calls', async () => {
      const { createInMemorySessionCheckpointStore } = await import('./session-recovery')
      const { DurableSessionRecoveryError } = await import('./session-recovery')

      // 1. Clean model-boundary steering interrupt saves 'idle' so follow-up turn commits without 409 TerminalStateConflict.
      const { runPath: r1, statusPath: s1 } = await makeRunFiles()
      await writeFile(r1, JSON.stringify({ implementation: { text: 'Initial task' } }))
      const store1 = createInMemorySessionCheckpointStore()
      const fence1 = { agentRunUid: 'codex-steer-int-uid', workspaceUid: 'ws-codex-int', attemptGeneration: 1 }
      const savedStatuses: string[] = []
      const instrumentedStore1 = {
        ...store1,
        save: async (cp: Parameters<typeof store1.save>[0], opts?: Parameters<typeof store1.save>[1]) => {
          savedStatuses.push(cp.status)
          return store1.save(cp, opts)
        },
      }
      const queue1: AgentRunSteeringDirective[] = []
      let turnCall = 0
      const exitCode = await runCodexAppServerAdapter(
        { provider: 'codex-runner', payloads: { eventFilePath: r1 }, artifacts: { statusPath: s1 } },
        { prompt: 'Initial task' },
        {
          recovery: {
            checkpointStore: instrumentedStore1,
            fence: fence1,
          },
          steeringTransport: {
            list: async (after) => queue1.filter((d) => d.seq > after),
            ack: async (id, ack) => Object.assign(queue1.find((d) => d.id === id)!, ack),
          },
          createClient: () => ({
            interruptTurn: async () => undefined,
            getTurnItems: async () => [],
            inspectThreadState: async () => ({
              available: true,
              threadId: 'thr-int-1',
              sessionExists: true,
              status: { type: 'idle' },
              waitingOnApproval: false,
              waitingOnUserInput: false,
              latestTurn: {
                id: 'turn-1',
                clientTurnId: null,
                status: 'interrupted',
                itemsView: 'full',
                hasAssistantResponse: false,
                toolCalls: [],
              },
              unresolvedToolCallIds: [],
              observedClientUserMessageIds: [],
            }),
            runTurnStream: async () => {
              turnCall += 1
              if (turnCall === 1) {
                queue1.push({
                  id: crypto.randomUUID(),
                  seq: 1,
                  mode: 'interrupt',
                  message: 'Switch to B',
                  sender: 'ops',
                  createdAt: new Date().toISOString(),
                  status: 'queued',
                })
                return {
                  threadId: 'thr-int-1',
                  turnId: 'turn-1',
                  stream: (async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
                    yield { type: 'message', delta: 'pausing' }
                    return { ...makeTurn('interrupted'), id: 'turn-1' }
                  })(),
                }
              }
              return {
                threadId: 'thr-int-1',
                turnId: 'turn-2',
                stream: (async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
                  yield { type: 'message', delta: 'completed B' }
                  return { ...makeTurn('completed'), id: 'turn-2' }
                })(),
              }
            },
          }),
        },
      )
      expect(exitCode).toBe(0)
      expect(savedStatuses).not.toContain('cancelled')
      expect(savedStatuses).toContain('idle')
      expect((await store1.load(fence1))?.checkpoint.status).toBe('completed')

      // 2. Interrupted turn with unfinished side-effecting tool persists 'needs_reconciliation' and does not run Turn 2.
      const { runPath: r2, statusPath: s2 } = await makeRunFiles()
      await writeFile(r2, JSON.stringify({ implementation: { text: 'Mutating task' } }))
      const store2 = createInMemorySessionCheckpointStore()
      const fence2 = { agentRunUid: 'codex-unres-uid', workspaceUid: 'ws-codex-unres', attemptGeneration: 1 }
      let turn2Runs = 0
      const err = await runCodexAppServerAdapter(
        { provider: 'codex-runner', payloads: { eventFilePath: r2 }, artifacts: { statusPath: s2 } },
        { prompt: 'Mutating task' },
        {
          recovery: { checkpointStore: store2, fence: fence2 },
          steeringTransport: {
            list: async () => [
              {
                id: crypto.randomUUID(),
                seq: 1,
                mode: 'steer',
                message: 'blind follow up must not run',
                sender: 'ops',
                createdAt: new Date().toISOString(),
                status: 'queued',
              },
            ],
            ack: vi.fn(),
          },
          createClient: () => ({
            runTurnStream: async () => {
              turn2Runs += 1
              return {
                threadId: 'thr-unres-1',
                turnId: 'turn-unres-1',
                stream: (async function* (): AsyncGenerator<StreamDelta, Turn | null, void> {
                  yield {
                    type: 'tool',
                    toolKind: 'command',
                    id: 'cmd-1',
                    status: 'started',
                    title: 'gh pr merge 1',
                  }
                  return {
                    ...makeTurn('interrupted'),
                    id: 'turn-unres-1',
                    items: [
                      {
                        type: 'commandExecution' as const,
                        id: 'cmd-1',
                        pluginId: null,
                        scriptPath: null,
                        command: 'gh pr merge 1',
                        cwd: '/workspace/lab',
                        processId: null,
                        source: 'agent' as const,
                        status: 'inProgress' as const,
                        commandActions: [],
                        aggregatedOutput: null,
                        exitCode: null,
                        durationMs: null,
                      },
                    ],
                  }
                })(),
              }
            },
          }),
        },
      ).catch((error: unknown) => error)

      expect(turn2Runs).toBe(1)
      expect(err).toBeInstanceOf(DurableSessionRecoveryError)
      expect((err as InstanceType<typeof DurableSessionRecoveryError>).code).toBe('unresolved_tool_calls')
      expect((await store2.load(fence2))?.checkpoint).toMatchObject({
        status: 'needs_reconciliation',
        refusalReason: 'unresolved_tool_calls',
      })
    })
  })
})
