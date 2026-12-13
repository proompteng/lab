import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'

import {
  CodexAppServerBootstrapTimeoutError,
  CodexAppServerClient,
  type CodexAppServerOptions,
  type CodexAppServerGoalOptions,
  type ThreadGoal,
  type CodexAppServerTurnOptions,
  type StreamDelta,
  type Turn,
} from '@proompteng/codex'
import { Cause, Context, Data, Effect, Exit, Layer, ManagedRuntime, Option } from 'effect'

import { ensureFileDirectory } from '../../scripts/codex/lib/fs'
import { AGENT_RUNNER_RESULT_PREVIEW_CHARS, type AgentRunnerResultPreview } from '../runner-result'

import { withDerivedRunnerLogKey } from '../runner-artifacts'
import { type RunnerTelemetry } from '../runner-telemetry'
import { encodeRunnerStatus } from '../runner-status'
import {
  isGitHubCloneBaseUrl,
  isSafeRepositorySlug,
  LAB_REPOSITORY,
  resolveWorkspaceMirrorPath,
  SHARED_WORKSPACE_CACHE_MOUNT_PATH,
} from '../workspace-cache'

import { uploadOutputArtifacts } from './artifact-upload'
import { createCodexSteering } from './codex-steering'
import { readRunnerDiskUsage } from './disk-usage'
import { checkCodexAuth, checkCodexExecutable, checkWorkspaceDirectory, readRunnerInputFile } from './preflight'
import { type CommandOptions, type CommandResult, type CommandRunner, runProcessCommand } from './process-command'
import { redactCredentials, runnerErrorMessage, stringifyRunnerOutput } from '../runner-redact'
import { createRemoteFlushDeadline, runnerSignalExitCode, waitWithSignal } from './shutdown'
import { createRunnerTelemetry, createTelemetryPublisher } from './telemetry'
import { createTrajectoryTracing } from './trajectory-tracing'
import { createRunnerSteering, createSteeringTransport, type SteeringTransport } from './steering'
import { createWorkspaceDiffReader } from './workspace-diff'
import {
  asNumber,
  asString,
  buildTemplateContext,
  type AgentProviderOutputArtifact,
  type AgentRunnerGoal,
  type AgentRunnerSpec,
  type CodexAppServerAdapterConfig,
  isRecord,
  renderOutputArtifacts,
  renderTemplate,
} from './spec'

type AgentRunPayload = Record<string, unknown>

export const DEFAULT_CODEX_BINARY_PATH = '/usr/local/bin/codex'
const BOOTSTRAP_RETRY_DELAY_MS = 2_000
const GIT_COMMAND_TIMEOUT_MS = 45_000
const TURN_INTERRUPT_TIMEOUT_MS = 250
const MAX_RESULT_RESPONSE_CHARS = 64_000
const TMPFS_MAGIC = 0x01021994
const MAX_MIRROR_AGE_MS = 15 * 60 * 1000

export const readRunnerWorkspaceTmpfsBytes = async (path = '/workspace') => {
  const stats = await statfs(path).catch(() => undefined)
  return stats?.type === TMPFS_MAGIC ? (stats.blocks - stats.bfree) * stats.bsize : undefined
}

type CodexAppServerRunnerStatus = {
  provider: string
  adapter: 'codex-app-server'
  exitCode: number
  status: 'succeeded' | 'failed' | 'cancelled'
  startedAt: string
  finishedAt: string
  threadId?: string
  turnId?: string
  turnStatus?: Turn['status']
  turnError?: string
  model?: string
  effort?: string
  cwd?: string | null
  artifacts: {
    statusPath?: string
    logPath?: string
    outputArtifacts?: AgentProviderOutputArtifact[]
  }
  error?: string
  result?: AgentRunnerResultPreview
  telemetry?: RunnerTelemetry
}

export type CodexAppServerRunnerClient = {
  ensureReady?: () => Promise<void>
  runTurnStream: (
    prompt: string,
    options?: CodexAppServerTurnOptions,
  ) => Promise<{ stream: AsyncGenerator<StreamDelta, Turn | null, void>; turnId: string; threadId: string }>
  waitForThreadIdle?: (
    threadId: string,
    options?: { quietMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<{ lastTurn: Turn | null }>
  interruptTurn?: (turnId: string, threadId: string, options?: { keepStream: boolean }) => Promise<void>
  steerTurn?: (threadId: string, turnId: string, prompt: string) => Promise<'applied' | 'unsupported' | 'inactive'>
  updateThreadSettings?: CodexAppServerClient['updateThreadSettings']
  getThreadGoal?: (threadId: string) => Promise<ThreadGoal | null>
  setThreadGoal?: (threadId: string, options: CodexAppServerGoalOptions) => Promise<ThreadGoal>
  getTurnItems?: (threadId: string, turnId: string) => Promise<Turn['items']>
  stop?: () => void
  stopAndWait?: () => Promise<void>
}

export type RunCodexAppServerAdapterOptions = {
  createClient?: (options: CodexAppServerOptions) => CodexAppServerRunnerClient
  runCommand?: CommandRunner
  sharedCachePath?: string
  uploadArtifacts?: typeof uploadOutputArtifacts
  now?: () => Date
  abortSignal?: AbortSignal
  steeringTransport?: SteeringTransport
  steeringPollIntervalMs?: number
  publishTelemetry?: (snapshot: RunnerTelemetry, signal?: AbortSignal) => Promise<void>
}

export type { CommandOptions, CommandResult, CommandRunner } from './process-command'

type StartupPhase = 'git_checkout' | 'bun_bootstrap' | 'app_server_ready' | 'first_turn_started'
export type ReportStartupPhase = (phase: StartupPhase, started: number, outcome?: string) => void

export class CodexRunnerInputError extends Data.TaggedError('CodexRunnerInputError')<{
  readonly operation: 'load-payload' | 'resolve-prompt' | 'validate-adapter' | 'load-system-prompt' | 'check-codex-auth'
  readonly path?: string
  readonly cause: unknown
}> {}

export class CodexRunnerWorkspaceError extends Data.TaggedError('CodexRunnerWorkspaceError')<{
  readonly operation: 'prepare-cwd' | 'run-command'
  readonly command?: string
  readonly cwd?: string
  readonly cause: unknown
}> {}

export class CodexRunnerClientError extends Data.TaggedError('CodexRunnerClientError')<{
  readonly operation: 'create-client' | 'check-executable' | 'stop-client'
  readonly cause: unknown
}> {}

export class CodexRunnerTurnError extends Data.TaggedError('CodexRunnerTurnError')<{
  readonly operation: 'start-turn' | 'stream-turn' | 'read-turn-items' | 'wait-for-steering' | 'resume-goal'
  readonly threadId?: string
  readonly turnId?: string
  readonly cause: unknown
}> {}

export class CodexRunnerCancellationError extends Data.TaggedError('CodexRunnerCancellationError')<{
  readonly operation: 'before-start' | 'cancel-turn'
  readonly threadId?: string
  readonly turnId?: string
  readonly signal?: string
  readonly cause: unknown
}> {}

export class CodexRunnerStatusError extends Data.TaggedError('CodexRunnerStatusError')<{
  readonly operation: 'write-status'
  readonly path?: string
  readonly cause: unknown
}> {}

export class CodexRunnerArtifactError extends Data.TaggedError('CodexRunnerArtifactError')<{
  readonly operation: 'upload-output-artifacts' | 'write-result'
  readonly cause: unknown
}> {}

export class CodexRunnerLogError extends Data.TaggedError('CodexRunnerLogError')<{
  readonly operation: 'open-log' | 'close-log'
  readonly path?: string
  readonly cause: unknown
}> {}

export type CodexRunnerError =
  | CodexRunnerInputError
  | CodexRunnerWorkspaceError
  | CodexRunnerClientError
  | CodexRunnerTurnError
  | CodexRunnerCancellationError
  | CodexRunnerStatusError
  | CodexRunnerArtifactError
  | CodexRunnerLogError

export type CodexAppServerClientFactoryService = {
  create: (options: CodexAppServerOptions) => Effect.Effect<CodexAppServerRunnerClient, CodexRunnerClientError>
}

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryService
>()('CodexAppServerClientFactory') {}

export type RunnerCommandService = {
  run: (
    command: string,
    args: string[],
    options?: CommandOptions,
  ) => Effect.Effect<CommandResult, CodexRunnerWorkspaceError>
}

export class RunnerCommand extends Context.Service<RunnerCommand, RunnerCommandService>()('RunnerCommand') {}

type VcsWorkspaceContext = {
  repository: string
  cloneBaseUrl: string
  baseBranch: string
  headBranch: string | null
  writeEnabled: boolean
}
type CheckoutSource = 'existing' | 'shared-mirror' | 'origin'

const timestampUtc = (now: () => Date): string =>
  now()
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')

const formatRunnerError = (error: unknown) => {
  if (error instanceof CodexRunnerInputError) {
    return `${error._tag}: ${error.operation}${error.path ? ` ${error.path}` : ''}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerWorkspaceError) {
    const command = error.command ? ` ${error.command}` : ''
    const cwd = error.cwd ? ` in ${error.cwd}` : ''
    return `${error._tag}: ${error.operation}${command}${cwd}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerClientError) {
    return `${error._tag}: ${error.operation}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerTurnError) {
    const ids = [error.threadId ? `thread=${error.threadId}` : null, error.turnId ? `turn=${error.turnId}` : null]
      .filter(Boolean)
      .join(' ')
    return `${error._tag}: ${error.operation}${ids ? ` ${ids}` : ''}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerCancellationError) {
    const ids = [error.threadId ? `thread=${error.threadId}` : null, error.turnId ? `turn=${error.turnId}` : null]
      .filter(Boolean)
      .join(' ')
    const signal = error.signal ? ` signal=${error.signal}` : ''
    return `${error._tag}: ${error.operation}${ids ? ` ${ids}` : ''}${signal}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerStatusError) {
    return `${error._tag}: ${error.operation}${error.path ? ` ${error.path}` : ''}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerArtifactError) {
    return `${error._tag}: ${error.operation}: ${runnerErrorMessage(error.cause)}`
  }
  if (error instanceof CodexRunnerLogError) {
    return `${error._tag}: ${error.operation}${error.path ? ` ${error.path}` : ''}: ${runnerErrorMessage(error.cause)}`
  }
  return runnerErrorMessage(error)
}

export const describeRunnerError = (error: unknown): string => redactCredentials(formatRunnerError(error))

const isCodexRunnerError = (error: unknown): error is CodexRunnerError =>
  error instanceof CodexRunnerInputError ||
  error instanceof CodexRunnerWorkspaceError ||
  error instanceof CodexRunnerClientError ||
  error instanceof CodexRunnerTurnError ||
  error instanceof CodexRunnerCancellationError ||
  error instanceof CodexRunnerStatusError ||
  error instanceof CodexRunnerArtifactError ||
  error instanceof CodexRunnerLogError

const describeAbortReason = (reason: unknown): string | undefined => {
  if (typeof reason === 'string') return reason
  if (reason instanceof Error) return reason.message
  if (isRecord(reason) && typeof reason.signal === 'string') return reason.signal
  return undefined
}

const describeTurnError = (turn: Turn): string => {
  const message = turn.error?.message?.trim()
  const details = turn.error?.additionalDetails?.trim()
  const status = `Codex app-server turn ${turn.id} finished with status ${turn.status}`
  return [message && message.length > 0 ? message : status, details]
    .filter((part) => part && part.length > 0)
    .join(': ')
}

const terminalErrorForTurn = (
  turn: Turn | null,
  threadId: string | undefined,
  turnId: string | undefined,
): CodexRunnerTurnError | CodexRunnerCancellationError | null => {
  if (!turn || turn.status === 'completed') return null
  if (turn.status === 'interrupted') {
    return new CodexRunnerCancellationError({
      operation: 'cancel-turn',
      threadId,
      turnId,
      signal: 'app-server-interrupted',
      cause: new Error(describeTurnError(turn)),
    })
  }
  return new CodexRunnerTurnError({
    operation: 'stream-turn',
    threadId,
    turnId,
    cause: new Error(describeTurnError(turn)),
  })
}

const cancellationErrorFor = (signal: AbortSignal, threadId?: string, turnId?: string): CodexRunnerCancellationError =>
  new CodexRunnerCancellationError({
    operation: threadId || turnId ? 'cancel-turn' : 'before-start',
    threadId,
    turnId,
    signal: describeAbortReason(signal.reason),
    cause: signal.reason instanceof Error ? signal.reason : new Error('agent runner cancelled'),
  })

const throwIfCancelled = (signal: AbortSignal | undefined, threadId?: string, turnId?: string) => {
  if (signal?.aborted) {
    throw cancellationErrorFor(signal, threadId, turnId)
  }
}

const throwIfCancelledEffect = (signal: AbortSignal | undefined, threadId?: string, turnId?: string) =>
  signal?.aborted ? Effect.fail(cancellationErrorFor(signal, threadId, turnId)) : Effect.void

const readJsonFile = async (path: string, signal?: AbortSignal): Promise<AgentRunPayload> => {
  try {
    const raw = await readRunnerInputFile(path, signal)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`Expected valid run payload JSON in ${path}`)
    }
    if (!isRecord(parsed)) {
      throw new Error(`Expected JSON object in ${path}`)
    }
    return parsed
  } catch (error) {
    throw new CodexRunnerInputError({ operation: 'load-payload', path, cause: error })
  }
}

const loadRunPayload = async (spec: AgentRunnerSpec, signal?: AbortSignal): Promise<AgentRunPayload> => {
  const payloadPath = asString(spec.payloads?.eventFilePath)
  if (!payloadPath?.trim()) {
    throw new CodexRunnerInputError({
      operation: 'load-payload',
      path: 'payloads.eventFilePath',
      cause: new Error('agent-runner payloads.eventFilePath is required'),
    })
  }
  return readJsonFile(payloadPath, signal)
}

const loadRunPayloadEffect = (spec: AgentRunnerSpec, signal?: AbortSignal) =>
  Effect.tryPromise({
    try: () => loadRunPayload(spec, signal),
    catch: (cause) =>
      cause instanceof CodexRunnerInputError ? cause : new CodexRunnerInputError({ operation: 'load-payload', cause }),
  })

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path)
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return null
    }
    throw error
  }
}

const isRealDirectoryNoFollow = async (path: string): Promise<boolean> => {
  const info = await lstatOrNull(path)
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory())
}

const isRealFileNoFollow = async (path: string): Promise<boolean> => {
  const info = await lstatOrNull(path)
  return Boolean(info && !info.isSymbolicLink() && info.isFile())
}

const readRegularFileNoFollow = async (path: string, maxBytes?: number): Promise<string | null> => {
  const initial = await lstatOrNull(path)
  if (!initial) return null
  if (initial.isSymbolicLink()) {
    throw new Error(`Workspace path ${path} must not be a symbolic link`)
  }
  if (!initial.isFile()) {
    throw new Error(`Expected regular file at ${path}`)
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`Expected regular file at ${path}`)
    }
    if (maxBytes !== undefined && info.size > maxBytes) {
      throw new Error(`File ${path} exceeds maximum size of ${maxBytes} bytes`)
    }
    return await handle.readFile({ encoding: 'utf8' })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'ENOENT') return null
      if (error.code === 'ELOOP') throw new Error(`Workspace path ${path} must not be a symbolic link`)
    }
    throw error
  } finally {
    await handle?.close()
  }
}

const writeRegularFileAtomicNoFollow = async (dir: string, filename: string, content: string): Promise<void> => {
  const targetPath = join(dir, filename)
  const existing = await lstatOrNull(targetPath)
  if (existing?.isSymbolicLink()) {
    throw new Error(`Workspace metadata ${targetPath} must not be a symbolic link`)
  }
  if (existing && !existing.isFile()) {
    throw new Error(`Workspace metadata ${targetPath} must be a regular file`)
  }
  const tmpPath = join(dir, `${filename}.tmp-${process.pid}-${randomUUID()}`)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    )
    await handle.writeFile(content, 'utf8')
    await handle.datasync()
    await handle.close()
    handle = null
    await rename(tmpPath, targetPath)
  } catch (error) {
    await handle?.close().catch(() => {})
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

const RunnerCommandLive = Layer.succeed(RunnerCommand, {
  run: (command, args, options) =>
    Effect.tryPromise({
      try: (signal) =>
        runProcessCommand(command, args, {
          ...options,
          signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
        }),
      catch: (cause) =>
        new CodexRunnerWorkspaceError({
          operation: 'run-command',
          command: [command, args[0]].filter(Boolean).join(' '),
          cwd: options?.cwd,
          cause,
        }),
    }),
} satisfies RunnerCommandService)

export const CodexAppServerClientFactoryLive = Layer.succeed(CodexAppServerClientFactory, {
  create: (options) =>
    Effect.try({
      try: () => new CodexAppServerClient(options),
      catch: (cause) => new CodexRunnerClientError({ operation: 'create-client', cause }),
    }),
} satisfies CodexAppServerClientFactoryService)

const runnerRuntime = ManagedRuntime.make(Layer.merge(RunnerCommandLive, CodexAppServerClientFactoryLive))

export const runDefaultCommand: CommandRunner = (command, args, options) =>
  runnerRuntime.runPromise(Effect.flatMap(RunnerCommand, (service) => service.run(command, args, options)))

const createDefaultClient = (options: CodexAppServerOptions) =>
  runnerRuntime.runPromise(Effect.flatMap(CodexAppServerClientFactory, (service) => service.create(options)))

const createRunnerClient = async (
  clientOptions: CodexAppServerOptions,
  { createClient, abortSignal }: RunCodexAppServerAdapterOptions,
): Promise<CodexAppServerRunnerClient> => {
  for (let attempt = 1; ; attempt += 1) {
    throwIfCancelled(abortSignal)
    const client = createClient ? createClient(clientOptions) : await createDefaultClient(clientOptions)
    try {
      if (client.ensureReady) await waitWithSignal(client.ensureReady(), abortSignal)
      throwIfCancelled(abortSignal)
      return client
    } catch (cause) {
      if (client.stopAndWait) await client.stopAndWait()
      else client.stop?.()
      throwIfCancelled(abortSignal)
      if (attempt !== 1 || !(cause instanceof CodexAppServerBootstrapTimeoutError)) throw cause
      clientOptions.onNotification?.({
        method: 'error',
        params: { error: { message: `${cause.message}; retrying startup once` } },
      })
    }
    try {
      await delay(BOOTSTRAP_RETRY_DELAY_MS, undefined, { signal: abortSignal })
    } catch (cause) {
      throwIfCancelled(abortSignal)
      throw cause
    }
  }
}

const assertCommandSuccess = (result: CommandResult, description: string) => {
  if (result.exitCode === 0) return
  const output = redactCredentials([result.stderr, result.stdout].filter(Boolean).join('\n').trim())
  throw new CodexRunnerWorkspaceError({
    operation: 'run-command',
    command: description,
    cause: `exit ${result.exitCode}${output ? `: ${output}` : ''}`,
  })
}

const nonEmptyString = (value: unknown): string | null => {
  const text = asString(value)?.trim()
  return text ? text : null
}

const nonBlankStringPreserve = (value: unknown): string | null => {
  const text = asString(value)
  return text && text.trim() ? text : null
}

const isSafeGitRef = (ref: string) =>
  /^[A-Za-z0-9._/-]+$/.test(ref) &&
  !ref.includes('..') &&
  !ref.includes('@{') &&
  !ref.startsWith('/') &&
  !ref.endsWith('/') &&
  !ref.endsWith('.lock')

const requireSafeGitRef = (ref: string, label: string) => {
  if (!isSafeGitRef(ref)) {
    throw new Error(`Unsafe ${label} git ref "${ref}"`)
  }
}

const readVcsWorkspaceContext = (runPayload: AgentRunPayload): VcsWorkspaceContext | null => {
  if (runPayload.vcs != null && !isRecord(runPayload.vcs)) throw new Error('run.json vcs must be an object')
  const vcs = isRecord(runPayload.vcs) ? runPayload.vcs : {}
  if (vcs.mode === 'none') return null
  for (const field of ['repository', 'cloneBaseUrl', 'baseBranch', 'headBranch'] as const) {
    if (vcs[field] != null && !nonEmptyString(vcs[field]))
      throw new Error(`run.json vcs.${field} must be a non-empty string`)
  }
  const parameters = isRecord(runPayload.parameters) ? runPayload.parameters : {}
  const repository =
    nonEmptyString(vcs.repository) ?? nonEmptyString(parameters.repository) ?? nonEmptyString(runPayload.repository)
  if (!repository) {
    if (
      vcs.repository !== undefined ||
      vcs.mode === 'read-only' ||
      vcs.mode === 'read-write' ||
      vcs.writeEnabled === true
    ) {
      throw new Error('run.json vcs.repository is required for a VCS checkout; use owner/repo')
    }
    return null
  }
  if (!isSafeRepositorySlug(repository)) {
    throw new Error(`Unsupported VCS repository "${repository}"; expected owner/repo`)
  }

  const baseBranch =
    nonEmptyString(vcs.baseBranch) ?? nonEmptyString(parameters.base) ?? nonEmptyString(runPayload.base) ?? 'main'
  const headBranch =
    nonEmptyString(vcs.headBranch) ?? nonEmptyString(parameters.head) ?? nonEmptyString(runPayload.head) ?? null
  requireSafeGitRef(baseBranch, 'base')
  if (headBranch) requireSafeGitRef(headBranch, 'head')

  const cloneBaseUrl =
    nonEmptyString(vcs.cloneBaseUrl) ?? nonEmptyString(process.env.VCS_CLONE_BASE_URL) ?? 'https://github.com'
  const writeEnabled = vcs.writeEnabled === true || nonEmptyString(vcs.mode) === 'read-write'

  return {
    repository,
    cloneBaseUrl,
    baseBranch,
    headBranch,
    writeEnabled,
  }
}

const resolveGitToken = (env: NodeJS.ProcessEnv = process.env) =>
  nonEmptyString(env.GH_TOKEN) ?? nonEmptyString(env.GITHUB_TOKEN) ?? nonEmptyString(env.VCS_TOKEN)

const resolveCloneUrl = (vcs: VcsWorkspaceContext): string => {
  const url = URL.parse(vcs.cloneBaseUrl)
  if (
    !url ||
    !/^(?:https?|ssh|file|git):\/\//i.test(vcs.cloneBaseUrl) ||
    (url.protocol !== 'file:' && !url.hostname) ||
    /[?#]/.test(vcs.cloneBaseUrl)
  ) {
    throw new Error(
      'Invalid VCS clone URL; set run.json vcs.cloneBaseUrl or VCS_CLONE_BASE_URL to a Git base URL without a query or fragment',
    )
  }
  if (
    vcs.writeEnabled &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username &&
    !url.password &&
    !resolveGitToken() &&
    !nonEmptyString(process.env.GIT_ASKPASS)
  ) {
    throw new Error(
      'Read-write VCS checkout requires Git credentials; configure VCS_TOKEN, GH_TOKEN, GITHUB_TOKEN, or GIT_ASKPASS',
    )
  }
  if (vcs.writeEnabled && url.protocol === 'git:') {
    throw new Error('Read-write VCS checkout requires a writable Git remote; use HTTPS or SSH instead of git://')
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${vcs.repository}.git`
  return url.href
}

export const ensureGitAskpass = async (env: NodeJS.ProcessEnv = process.env) => {
  env.GIT_TERMINAL_PROMPT = '0'
  const token = resolveGitToken(env)
  if (!token) return

  if (!env.GITHUB_TOKEN) env.GITHUB_TOKEN = token
  if (!env.GH_TOKEN) env.GH_TOKEN = token
  if (!env.GIT_ASKPASS_USERNAME) env.GIT_ASKPASS_USERNAME = 'x-access-token'
  env.GIT_ASKPASS_TOKEN = token

  if (env.GIT_ASKPASS) return
  const askpassPath = '/tmp/agents-git-askpass.sh'
  const script = `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' "$GIT_ASKPASS_USERNAME" ;;
  *Password*) printf '%s\\n' "$GIT_ASKPASS_TOKEN" ;;
  *) printf '%s\\n' "$GIT_ASKPASS_TOKEN" ;;
esac
`
  await writeFile(askpassPath, script, 'utf8')
  await chmod(askpassPath, 0o700)
  env.GIT_ASKPASS = askpassPath
}

const describeGitRemoteAction = (action: string) => `${action} (check the remote, branch, and VCS credentials)`

const fetchBranch = async (
  runner: CommandRunner,
  cwd: string,
  branch: string,
  options: { required: boolean },
): Promise<boolean> => {
  const result = await runner(
    'git',
    ['fetch', '--prune', '--depth=1', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd },
  )
  if (result.exitCode === 0) return true
  // A new head can legitimately be absent. Do not fall back to base on auth or transport failures.
  if (!options.required && result.stderr.includes(`couldn't find remote ref refs/heads/${branch}`)) return false
  assertCommandSuccess(result, describeGitRemoteAction(`git fetch origin ${branch}`))
  return false
}

const hasRemoteBranch = async (runner: CommandRunner, cwd: string, branch: string) =>
  // origin/HEAD is a symbolic default-branch pointer, not a fetched branch.
  branch !== 'HEAD' &&
  (await runner('git', ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd })).exitCode === 0

const findWorkspaceMirror = async (cacheRoot: string, vcs: VcsWorkspaceContext, runner: CommandRunner) => {
  if (!isGitHubCloneBaseUrl(vcs.cloneBaseUrl)) return null
  const mirror = resolveWorkspaceMirrorPath(cacheRoot, vcs.repository)
  if (!mirror) return null
  try {
    const slot = await realpath(mirror)
    if (!slot.startsWith(join(await realpath(cacheRoot), 'git') + '/')) return null
    const refreshed = await stat(join(slot, '.refreshed'))
    if (!refreshed.isFile() || Date.now() - refreshed.mtimeMs >= MAX_MIRROR_AGE_MS) return null
    const result = await runner('git', [
      '--git-dir',
      slot,
      'rev-parse',
      '--is-bare-repository',
      '--verify',
      `refs/heads/${vcs.baseBranch}^{commit}`,
    ])
    return result.exitCode === 0 && result.stdout.split('\n')[0] === 'true' ? slot : null
  } catch {
    return null
  }
}

const cloneWorkspace = async (
  cwd: string,
  vcs: VcsWorkspaceContext,
  cloneUrl: string,
  cacheRoot: string,
  runner: CommandRunner,
) => {
  const flags = ['clone', '--filter=blob:none', '--no-checkout']
  const mirror = await findWorkspaceMirror(cacheRoot, vcs, runner)
  if (mirror) {
    // Bound the borrowed history and detach before the refresher can recycle this slot.
    const result = await runner('git', [
      ...flags,
      '--depth=1',
      '--branch',
      vcs.baseBranch,
      '--reference',
      mirror,
      '--dissociate',
      cloneUrl,
      cwd,
    ])
    if (result.exitCode === 0) {
      assertCommandSuccess(await runner('git', ['remote', 'set-branches', 'origin', '*'], { cwd }), 'git set-branches')
      return 'shared-mirror'
    }
    console.warn('[agents] shared mirror clone failed; retrying from origin')
    // The destination was empty and --no-checkout writes only .git.
    await rm(join(cwd, '.git'), { recursive: true, force: true })
  }
  assertCommandSuccess(
    await runner('git', [...flags, cloneUrl, cwd]),
    describeGitRemoteAction(`git clone ${vcs.repository}`),
  )
  return 'origin'
}

const CHECKOUT_INITIALIZING_MARKER = '.agents-checkout-initializing'
const CHECKOUT_INITIALIZED_MARKER = '.agents-checkout-initialized'

const SAFE_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
  GIT_CONFIG_COUNT: '5',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor',
  GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'core.pager',
  GIT_CONFIG_VALUE_2: 'cat',
  GIT_CONFIG_KEY_3: 'protocol.ext.allow',
  GIT_CONFIG_VALUE_3: 'never',
  GIT_CONFIG_KEY_4: 'gc.auto',
  GIT_CONFIG_VALUE_4: '0',
}

type DurableCheckoutMarker = {
  version: 1
  repository: string
  initialized: boolean
}

type DurableCheckoutState = 'initialized' | 'recoverable-empty-clone' | 'incomplete-with-files'

const matchesConfiguredWorkspace = (configured: string | undefined, cwd: string): boolean => {
  const candidate = nonEmptyString(configured)
  return candidate !== null && isAbsolute(candidate) && isAbsolute(cwd) && resolve(candidate) === resolve(cwd)
}

const isDurableWorkspace = (cwd: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  matchesConfiguredWorkspace(env.AGENTS_DURABLE_WORKSPACE, cwd) ||
  matchesConfiguredWorkspace(env.AGENTS_SWARM_WORKSPACE, cwd)

const gitCeilingDirectories = async (cwd: string): Promise<string> => {
  const logicalParent = dirname(resolve(cwd))
  const canonicalCwd = await realpath(cwd).catch(() => null)
  const canonicalParent = canonicalCwd ? dirname(canonicalCwd) : null
  return canonicalParent && canonicalParent !== logicalParent
    ? `${logicalParent}${delimiter}${canonicalParent}`
    : logicalParent
}

const createSafeGitRunner =
  (runner: CommandRunner): CommandRunner =>
  async (command, args, options) => {
    if (command !== 'git') return runner(command, args, options)
    const ceiling = options?.cwd ? await gitCeilingDirectories(options.cwd) : undefined
    return runner(command, args, {
      ...options,
      timeoutMs: options?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS,
      env: {
        ...options?.env,
        ...SAFE_GIT_ENV,
        ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
      },
    })
  }

const assertNoGitMetadataSymlinks = async (gitDir: string): Promise<void> => {
  const gitDirInfo = await lstatOrNull(gitDir)
  if (!gitDirInfo) {
    throw new Error(`Workspace git directory ${gitDir} does not exist`)
  }
  if (gitDirInfo.isSymbolicLink()) {
    throw new Error(`Workspace git directory ${gitDir} must not be a symbolic link`)
  }
  if (!gitDirInfo.isDirectory()) {
    throw new Error(`Workspace git directory ${gitDir} must be a directory`)
  }

  for (const entry of await readdir(gitDir)) {
    const entryPath = join(gitDir, entry)
    const info = await lstatOrNull(entryPath)
    if (info?.isSymbolicLink()) {
      throw new Error(`Workspace git metadata ${entryPath} must not be a symbolic link`)
    }
    if (entry === 'commondir' || entry === 'gitdir') {
      throw new Error(`Workspace git metadata ${entryPath} is not supported`)
    }
  }

  for (const rel of [
    'info',
    'objects/info',
    'objects/info/alternates',
    'refs/heads',
    'refs/remotes',
    'refs/remotes/origin',
  ]) {
    const candidate = join(gitDir, rel)
    const info = await lstatOrNull(candidate)
    if (info?.isSymbolicLink()) {
      throw new Error(`Workspace git metadata ${candidate} must not be a symbolic link`)
    }
  }
}

const assertSafeGitHeadRef = async (gitDir: string): Promise<void> => {
  const headContent = await readRegularFileNoFollow(join(gitDir, 'HEAD'), 4096)
  if (headContent === null) return
  const trimmed = headContent.trim()
  if (!trimmed.startsWith('ref:')) return
  const refTarget = trimmed.slice(4).trim()
  if (
    !refTarget.startsWith('refs/') ||
    refTarget.includes('..') ||
    refTarget.includes('\\') ||
    refTarget.includes('\0')
  ) {
    throw new Error(`Workspace git HEAD points to an unsafe ref "${refTarget}"`)
  }
  let current = gitDir
  for (const segment of refTarget.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Workspace git HEAD points to an unsafe ref "${refTarget}"`)
    }
    current = join(current, segment)
    const info = await lstatOrNull(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`Workspace git metadata ${current} must not be a symbolic link`)
    }
  }
}

const validateExistingGitCheckout = async (cwd: string, gitDir: string, runGit: CommandRunner): Promise<void> => {
  const result = await runGit(
    'git',
    ['rev-parse', '--git-dir', '--git-common-dir', '--is-inside-work-tree', '--is-bare-repository', '--show-toplevel'],
    { cwd },
  )
  assertCommandSuccess(result, 'git rev-parse (the durable workspace must be a valid git checkout)')
  const lines = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
  if (lines.length < 5) {
    throw new Error(`Unexpected git rev-parse output for workspace ${cwd}`)
  }
  const [resolvedGitDir, resolvedCommonDir, isInsideWorkTree, isBareRepository, toplevel] = lines
  const [expectedCwd, expectedGitDir, actualGitDir, actualCommonDir, actualToplevel] = await Promise.all([
    realpath(cwd),
    realpath(gitDir),
    realpath(resolve(cwd, resolvedGitDir!)),
    realpath(resolve(cwd, resolvedCommonDir!)),
    realpath(toplevel!),
  ])
  if (
    isInsideWorkTree !== 'true' ||
    isBareRepository !== 'false' ||
    actualGitDir !== expectedGitDir ||
    actualCommonDir !== expectedGitDir ||
    actualToplevel !== expectedCwd
  ) {
    throw new Error(`Workspace ${cwd} git metadata points outside the checkout directory`)
  }
}

const readDurableCheckoutMarker = async (gitDir: string, filename: string): Promise<DurableCheckoutMarker | null> => {
  const path = join(gitDir, filename)
  const raw = await readRegularFileNoFollow(path, 4096)
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Invalid durable checkout marker JSON at ${path}`)
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.repository !== 'string' ||
    !isSafeRepositorySlug(parsed.repository) ||
    typeof parsed.initialized !== 'boolean'
  ) {
    throw new Error(`Invalid durable checkout marker schema at ${path}`)
  }
  return {
    version: 1,
    repository: parsed.repository,
    initialized: parsed.initialized,
  }
}

const writeDurableCheckoutMarker = async (
  gitDir: string,
  filename: string,
  marker: DurableCheckoutMarker,
): Promise<void> => {
  await writeRegularFileAtomicNoFollow(gitDir, filename, `${JSON.stringify(marker)}\n`)
}

const ensureDurableInitializedMarker = async (gitDir: string, vcs: VcsWorkspaceContext): Promise<void> => {
  const existing = await readDurableCheckoutMarker(gitDir, CHECKOUT_INITIALIZED_MARKER)
  if (!existing) {
    await writeDurableCheckoutMarker(gitDir, CHECKOUT_INITIALIZED_MARKER, {
      version: 1,
      repository: vcs.repository,
      initialized: true,
    })
  }
  const initializingPath = join(gitDir, CHECKOUT_INITIALIZING_MARKER)
  const initializingInfo = await lstatOrNull(initializingPath)
  if (initializingInfo) {
    if (initializingInfo.isSymbolicLink() || !initializingInfo.isFile()) {
      throw new Error(`Workspace metadata ${initializingPath} must be a regular file`)
    }
    await rm(initializingPath, { force: true })
  }
}

const confirmAndMarkDurableCheckoutInitialized = async (
  cwd: string,
  gitDir: string,
  vcs: VcsWorkspaceContext,
  runGit: CommandRunner,
): Promise<void> => {
  await assertNoGitMetadataSymlinks(gitDir)
  await assertSafeGitHeadRef(gitDir)
  await validateExistingGitCheckout(cwd, gitDir, runGit)
  assertCommandSuccess(await runGit('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd }), 'git rev-parse HEAD')
  const indexInfo = await lstatOrNull(join(gitDir, 'index'))
  if (!indexInfo?.isFile()) {
    throw new Error(`Initial checkout in ${cwd} did not produce a valid git index`)
  }
  if (await lstatOrNull(join(gitDir, 'index.lock'))) {
    throw new Error(`Initial checkout in ${cwd} left an active git index lock`)
  }
  await ensureDurableInitializedMarker(gitDir, vcs)
}

const inspectDurableCheckoutState = async (
  cwd: string,
  gitDir: string,
  vcs: VcsWorkspaceContext,
  runGit: CommandRunner,
): Promise<DurableCheckoutState> => {
  const initializedMarker = await readDurableCheckoutMarker(gitDir, CHECKOUT_INITIALIZED_MARKER)
  if (initializedMarker) {
    if (!initializedMarker.initialized) {
      throw new Error(`Durable workspace ${cwd} has an invalid checkout initialization marker`)
    }
    if (initializedMarker.repository !== vcs.repository) {
      throw new Error(
        `Durable workspace ${cwd} was initialized for ${initializedMarker.repository}, not ${vcs.repository}`,
      )
    }
    return 'initialized'
  }

  const initializingMarker = await readDurableCheckoutMarker(gitDir, CHECKOUT_INITIALIZING_MARKER)
  const entries = await readdir(cwd)
  const hasWorkingTreeEntries = entries.some((entry) => entry !== '.git')
  const indexInfo = await lstatOrNull(join(gitDir, 'index'))
  const hasIndex = Boolean(indexInfo?.isFile())
  const hasIndexLock = Boolean(await lstatOrNull(join(gitDir, 'index.lock')))

  if (initializingMarker) {
    if (initializingMarker.repository !== vcs.repository) {
      throw new Error(
        `Durable workspace ${cwd} was initializing ${initializingMarker.repository}, not ${vcs.repository}`,
      )
    }
    if (!hasWorkingTreeEntries && !hasIndex) {
      return 'recoverable-empty-clone'
    }
    return 'incomplete-with-files'
  }

  if (!hasWorkingTreeEntries && !hasIndex) {
    return 'recoverable-empty-clone'
  }

  if (hasIndex && !hasIndexLock) {
    await assertSafeGitHeadRef(gitDir)
    const headResult = await runGit('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd })
    if (headResult.exitCode === 0) {
      return 'initialized'
    }
  }

  return 'incomplete-with-files'
}

const ensureVcsCheckout = async (cwd: string, vcs: VcsWorkspaceContext, cacheRoot: string, runner: CommandRunner) => {
  const cloneUrl = resolveCloneUrl(vcs)
  await ensureGitAskpass()
  const durable = isDurableWorkspace(cwd)
  const gitDir = join(cwd, '.git')
  const runGit = createSafeGitRunner(runner)
  let source: CheckoutSource = 'existing'

  const cwdInfo = await lstatOrNull(cwd)
  if (cwdInfo?.isSymbolicLink()) {
    throw new Error(`Workspace ${cwd} must not be a symbolic link`)
  }
  let gitDirInfo = cwdInfo?.isDirectory() ? await lstatOrNull(gitDir) : null

  if (gitDirInfo) {
    await checkWorkspaceDirectory(cwd)
    await assertNoGitMetadataSymlinks(gitDir)

    if (durable) {
      const state = await inspectDurableCheckoutState(cwd, gitDir, vcs, runGit)
      if (state === 'initialized') {
        await assertSafeGitHeadRef(gitDir)
        await validateExistingGitCheckout(cwd, gitDir, runGit)
        assertCommandSuccess(
          await runGit('git', ['remote', 'set-url', 'origin', cloneUrl], { cwd }),
          'git remote set-url origin (the workspace must be a valid checkout with an origin remote)',
        )
        await ensureDurableInitializedMarker(gitDir, vcs)
        return source
      }
      if (state === 'recoverable-empty-clone') {
        // Interrupted initial clone left only .git without an index or working-tree files.
        // Removing only the verified .git directory recovers without erasing any work.
        await rm(gitDir, { recursive: true, force: true })
        gitDirInfo = null
      } else {
        throw new Error(
          `Durable workspace ${cwd} has an incomplete or unconfirmed initial checkout; refusing to overwrite existing files`,
        )
      }
    } else {
      await assertSafeGitHeadRef(gitDir)
      assertCommandSuccess(
        await runGit('git', ['remote', 'set-url', 'origin', cloneUrl], { cwd }),
        'git remote set-url origin (the workspace must be a valid checkout with an origin remote)',
      )
    }
  }

  if (!gitDirInfo) {
    await mkdir(dirname(cwd), { recursive: true })
    if (cwdInfo) {
      await checkWorkspaceDirectory(cwd)
      const entries = await readdir(cwd)
      if (entries.length > 0) {
        throw new CodexRunnerWorkspaceError({
          operation: 'prepare-cwd',
          cwd,
          cause: `Codex cwd ${cwd} exists but is not a git checkout`,
        })
      }
    } else {
      await checkWorkspaceDirectory(dirname(cwd))
    }
    source = await cloneWorkspace(cwd, vcs, cloneUrl, cacheRoot, runGit)
    if (durable) {
      await assertNoGitMetadataSymlinks(gitDir)
      await writeDurableCheckoutMarker(gitDir, CHECKOUT_INITIALIZING_MARKER, {
        version: 1,
        repository: vcs.repository,
        initialized: false,
      })
    }
  }

  // Fresh clones already negotiated refs with origin, even when a mirror supplied objects.
  if (source === 'existing' || !(await hasRemoteBranch(runGit, cwd, vcs.baseBranch))) {
    await fetchBranch(runGit, cwd, vcs.baseBranch, { required: true })
  }
  const headBranch = vcs.headBranch ?? vcs.baseBranch
  const fetchedHead =
    headBranch === vcs.baseBranch ||
    (source === 'origin'
      ? await hasRemoteBranch(runGit, cwd, headBranch)
      : await fetchBranch(runGit, cwd, headBranch, { required: false }))
  const checkoutRef = fetchedHead ? `refs/remotes/origin/${headBranch}` : `refs/remotes/origin/${vcs.baseBranch}`

  if (vcs.writeEnabled) {
    assertCommandSuccess(
      await runGit('git', ['checkout', '-B', headBranch, checkoutRef], { cwd }),
      `git checkout ${headBranch}`,
    )
  } else {
    assertCommandSuccess(
      await runGit('git', ['checkout', '--detach', checkoutRef], { cwd }),
      `git checkout ${checkoutRef}`,
    )
  }

  if (durable) {
    await confirmAndMarkDurableCheckoutInitialized(cwd, gitDir, vcs, runGit)
  }
  return source
}

const installWorkspaceContextDependencies = async (cwd: string, cacheRoot: string, runner: CommandRunner) => {
  if (
    !(await isDirectory(cacheRoot).catch(() => false)) ||
    (await lstatOrNull(join(cwd, 'node_modules'))) ||
    !(await isRealFileNoFollow(join(cwd, 'bun.lock'))) ||
    !(await isRealDirectoryNoFollow(join(cwd, 'services'))) ||
    !(await isRealDirectoryNoFollow(join(cwd, 'services', 'memories'))) ||
    !(await isRealFileNoFollow(join(cwd, 'services/memories/package.json')))
  ) {
    return 'skipped'
  }

  const install = (timeoutMs: number, flags: string[], env?: CommandOptions['env']) =>
    runner(
      'bun',
      [
        'install',
        '--frozen-lockfile',
        '--production',
        '--omit=peer',
        '--ignore-scripts',
        '--filter',
        'memories',
        ...flags,
      ],
      { cwd, env, timeoutMs },
    ).then(
      (result) => result.exitCode === 0,
      () => false,
    )

  try {
    const bunCache = await realpath(join(cacheRoot, 'bun-cache'))
    const entries = (await readdir(bunCache)).filter((entry) => !entry.startsWith('.'))
    if (entries.length > 0) {
      // Bun needs writable scratch space even offline for patched packages. Link the
      // cache entries, not the installed files, so the shared cache stays read-only.
      const cacheView = await mkdtemp(join(tmpdir(), 'agents-bun-cache-'))
      try {
        for (const entry of entries) {
          await symlink(join(bunCache, entry), join(cacheView, entry))
        }
        if (await install(20_000, ['--offline', '--backend=copyfile'], { BUN_INSTALL_CACHE_DIR: cacheView }))
          return 'shared'
      } finally {
        await rm(cacheView, { recursive: true, force: true })
      }
    }
  } catch {
    // A missing or unusable node cache must not prevent a normal install in the Job.
  }
  if (await install(30_000, ['--prefer-offline'])) return 'local'
  console.warn('[agents] first-turn Bun dependencies unavailable; continuing without bootstrap install')
  return 'failed'
}

const SHARED_OX_TOOLS = ['oxfmt', 'oxlint'] as const

const readLockedOxVersions = (lockfile: string): Record<(typeof SHARED_OX_TOOLS)[number], string | null> => ({
  oxfmt: /"oxfmt":\s*\[\s*"oxfmt@([^"]+)"/.exec(lockfile)?.[1] ?? null,
  oxlint: /"oxlint":\s*\[\s*"oxlint@([^"]+)"/.exec(lockfile)?.[1] ?? null,
})

const linkSharedOxTools = async (cwd: string, cacheRoot: string): Promise<void> => {
  let oxRoot: string
  let cachedVersions: Record<(typeof SHARED_OX_TOOLS)[number], string>
  let lockedVersions: Record<(typeof SHARED_OX_TOOLS)[number], string | null>
  try {
    oxRoot = await realpath(join(cacheRoot, 'ox-tools'))
    const keyTokens = (await readFile(join(oxRoot, '.key'), 'utf8')).trim().split(/\s+/)
    if (keyTokens.length < 2 || !keyTokens[0] || !keyTokens[1]) return
    cachedVersions = { oxfmt: keyTokens[0], oxlint: keyTokens[1] }
    const lockfile = await readRegularFileNoFollow(join(cwd, 'bun.lock'))
    if (lockfile === null) return
    lockedVersions = readLockedOxVersions(lockfile)
  } catch {
    return
  }

  const nodeModulesDir = join(cwd, 'node_modules')
  const nodeModulesInfo = await lstatOrNull(nodeModulesDir)
  if (nodeModulesInfo && (nodeModulesInfo.isSymbolicLink() || !nodeModulesInfo.isDirectory())) return

  const binDir = join(nodeModulesDir, '.bin')
  const binDirInfo = await lstatOrNull(binDir)
  if (binDirInfo && (binDirInfo.isSymbolicLink() || !binDirInfo.isDirectory())) return

  const privateOxModules = join(nodeModulesDir, '.agents-ox-tools')
  const privateOxInfo = await lstatOrNull(privateOxModules)
  if (privateOxInfo && (privateOxInfo.isSymbolicLink() || !privateOxInfo.isDirectory())) return

  const needed: (typeof SHARED_OX_TOOLS)[number][] = []
  for (const name of SHARED_OX_TOOLS) {
    if (lockedVersions[name] !== cachedVersions[name]) continue
    const existingBin = await lstat(join(binDir, name)).then(
      () => true,
      () => false,
    )
    if (existingBin) continue
    try {
      const info = await stat(join(oxRoot, 'node_modules', name, 'bin', name))
      if (info.isFile()) needed.push(name)
    } catch {
      // Missing binary in the shared cache is non-fatal.
    }
  }
  if (needed.length === 0) return

  // Copy into a job-private directory inside gitignored node_modules so recyclable
  // DaemonSet cache slots (.0/.1) can rotate without breaking running AgentRuns.
  try {
    await mkdir(binDir, { recursive: true })
    if (!privateOxInfo) {
      try {
        await cp(join(oxRoot, 'node_modules'), privateOxModules, { recursive: true, verbatimSymlinks: true })
      } catch (error) {
        await rm(privateOxModules, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    }
    for (const name of needed) {
      const linkPath = join(binDir, name)
      const exists = await lstat(linkPath).then(
        () => true,
        () => false,
      )
      if (!exists) await symlink(join(privateOxModules, name, 'bin', name), linkPath)
    }
  } catch {
    // Provisioning shared formatter/linter tools is best-effort and must never fail startup.
  }
}

export const prepareRunnerWorkspace = async (
  adapter: Pick<CodexAppServerAdapterConfig, 'cwd'>,
  runPayload: AgentRunPayload,
  runner: CommandRunner,
  cacheRoot: string,
  reportStartupPhase: ReportStartupPhase,
): Promise<void> => {
  const cwd = nonEmptyString(adapter.cwd)
  // Parameters can name a repository for a no-VCS provider; only an explicit VCS request needs a checkout.
  if (!cwd && runPayload.vcs == null) return
  const vcs = readVcsWorkspaceContext(runPayload)
  if (!cwd) {
    if (vcs) throw new Error('adapter.codex.cwd is required when run.json requests a VCS checkout')
    return
  }
  if (vcs) {
    const checkoutStarted = performance.now()
    let outcome = 'failed'
    try {
      outcome = await ensureVcsCheckout(cwd, vcs, cacheRoot, runner)
    } finally {
      reportStartupPhase('git_checkout', checkoutStarted, outcome)
    }
    if (vcs.repository === LAB_REPOSITORY && isGitHubCloneBaseUrl(vcs.cloneBaseUrl)) {
      const bunStarted = performance.now()
      reportStartupPhase('bun_bootstrap', bunStarted, await installWorkspaceContextDependencies(cwd, cacheRoot, runner))
      await linkSharedOxTools(cwd, cacheRoot)
    }
    return
  }

  const cwdInfo = await lstatOrNull(cwd)
  if (cwdInfo?.isSymbolicLink()) {
    throw new Error(`Workspace ${cwd} must not be a symbolic link`)
  }
  if (!cwdInfo) await mkdir(cwd, { recursive: true })
  await checkWorkspaceDirectory(cwd)
}

const prepareCodexCwdEffect = (
  adapter: CodexAppServerAdapterConfig,
  runPayload: AgentRunPayload,
  runner: CommandRunner,
  cacheRoot: string,
  reportStartupPhase: ReportStartupPhase,
) =>
  Effect.tryPromise({
    try: () => prepareRunnerWorkspace(adapter, runPayload, runner, cacheRoot, reportStartupPhase),
    catch: (cause) =>
      cause instanceof CodexRunnerWorkspaceError
        ? cause
        : new CodexRunnerWorkspaceError({
            operation: 'prepare-cwd',
            cwd: nonEmptyString(adapter.cwd) ?? undefined,
            cause,
          }),
  })

export const resolveCodexBinaryPath = (
  adapter: CodexAppServerAdapterConfig,
  env: Record<string, string | undefined> = process.env,
): string => {
  return (
    nonEmptyString(adapter.binaryPath) ??
    nonEmptyString(env.AGENTS_CODEX_BINARY) ??
    nonEmptyString(env.CODEX_BINARY) ??
    DEFAULT_CODEX_BINARY_PATH
  )
}

const buildRuntimeTemplateContext = (spec: AgentRunnerSpec, runPayload: AgentRunPayload) => ({
  ...buildTemplateContext(spec),
  run: runPayload,
  env: process.env,
})

const renderTemplatedJsonValue = (value: unknown, context: ReturnType<typeof buildRuntimeTemplateContext>): unknown => {
  if (typeof value === 'string') return renderTemplate(value, context)
  if (Array.isArray(value)) return value.map((entry) => renderTemplatedJsonValue(entry, context))
  if (!isRecord(value)) return value

  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [key, renderTemplatedJsonValue(entry, context)])
      .filter(([, entry]) => entry !== undefined),
  )
}

const renderThreadConfig = (
  threadConfig: CodexAppServerAdapterConfig['threadConfig'],
  spec: AgentRunnerSpec,
  runPayload: AgentRunPayload,
) => {
  if (threadConfig === undefined || threadConfig === null) return threadConfig
  const rendered = renderTemplatedJsonValue(threadConfig, buildRuntimeTemplateContext(spec, runPayload))
  return isRecord(rendered) ? rendered : threadConfig
}

const resolvePrompt = (adapter: CodexAppServerAdapterConfig): string => {
  const adapterPrompt = nonBlankStringPreserve(adapter.prompt)
  if (adapterPrompt) return adapterPrompt

  throw new CodexRunnerInputError({
    operation: 'resolve-prompt',
    cause: new Error('codex app-server adapter requires normalized adapter.codex.prompt in agent-runner.json'),
  })
}

const resolvePromptEffect = (adapter: CodexAppServerAdapterConfig) =>
  Effect.try({
    try: () => resolvePrompt(adapter),
    catch: (cause) =>
      cause instanceof CodexRunnerInputError
        ? cause
        : new CodexRunnerInputError({ operation: 'resolve-prompt', cause }),
  })

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

const resolveSystemPromptPath = (adapter: CodexAppServerAdapterConfig) =>
  nonEmptyString(adapter.systemPromptPath) ?? nonEmptyString(process.env.CODEX_SYSTEM_PROMPT_PATH)

const resolveExpectedSystemPromptHash = (adapter: CodexAppServerAdapterConfig) =>
  nonEmptyString(adapter.systemPromptExpectedHash) ?? nonEmptyString(process.env.CODEX_SYSTEM_PROMPT_EXPECTED_HASH)

const isSystemPromptRequired = (adapter: CodexAppServerAdapterConfig) =>
  Boolean(resolveSystemPromptPath(adapter)) ||
  nonEmptyString(process.env.CODEX_SYSTEM_PROMPT_REQUIRED)?.toLowerCase() === 'true'

const assertSystemPromptHash = (contents: string, adapter: CodexAppServerAdapterConfig, source: string) => {
  const expectedHash = resolveExpectedSystemPromptHash(adapter)
  const actualHash = sha256Hex(contents)
  if (expectedHash && actualHash !== expectedHash) {
    throw new Error(
      `system prompt hash mismatch for ${source}: expected ${expectedHash}, actual ${actualHash}, bytes ${Buffer.byteLength(
        contents,
        'utf8',
      )}`,
    )
  }
}

export const readRunnerSystemPrompt = async (
  adapter: Pick<CodexAppServerAdapterConfig, 'baseInstructions' | 'systemPromptPath' | 'systemPromptExpectedHash'>,
  _spec: AgentRunnerSpec,
  runPayload: AgentRunPayload,
  signal?: AbortSignal,
): Promise<string | null> => {
  const baseInstructions = nonBlankStringPreserve(adapter.baseInstructions)
  if (baseInstructions) {
    assertSystemPromptHash(baseInstructions, adapter, 'adapter.baseInstructions')
    return baseInstructions
  }

  const systemPromptPath = resolveSystemPromptPath(adapter)
  if (systemPromptPath) {
    try {
      const contents = await readRunnerInputFile(systemPromptPath, signal)
      assertSystemPromptHash(contents, adapter, systemPromptPath)
      const prompt = nonBlankStringPreserve(contents)
      if (prompt) return prompt
      if (isSystemPromptRequired(adapter)) {
        throw new Error(`system prompt file ${systemPromptPath} is empty`)
      }
      return null
    } catch (cause) {
      throw new CodexRunnerInputError({ operation: 'load-system-prompt', path: systemPromptPath, cause })
    }
  }

  const inlinePrompt = nonBlankStringPreserve(runPayload.systemPrompt)
  if (inlinePrompt) {
    assertSystemPromptHash(inlinePrompt, adapter, 'run.json systemPrompt')
    return inlinePrompt
  }
  if (isSystemPromptRequired(adapter)) {
    throw new CodexRunnerInputError({
      operation: 'load-system-prompt',
      cause: new Error('CODEX_SYSTEM_PROMPT_REQUIRED is true but no system prompt path or inline prompt was provided'),
    })
  }
  return null
}

const readSystemPromptInstructionsEffect = (
  adapter: CodexAppServerAdapterConfig,
  spec: AgentRunnerSpec,
  runPayload: AgentRunPayload,
  signal?: AbortSignal,
) =>
  Effect.tryPromise({
    try: () => readRunnerSystemPrompt(adapter, spec, runPayload, signal),
    catch: (cause) =>
      cause instanceof CodexRunnerInputError
        ? cause
        : new CodexRunnerInputError({ operation: 'load-system-prompt', cause }),
  })

const validateCodexAdapter = (adapter: CodexAppServerAdapterConfig) => {
  for (const field of ['cwd', 'binaryPath'] as const) {
    if (adapter[field] !== undefined && !nonEmptyString(adapter[field])) {
      throw new Error(`adapter.codex.${field} must be a non-empty string`)
    }
  }
  for (const field of ['prompt', 'baseInstructions', 'developerInstructions'] as const) {
    if (adapter[field] !== undefined && typeof adapter[field] !== 'string') {
      throw new Error(`adapter.codex.${field} must be a string`)
    }
  }
  if (
    adapter.bootstrapTimeoutMs !== undefined &&
    (!Number.isSafeInteger(adapter.bootstrapTimeoutMs) ||
      adapter.bootstrapTimeoutMs <= 0 ||
      adapter.bootstrapTimeoutMs > 2_147_483_647)
  ) {
    throw new Error('adapter.codex.bootstrapTimeoutMs must be a positive timer duration in milliseconds')
  }
  if (adapter.approval && adapter.approval !== 'never') {
    throw new CodexRunnerInputError({
      operation: 'validate-adapter',
      cause: new Error(
        `codex app-server runner currently supports approval=never only; adapter requested approval=${adapter.approval}`,
      ),
    })
  }
}

const validateCodexAdapterEffect = (adapter: CodexAppServerAdapterConfig) =>
  Effect.try({
    try: () => validateCodexAdapter(adapter),
    catch: (cause) =>
      cause instanceof CodexRunnerInputError
        ? cause
        : new CodexRunnerInputError({ operation: 'validate-adapter', cause }),
  })

const normalizeGoal = (value: unknown): AgentRunnerGoal | null => {
  if (typeof value === 'string') {
    const objective = value.trim()
    return objective ? { objective } : null
  }
  if (!isRecord(value)) return null

  const objective =
    nonEmptyString(value.objective) ??
    nonEmptyString(value.text) ??
    nonEmptyString(value.summary) ??
    nonEmptyString(value.prompt)
  const tokenBudget = asNumber(value.tokenBudget)
  const status = asString(value.status) as AgentRunnerGoal['status']

  const goal: AgentRunnerGoal = {}
  if (objective) goal.objective = objective
  if (tokenBudget !== null) goal.tokenBudget = tokenBudget
  if (status) goal.status = status

  return Object.keys(goal).length > 0 ? goal : null
}

const mergeGoals = (...goals: Array<AgentRunnerGoal | null | undefined>): AgentRunnerGoal | null => {
  const merged: AgentRunnerGoal = {}
  for (const goal of goals) {
    if (!goal) continue
    if (goal.objective !== undefined) merged.objective = goal.objective
    if (goal.status !== undefined) merged.status = goal.status
    if (goal.tokenBudget !== undefined) merged.tokenBudget = goal.tokenBudget
  }
  return Object.keys(merged).length > 0 ? merged : null
}

const writeStatus = async (statusPath: string | undefined, status: CodexAppServerRunnerStatus) => {
  if (!statusPath) return
  try {
    await ensureFileDirectory(statusPath)
    const encoded = encodeRunnerStatus(JSON.parse(stringifyRunnerOutput(status)))
    if (encoded.logLine) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(encoded.logLine, (error) => (error ? reject(error) : resolve()))
      })
    }
    await writeFile(statusPath, encoded.message, 'utf8')
  } catch (error) {
    throw new CodexRunnerStatusError({ operation: 'write-status', path: statusPath, cause: error })
  }
}

const openLog = async (logPath: string | undefined) => {
  if (!logPath) return null
  await ensureFileDirectory(logPath)
  const stream = createWriteStream(logPath, { flags: 'a' })
  await once(stream, 'open')
  return { stream, closed: finished(stream, { cleanup: true }).catch((error: unknown) => error) }
}

const interruptAppServerTurn = async (
  client: CodexAppServerRunnerClient | null,
  cancellation: CodexRunnerCancellationError,
  threadId?: string,
  turnId?: string,
) => {
  if (!client?.interruptTurn || !threadId || !turnId) return
  try {
    await waitWithSignal(client.interruptTurn(turnId, threadId), AbortSignal.timeout(TURN_INTERRUPT_TIMEOUT_MS))
  } catch (cause) {
    throw new CodexRunnerCancellationError({
      operation: 'cancel-turn',
      threadId,
      turnId,
      signal: cancellation.signal,
      cause,
    })
  }
}

const createRunnerClientEffect = (clientOptions: CodexAppServerOptions, options: RunCodexAppServerAdapterOptions) =>
  Effect.tryPromise({
    try: () => createRunnerClient(clientOptions, options),
    catch: (cause) =>
      cause instanceof CodexRunnerClientError || cause instanceof CodexRunnerCancellationError
        ? cause
        : new CodexRunnerClientError({ operation: 'create-client', cause }),
  })

const startTurnStreamEffect = (
  client: CodexAppServerRunnerClient,
  prompt: string,
  turnOptions: CodexAppServerTurnOptions,
  signal?: AbortSignal,
) =>
  Effect.tryPromise({
    try: () => waitWithSignal(client.runTurnStream(prompt, turnOptions), signal),
    catch: (cause) => new CodexRunnerTurnError({ operation: 'start-turn', cause }),
  })

const consumeTurnStreamEffect = ({
  stream,
  signal,
  threadId,
  turnId,
}: {
  stream: AsyncGenerator<StreamDelta, Turn | null, void>
  signal?: AbortSignal
  threadId: string
  turnId: string
}) =>
  Effect.tryPromise({
    try: async () => {
      const iterator = stream[Symbol.asyncIterator]()
      let responseText = ''
      let responseTruncated = false
      while (true) {
        throwIfCancelled(signal, threadId, turnId)
        const { value, done } = await waitWithSignal(iterator.next(), signal)
        if (done) {
          // Do not emit a line whose credential terminator might be beyond the capture limit.
          if (responseTruncated) responseText = responseText.slice(0, responseText.lastIndexOf('\n') + 1)
          return { turn: value ?? null, responseText: redactCredentials(responseText), responseTruncated }
        }
        if (value.type === 'message') {
          const remaining = MAX_RESULT_RESPONSE_CHARS - responseText.length
          responseText += value.delta.slice(0, remaining)
          responseTruncated ||= value.delta.length > remaining
        }
      }
    },
    catch: (cause) =>
      isCodexRunnerError(cause)
        ? cause
        : new CodexRunnerTurnError({ operation: 'stream-turn', threadId, turnId, cause }),
  })

const parseNonNegativeInteger = (value: string | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

const waitForThreadIdleEffect = (
  client: CodexAppServerRunnerClient,
  threadId: string,
  signal: AbortSignal | undefined,
  interrupted: boolean,
) =>
  Effect.tryPromise({
    try: () => {
      if (!client.waitForThreadIdle) return Promise.resolve(null)
      return waitWithSignal(
        client.waitForThreadIdle(threadId, {
          quietMs: interrupted ? 0 : parseNonNegativeInteger(process.env.CODEX_APP_SERVER_THREAD_IDLE_QUIET_MS, 1000),
          timeoutMs: parseNonNegativeInteger(process.env.CODEX_APP_SERVER_THREAD_IDLE_TIMEOUT_MS, 0),
          signal,
        }),
        signal,
      )
    },
    catch: (cause) => new CodexRunnerTurnError({ operation: 'stream-turn', threadId, cause }),
  })

const runCodexEffectPromise = async <A>(effect: Effect.Effect<A, CodexRunnerError>) => {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) {
    return exit.value
  }
  const failure = Cause.findErrorOption(exit.cause)
  if (Option.isSome(failure)) {
    throw failure.value
  }
  throw Cause.squash(exit.cause)
}

type CodexAppServerAdapterState = {
  currentEffort?: string
  threadId?: string
  turnId?: string
  finalTurn: Turn | null
  responseText: string
  responseTruncated: boolean
  outputArtifacts: AgentProviderOutputArtifact[]
  client: CodexAppServerRunnerClient | null
  logStream: Awaited<ReturnType<typeof openLog>>
  telemetry: ReturnType<typeof createRunnerTelemetry> | null
  steering?: ReturnType<typeof createRunnerSteering>
  readDiff?: Awaited<ReturnType<typeof createWorkspaceDiffReader>>
}

const runCodexAppServerAdapterEffect = ({
  spec,
  adapter,
  options,
  state,
  reportStartupPhase,
  logger,
}: {
  spec: AgentRunnerSpec
  adapter: CodexAppServerAdapterConfig
  options: RunCodexAppServerAdapterOptions
  state: CodexAppServerAdapterState
  reportStartupPhase: ReportStartupPhase
  logger: CodexAppServerOptions['logger']
}) =>
  Effect.gen(function* () {
    yield* throwIfCancelledEffect(options.abortSignal)
    yield* validateCodexAdapterEffect(adapter)
    const runPayload = yield* loadRunPayloadEffect(spec, options.abortSignal)
    state.outputArtifacts = renderOutputArtifacts(spec.providerSpec?.outputArtifacts, {
      ...runPayload,
      ...buildTemplateContext(spec),
      run: runPayload,
    })
    yield* throwIfCancelledEffect(options.abortSignal)

    const prompt = yield* resolvePromptEffect(adapter)
    const baseInstructions = yield* readSystemPromptInstructionsEffect(adapter, spec, runPayload, options.abortSignal)
    const developerInstructions = nonBlankStringPreserve(adapter.developerInstructions)
    const goal = mergeGoals(normalizeGoal(runPayload.goal), spec.goal, adapter.goal)
    const binaryPath = resolveCodexBinaryPath(adapter)

    const steering = state.steering
    const codexSteering = steering
      ? createCodexSteering(
          steering,
          () => state.threadId,
          (effort) => {
            state.currentEffort = effort
            state.telemetry?.setEffort(effort)
          },
        )
      : undefined
    const clientOptions: CodexAppServerOptions = {
      binaryPath,
      cliConfigOverrides: adapter.cliConfigOverrides,
      cwd: nonEmptyString(adapter.cwd) ?? undefined,
      sandbox: adapter.sandbox,
      approval: adapter.approval,
      defaultModel: adapter.model,
      defaultEffort: state.currentEffort,
      threadConfig: renderThreadConfig(adapter.threadConfig, spec, runPayload) as CodexAppServerOptions['threadConfig'],
      experimentalRawEvents: adapter.experimentalRawEvents,
      persistExtendedHistory: adapter.persistExtendedHistory,
      bootstrapTimeoutMs: adapter.bootstrapTimeoutMs,
      onNotification: (notification) => {
        state.telemetry?.observe(notification)
        codexSteering?.observe(notification)
      },
      logger,
    }

    if (!options.createClient) {
      yield* Effect.tryPromise({
        try: () => checkCodexAuth(binaryPath, options.abortSignal),
        catch: (cause) => new CodexRunnerInputError({ operation: 'check-codex-auth', cause }),
      })
    }
    const commandRunner = options.runCommand ?? runDefaultCommand
    const runWorkspaceCommand: CommandRunner = async (command, args, commandOptions) => {
      throwIfCancelled(options.abortSignal)
      return commandRunner(command, args, {
        ...commandOptions,
        signal: options.abortSignal,
        ...(command === 'git'
          ? {
              timeoutMs: GIT_COMMAND_TIMEOUT_MS,
              env: { ...commandOptions?.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
            }
          : {}),
      })
    }
    yield* prepareCodexCwdEffect(
      adapter,
      runPayload,
      runWorkspaceCommand,
      options.sharedCachePath ?? SHARED_WORKSPACE_CACHE_MOUNT_PATH,
      reportStartupPhase,
    )
    yield* throwIfCancelledEffect(options.abortSignal)
    if (!options.createClient) {
      yield* Effect.tryPromise({
        try: () => checkCodexExecutable(binaryPath, clientOptions.cwd),
        catch: (cause) => new CodexRunnerClientError({ operation: 'check-executable', cause }),
      })
    }
    const appServerStarted = performance.now()
    state.client = yield* createRunnerClientEffect(clientOptions, options)
    reportStartupPhase('app_server_ready', appServerStarted)
    state.readDiff = yield* Effect.promise(() =>
      createWorkspaceDiffReader(clientOptions.cwd ?? null, options.abortSignal),
    )
    const controls = codexSteering?.bind(state.client, Boolean(goal))
    steering?.start()

    const boundary = () =>
      Effect.tryPromise({
        try: () =>
          controls?.boundary(state.finalTurn?.status === 'interrupted', options.abortSignal) ??
          Promise.resolve({ directives: [], prompt: '' }),
        catch: (cause) => new CodexRunnerTurnError({ operation: 'wait-for-steering', cause }),
      })
    const resumeSuspendedGoal = () =>
      Effect.tryPromise({
        try: () => controls?.resumeGoal(options.abortSignal) ?? Promise.resolve(false),
        catch: (cause) => new CodexRunnerTurnError({ operation: 'resume-goal', cause }),
      })
    let pending = yield* boundary()
    let nextPrompt: string | null = pending.prompt ? `${prompt}\n\n${pending.prompt}` : prompt
    let lastExplicitTurnId: string | undefined
    while (true) {
      yield* throwIfCancelledEffect(options.abortSignal, state.threadId, state.turnId)
      if (nextPrompt !== null) {
        const turnStarted = performance.now()
        const response = yield* startTurnStreamEffect(
          state.client,
          nextPrompt,
          {
            model: adapter.model,
            cwd: clientOptions.cwd,
            baseInstructions,
            developerInstructions,
            threadId: state.threadId ?? adapter.threadId,
            effort: state.currentEffort,
            goal: state.threadId ? undefined : goal,
          },
          options.abortSignal,
        ).pipe(
          Effect.tapError(() =>
            Effect.sync(() => steering?.settle(pending.directives, 'rejected', 'Follow-up turn did not start')),
          ),
        )
        if (lastExplicitTurnId === undefined) reportStartupPhase('first_turn_started', turnStarted)
        state.threadId = response.threadId
        state.turnId = lastExplicitTurnId = response.turnId
        codexSteering?.turnStarted(response.threadId, response.turnId)
        steering?.settle(pending.directives, 'applied')
        if (controls) yield* resumeSuspendedGoal()
        const completion = yield* consumeTurnStreamEffect({
          stream: response.stream,
          signal: options.abortSignal,
          threadId: response.threadId,
          turnId: response.turnId,
        })
        codexSteering?.turnCompleted(response.threadId, response.turnId)
        state.finalTurn = completion.turn
        state.responseText = completion.responseText
        state.responseTruncated = completion.responseTruncated
      }
      const threadId = state.threadId!
      const idleResult = yield* waitForThreadIdleEffect(
        state.client,
        threadId,
        options.abortSignal,
        Boolean(steering && state.finalTurn?.status === 'interrupted'),
      )
      if (idleResult?.lastTurn) {
        let finalTurn = idleResult.lastTurn
        state.turnId = finalTurn.id
        if (finalTurn.status === 'completed' && finalTurn.itemsView !== 'full') {
          const readItems = state.client.getTurnItems?.bind(state.client)
          const turnId = finalTurn.id
          if (!readItems) {
            return yield* Effect.fail(
              new CodexRunnerTurnError({
                operation: 'read-turn-items',
                threadId,
                turnId,
                cause: 'Completed turn items are not loaded',
              }),
            )
          }
          const items = yield* Effect.tryPromise({
            try: () => waitWithSignal(readItems(threadId, turnId), options.abortSignal),
            catch: (cause) => new CodexRunnerTurnError({ operation: 'read-turn-items', threadId, turnId, cause }),
          })
          finalTurn = { ...finalTurn, items, itemsView: 'full' }
        }
        state.finalTurn = finalTurn
        const messages = finalTurn.items.flatMap((item) =>
          item.type === 'agentMessage' && item.phase !== 'commentary' ? [item.text] : [],
        )
        if (messages.length > 0 || idleResult.lastTurn.id !== lastExplicitTurnId) {
          const text = redactCredentials(messages.join('\n'))
          state.responseText = text.slice(0, MAX_RESULT_RESPONSE_CHARS)
          state.responseTruncated = text.length > MAX_RESULT_RESPONSE_CHARS
        }
      }

      if (!steering) break
      pending = yield* boundary()
      if (pending.prompt) nextPrompt = pending.prompt
      else if (yield* resumeSuspendedGoal()) nextPrompt = null
      else break
    }
    steering?.seal()
    yield* Effect.promise(() => state.telemetry?.refreshDiff(options.abortSignal) ?? Promise.resolve())

    const terminalError = terminalErrorForTurn(state.finalTurn, state.threadId, state.turnId)
    if (terminalError) {
      yield* Effect.fail(terminalError)
    }

    yield* throwIfCancelledEffect(options.abortSignal, state.threadId, state.turnId)

    if (spec.artifacts?.resultPath) {
      const resultPath = spec.artifacts.resultPath
      yield* Effect.tryPromise({
        try: async () => {
          await ensureFileDirectory(resultPath)
          await writeFile(
            resultPath,
            `${stringifyRunnerOutput(
              {
                schemaVersion: 'agents.proompteng.ai/result/v1',
                threadId: state.threadId,
                turnId: state.turnId,
                responseText: state.responseText,
                responseTruncated: state.responseTruncated,
                trajectory: state.telemetry?.trajectorySummary(),
              },
              2,
            )}\n`,
            { mode: 0o600 },
          )
        },
        catch: (cause) => new CodexRunnerArtifactError({ operation: 'write-result', cause }),
      })
    }

    return 0
  })

export const runCodexAppServerAdapter = async (
  spec: AgentRunnerSpec,
  adapter: CodexAppServerAdapterConfig,
  options: RunCodexAppServerAdapterOptions = {},
): Promise<number> => {
  const startupStarted = performance.now()
  const now = options.now ?? (() => new Date())
  const startedAt = timestampUtc(now)
  const statusPath = spec.artifacts?.statusPath
  const logPath = spec.artifacts?.logPath

  let exitCode = 1
  let errorMessage: string | undefined
  let caughtError: unknown
  const recordError = (error: unknown) => {
    caughtError ??= error
    const message = describeRunnerError(error)
    errorMessage = errorMessage ? `${errorMessage}; ${message}` : message
  }
  const state: CodexAppServerAdapterState = {
    currentEffort: adapter.effort,
    finalTurn: null,
    responseText: '',
    responseTruncated: false,
    outputArtifacts: renderOutputArtifacts(spec.providerSpec?.outputArtifacts, buildTemplateContext(spec)),
    client: null,
    logStream: null,
    telemetry: null,
  }
  const remoteFlush = createRemoteFlushDeadline(options.abortSignal)
  let tracing: ReturnType<typeof createTrajectoryTracing>

  try {
    state.logStream = await openLog(logPath).catch((cause: unknown) => {
      throw new CodexRunnerLogError({ operation: 'open-log', path: logPath, cause })
    })
    const write = (line: string) => {
      state.logStream?.stream.write(line)
      process.stdout.write(line)
    }
    const publishTelemetry = options.publishTelemetry ?? createTelemetryPublisher(process.env, fetch, write)
    const logger: NonNullable<CodexAppServerOptions['logger']> = (level, message, meta) => {
      if (level === 'debug' && process.env.CODEX_LOG_LEVEL !== 'debug') return
      // Notification payloads must go through telemetry, which redacts across chunks.
      write(
        `${stringifyRunnerOutput({
          ts: now().toISOString(),
          level,
          message,
          component: 'codex-app-server-client',
          method: meta?.method,
          id: meta?.id,
          threadId: meta?.threadId,
          turnId: meta?.turnId,
          activeTurnIds: meta?.activeTurnIds,
          inferredTurnId: meta?.inferredTurnId,
          previousTurnId: meta?.previousTurnId,
          status: meta?.status,
          code: meta?.code,
          signal: meta?.signal,
          latencyMs: meta?.latencyMs,
          deltaBytes: meta?.deltaBytes,
        })}\n`,
      )
    }
    const run = process.env.AGENT_RUN_NAME
    if (run)
      tracing = createTrajectoryTracing(process.env, (message) => {
        write(
          `${stringifyRunnerOutput({ ts: now().toISOString(), level: 'warn', component: 'runner-tracing', message })}\n`,
        )
      })
    const reportStartupPhase: ReportStartupPhase = (phase, started, outcome = 'ok') => {
      const finished = performance.now()
      write(
        `${stringifyRunnerOutput({
          ts: now().toISOString(),
          component: 'agent-runner',
          event: {
            type: 'startup_phase',
            phase,
            outcome,
            durationMs: Math.round(finished - started),
            elapsedMs: Math.round(finished - startupStarted),
          },
        })}\n`,
      )
    }
    const diskLimit = Number(process.env.AGENTS_RUNNER_DISK_LIMIT_BYTES)
    state.telemetry = createRunnerTelemetry({
      cwd: adapter.cwd,
      model: adapter.model,
      effort: state.currentEffort,
      now,
      podName: process.env.AGENT_RUN_POD_NAME,
      run: run
        ? {
            name: run,
            provider: spec.provider,
            namespace: process.env.AGENT_RUN_NAMESPACE,
            uid: process.env.AGENT_RUN_UID,
          }
        : undefined,
      tracer: tracing?.tracer,
      signal: options.abortSignal,
      trajectory: {
        readDisk: (signal) => readRunnerDiskUsage(process.env.AGENTS_RUNNER_DISK_SCRATCH, signal),
        diskLimitBytes: Number.isSafeInteger(diskLimit) && diskLimit > 0 ? diskLimit : null,
      },
      readDiff: (signal) => state.readDiff?.(signal) ?? Promise.resolve(null),
      publish: async (snapshot, signal) => {
        const workspaceTmpfsUsedBytes = await readRunnerWorkspaceTmpfsBytes()
        signal?.throwIfAborted()
        if (workspaceTmpfsUsedBytes !== undefined) {
          write(
            `${stringifyRunnerOutput({
              ts: snapshot.heartbeatAt,
              component: 'agent-runner',
              event: { type: 'workspace_usage', workspaceTmpfsUsedBytes },
            })}\n`,
          )
        }
        await publishTelemetry?.(snapshot, signal)
      },
      write,
    })
    const steeringTransport = options.steeringTransport ?? createSteeringTransport(process.env)
    if (steeringTransport) {
      state.steering = createRunnerSteering({
        ...state.telemetry.forSteering(steeringTransport),
        supportsEffort: true,
        signal: options.abortSignal,
        pollIntervalMs: options.steeringPollIntervalMs,
      })
    }
    void state.telemetry.start()
    exitCode = await runCodexEffectPromise(
      runCodexAppServerAdapterEffect({ spec, adapter, options, state, reportStartupPhase, logger }),
    )
  } catch (error) {
    let runnerError = options.abortSignal?.aborted
      ? cancellationErrorFor(options.abortSignal, state.threadId, state.turnId)
      : error
    if (options.abortSignal?.aborted && runnerError instanceof CodexRunnerCancellationError) {
      try {
        await interruptAppServerTurn(state.client, runnerError, state.threadId, state.turnId)
      } catch (interruptError) {
        runnerError = interruptError
      }
    }
    recordError(runnerError)
    state.telemetry?.observe({ method: 'error', params: { error: { message: errorMessage } } })
  } finally {
    const signal = remoteFlush.signal
    await state.steering?.close(signal)
    const stopClient = async () => {
      try {
        if (state.client?.stopAndWait) await waitWithSignal(state.client.stopAndWait(), signal)
        else state.client?.stop?.()
      } catch (cause) {
        return new CodexRunnerClientError({ operation: 'stop-client', cause })
      }
    }
    const finishArtifacts = async () => {
      const log = state.logStream
      state.logStream = null
      if (log) {
        log.stream.end()
        try {
          const error = await waitWithSignal(log.closed, signal)
          if (error) throw error
        } catch (cause) {
          return new CodexRunnerLogError({ operation: 'close-log', path: logPath, cause })
        }
      }
      state.outputArtifacts = withDerivedRunnerLogKey(state.outputArtifacts, Boolean(logPath))
      const upload = options.uploadArtifacts ?? uploadOutputArtifacts
      const uploadMatching = async (isLog: boolean, uploadSignal: AbortSignal) => {
        const artifacts = state.outputArtifacts.filter((artifact) => (artifact.name === 'runner-log') === isLog)
        if (artifacts.length === 0) return
        uploadSignal.throwIfAborted()
        const uploaded = await waitWithSignal(upload(artifacts, { signal: uploadSignal }), uploadSignal)
        state.outputArtifacts = state.outputArtifacts.map(
          (artifact) => uploaded.find((retained) => retained.name === artifact.name) ?? artifact,
        )
      }
      try {
        await uploadMatching(true, signal)
        if (exitCode === 0 && !options.abortSignal?.aborted) {
          await uploadMatching(false, options.abortSignal ?? signal)
        }
      } catch (cause) {
        return new CodexRunnerArtifactError({ operation: 'upload-output-artifacts', cause })
      }
    }
    // The terminal heartbeat is queued synchronously before closing the log for upload.
    if (!options.abortSignal?.aborted) {
      await waitWithSignal(state.telemetry?.refreshDisk(signal) ?? Promise.resolve(), AbortSignal.timeout(800)).catch(
        () => undefined,
      )
    }
    const [telemetry, stopError, artifactError] = await Promise.all([
      state.telemetry?.finish(signal),
      stopClient(),
      finishArtifacts(),
    ]).finally(remoteFlush.dispose)

    if (options.abortSignal?.aborted && !(caughtError instanceof CodexRunnerCancellationError)) {
      const cancellation = cancellationErrorFor(options.abortSignal, state.threadId, state.turnId)
      caughtError = cancellation
      const message = describeRunnerError(cancellation)
      errorMessage = errorMessage ? `${message}; ${errorMessage}` : message
    }
    const cancelled = caughtError instanceof CodexRunnerCancellationError
    if (stopError) recordError(stopError)
    if (artifactError) recordError(artifactError)
    if (cancelled) exitCode = runnerSignalExitCode(describeAbortReason(options.abortSignal?.reason))
    else if (caughtError) exitCode = 1

    const runnerStatus: CodexAppServerRunnerStatus = {
      provider: spec.provider,
      adapter: 'codex-app-server',
      ...(telemetry ? { telemetry } : {}),
      exitCode,
      status: cancelled ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed',
      startedAt,
      finishedAt: timestampUtc(now),
      ...(state.threadId ? { threadId: state.threadId } : {}),
      ...(state.turnId ? { turnId: state.turnId } : {}),
      ...(state.finalTurn?.status ? { turnStatus: state.finalTurn.status } : {}),
      ...(state.finalTurn && state.finalTurn.status !== 'completed'
        ? { turnError: describeTurnError(state.finalTurn) }
        : {}),
      ...(adapter.model ? { model: adapter.model } : {}),
      ...(state.currentEffort ? { effort: state.currentEffort } : {}),
      ...(adapter.cwd !== undefined ? { cwd: adapter.cwd } : {}),
      ...(state.responseText || state.responseTruncated
        ? {
            result: {
              text: state.responseText.slice(0, AGENT_RUNNER_RESULT_PREVIEW_CHARS),
              truncated: state.responseTruncated || state.responseText.length > AGENT_RUNNER_RESULT_PREVIEW_CHARS,
            },
          }
        : {}),
      artifacts: {
        statusPath,
        logPath,
        ...(state.outputArtifacts.length > 0 ? { outputArtifacts: state.outputArtifacts } : {}),
      },
      ...(errorMessage ? { error: errorMessage.slice(0, 640) } : {}),
    }
    try {
      await writeStatus(statusPath, runnerStatus)
    } catch (statusError) {
      if (!caughtError) {
        caughtError = statusError
        errorMessage = describeRunnerError(statusError)
        exitCode = 1
      } else {
        process.stderr.write(`failed to write Codex app-server runner status: ${describeRunnerError(statusError)}\n`)
      }
    }
    state.telemetry?.finishTrace(cancelled ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed')
    await tracing?.close()
  }

  if (caughtError) {
    throw caughtError
  }

  return exitCode
}
