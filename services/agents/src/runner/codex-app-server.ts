import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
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
import {
  applyCodexApprovalLifecycle,
  buildCodexClientCorrelationId,
  extractCodexToolCallFromNotification,
  inspectCodexNativeSession,
  reconcileCodexCompletedTurnResult,
  resolveCodexRecoveryCapabilities,
  summarizeCodexTurnItems,
  type CodexSessionRecoveryOptions,
} from './codex-session-recovery'
import { createCodexSteering } from './codex-steering'
import { readRunnerDiskUsage } from './disk-usage'
import { checkCodexAuth, checkCodexExecutable, checkWorkspaceDirectory, readRunnerInputFile } from './preflight'
import { type CommandOptions, type CommandResult, type CommandRunner, runProcessCommand } from './process-command'
import { redactCredentials, runnerErrorMessage, stringifyRunnerOutput } from '../runner-redact'
import {
  assertJournalSafeCheckpoint,
  computeCanonicalInputDigest,
  DurableSessionRecoveryError,
  EMPTY_STEERING_RECOVERY_STATE,
  evaluateSessionRecovery,
  isDurableSessionRecoveryError,
  resolveDurableWriterFenceFromEnv,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  verifyArtifactBodyIntegrity,
  type LogicalOperationIdentity,
  type NativeSessionInspection,
  type OpaqueArtifactReference,
  type PendingApprovalRecord,
  type SessionCheckpoint,
  type SessionCheckpointStatus,
  type SessionRecoveryRefusalCode,
  type ToolCallIdentity,
  type TurnIdentity,
} from './session-recovery'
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
export const GIT_COMMAND_TIMEOUT_MS = 45_000
export const GIT_CHECKOUT_TIMEOUT_MS = 180_000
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
  reconciliationReason?: SessionRecoveryRefusalCode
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
  readThread?: CodexAppServerClient['readThread']
  listThreadTurns?: CodexAppServerClient['listThreadTurns']
  inspectThreadState?: CodexAppServerClient['inspectThreadState']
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
  recovery?: CodexSessionRecoveryOptions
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
  | DurableSessionRecoveryError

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
  error instanceof CodexRunnerLogError ||
  isDurableSessionRecoveryError(error)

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

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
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

const isCancellationError = (error: unknown): boolean =>
  error instanceof CodexRunnerCancellationError || (error instanceof Error && error.name === 'AbortError')

const NON_TRANSIENT_GIT_CHECKOUT_ERROR_RE =
  /(?:authentication failed|could not read username|permission denied|repository not found|\b401\b|\b403\b|not a git repository|invalid vcs|forbids embedded|requires git credentials|requires a writable git remote|symlink|escapes checkout|unsafe git metadata|disallowed git remote|origin remote mismatch)/i

const TRANSIENT_GIT_CHECKOUT_ERROR_RE =
  /(?:command timed out|timed out|timeout|early eof|unexpected disconnect|connection reset|remote end hung up|tls|ssl|\b502\b|\b503\b|\b504\b|could not resolve host|temporary failure|unable to access|connection refused|rpc failed)/i

const isTransientGitCheckoutError = (error: unknown): boolean => {
  if (isCancellationError(error)) return false
  if (error instanceof Error && error.name === 'TimeoutError') return true
  const message = describeRunnerError(error)
  if (NON_TRANSIENT_GIT_CHECKOUT_ERROR_RE.test(message)) return false
  return TRANSIENT_GIT_CHECKOUT_ERROR_RE.test(message)
}

const cleanupFreshCheckout = async (cwd: string, createdCwd: boolean) => {
  if (createdCwd) {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
    return
  }
  const entries = await readdir(cwd).catch(() => [])
  await Promise.all(
    entries.map((entry) => rm(join(cwd, entry), { recursive: true, force: true }).catch(() => undefined)),
  )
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
    let mirrorFailure: string | null = null
    try {
      const result = await runner(
        'git',
        [...flags, '--depth=1', '--branch', vcs.baseBranch, '--reference', mirror, '--dissociate', cloneUrl, cwd],
        { timeoutMs: GIT_CHECKOUT_TIMEOUT_MS },
      )
      if (result.exitCode === 0) {
        assertCommandSuccess(
          await runner('git', ['remote', 'set-branches', 'origin', '*'], { cwd }),
          'git set-branches',
        )
        return 'shared-mirror'
      }
      mirrorFailure = `exit ${result.exitCode}`
    } catch (error) {
      if (isCancellationError(error)) throw error
      mirrorFailure = describeRunnerError(error)
    }
    console.warn(`[agents] shared mirror clone failed (${mirrorFailure}); retrying from origin`)
    // The destination was empty and --no-checkout writes only .git.
    await rm(join(cwd, '.git'), { recursive: true, force: true })
  }
  assertCommandSuccess(
    await runner('git', [...flags, cloneUrl, cwd], { timeoutMs: GIT_CHECKOUT_TIMEOUT_MS }),
    describeGitRemoteAction(`git clone ${vcs.repository}`),
  )
  return 'origin'
}

const DURABLE_MARKER = '.agents-durable-checkout.json'
const UNSAFE_DURABLE_CFG_RE =
  /^(?:url\..*\.(?:push)?insteadof|credential\.|core\.(?:askpass|sshcommand|gitproxy)|http\..*extraheader|include\.|includeif\.)/i
const lstatOrNull = (p: string) =>
  lstat(p).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : Promise.reject(e)))
const hasSymlink = async (base: string, rels: string[]) =>
  (await Promise.all(rels.map((p) => lstatOrNull(join(base, p))))).some((i) => i?.isSymbolicLink())
const isDurableWorkspace = (cwd: string) => {
  const cfg = nonEmptyString(process.env.AGENTS_DURABLE_WORKSPACE)
  if (!cfg || process.env.AGENTS_SWARM_WORKSPACE === cwd || !isAbsolute(cfg) || !isAbsolute(cwd)) return false
  return resolve(cfg) === resolve(cwd)
}
const readRegularFile = async (p: string) => {
  const info = await lstatOrNull(p)
  if (!info) return null
  if (!info.isFile() || info.size > 4096) throw new Error(`Workspace file ${p} is invalid`)
  return readFile(p, 'utf8')
}
function withDurableGit(runner: CommandRunner, cwd: string): CommandRunner {
  const safe = 'core.hooksPath=/dev/null core.fsmonitor=false core.pager=cat protocol.ext.allow=never gc.auto=0'
  const prefix = safe.split(' ').flatMap((kv) => ['-c', kv])
  return async (cmd, args, opts) => {
    if (cmd !== 'git') return runner(cmd, args, opts)
    const p = dirname(resolve(cwd))
    const r = await realpath(cwd).then(dirname, () => '')
    const ceil = r && r !== p ? `${p}${delimiter}${r}` : p
    const env = { ...opts?.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_CEILING_DIRECTORIES: ceil }
    return runner(cmd, [...prefix, ...args], { ...opts, timeoutMs: opts?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS, env })
  }
}
const verifyDurableCheckout = async (cwd: string, repo: string, url: string, git: CommandRunner, init: boolean) => {
  const gitDir = join(cwd, '.git')
  if (!(await lstatOrNull(gitDir))?.isDirectory()) throw new Error(`Durable workspace ${gitDir} must be a directory`)
  const head = await readRegularFile(join(gitDir, 'HEAD'))
  const ref = head?.trim().startsWith('ref:') ? head.trim().slice(4).trim() : null
  const parts = ref ? ref.split('/') : []
  const badRef = Boolean(ref && (!ref.startsWith('refs/') || ref.includes('\\') || ref.includes('\0')))
  if (badRef || parts.some((s) => !s || s === '.' || s.includes('..')))
    throw new Error(`Durable workspace HEAD ref "${ref}" is unsafe`)
  const entries = await readdir(gitDir)
  const fixed = 'objects/info refs/heads refs/remotes refs/remotes/origin'.split(' ')
  const refParts = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  const alt = await lstatOrNull(join(gitDir, 'objects/info/alternates'))
  const bad = entries.some((e) => e === 'commondir' || e === 'gitdir') || Boolean(alt)
  if (bad || (await hasSymlink(gitDir, [...entries, ...fixed, ...refParts])))
    throw new Error(`Durable workspace ${gitDir} has unsafe git metadata`)
  const marker = JSON.stringify({ version: 1, repository: repo })
  if (!init && (await readRegularFile(join(gitDir, DURABLE_MARKER)))?.trim() !== marker)
    throw new Error(`Durable workspace ${cwd} is partial, unconfirmed, or foreign`)
  const revFlags =
    'rev-parse --git-dir --git-common-dir --is-inside-work-tree --is-bare-repository --show-toplevel --verify HEAD^{commit}'
  const rev = await git('git', revFlags.split(' '), { cwd })
  assertCommandSuccess(rev, 'git rev-parse (durable workspace must be a valid git checkout)')
  const [rGit, rCommon, inTree, bare, top, sha] = rev.stdout.trim().split(/\r?\n/)
  if (!sha || inTree !== 'true' || bare !== 'false') throw new Error(`Durable workspace ${cwd} is not a valid checkout`)
  const toReal = [cwd, gitDir, resolve(cwd, rGit!), resolve(cwd, rCommon!), top!]
  const [eCwd, eGit, aGit, aCommon, aTop] = await Promise.all(toReal.map((p) => realpath(p)))
  if (aGit !== eGit || aCommon !== eGit || aTop !== eCwd) throw new Error(`Durable workspace ${cwd} escapes checkout`)
  const cfg = await git('git', ['config', '--local', '--null', '--list'], { cwd })
  assertCommandSuccess(cfg, 'git config (durable workspace git config must be readable)')
  const origins: string[] = []
  for (const item of cfg.stdout.split('\0').filter(Boolean)) {
    const [k, v = ''] = item.split(/\n([\s\S]*)/)
    if (UNSAFE_DURABLE_CFG_RE.test(k!) || (k === 'remote.origin.pushurl' && v !== url))
      throw new Error(`Durable workspace ${cwd} has disallowed git remote or credential config`)
    if (k === 'remote.origin.url') origins.push(v)
  }
  if (origins.length !== 1 || origins[0] !== url) throw new Error(`Durable workspace ${cwd} origin remote mismatch`)
  if (!init) return
  if (!(await lstatOrNull(join(gitDir, 'index')))?.isFile() || (await lstatOrNull(join(gitDir, 'index.lock'))))
    throw new Error(`Durable workspace ${cwd} initial checkout is incomplete`)
  const tmp = join(gitDir, `${DURABLE_MARKER}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    await writeFile(tmp, `${marker}\n`, { flag: 'wx', mode: 0o600 })
    await rename(tmp, join(gitDir, DURABLE_MARKER))
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

const ensureVcsCheckout = async (cwd: string, vcs: VcsWorkspaceContext, cacheRoot: string, runner: CommandRunner) => {
  const cloneUrl = resolveCloneUrl(vcs)
  const durable = isDurableWorkspace(cwd)
  if (durable) {
    const u = URL.parse(cloneUrl)
    if (u && (u.password || (/^https?:$/.test(u.protocol) && u.username)))
      throw new Error('Durable VCS checkout forbids embedded URL credentials; use token env or GIT_ASKPASS')
    runner = withDurableGit(runner, cwd)
  }
  await ensureGitAskpass()
  const gitDir = join(cwd, '.git')

  const completeCheckout = async (source: CheckoutSource) => {
    // Fresh clones already negotiated refs with origin, even when a mirror supplied objects.
    if (source === 'existing' || !(await hasRemoteBranch(runner, cwd, vcs.baseBranch))) {
      await fetchBranch(runner, cwd, vcs.baseBranch, { required: true })
    }
    const headBranch = vcs.headBranch ?? vcs.baseBranch
    const fetchedHead =
      headBranch === vcs.baseBranch ||
      (source === 'origin'
        ? await hasRemoteBranch(runner, cwd, headBranch)
        : await fetchBranch(runner, cwd, headBranch, { required: false }))
    const checkoutRef = fetchedHead ? `refs/remotes/origin/${headBranch}` : `refs/remotes/origin/${vcs.baseBranch}`

    if (vcs.writeEnabled) {
      assertCommandSuccess(
        await runner('git', ['checkout', '-B', headBranch, checkoutRef], { cwd, timeoutMs: GIT_CHECKOUT_TIMEOUT_MS }),
        `git checkout ${headBranch}`,
      )
    } else {
      assertCommandSuccess(
        await runner('git', ['checkout', '--detach', checkoutRef], { cwd, timeoutMs: GIT_CHECKOUT_TIMEOUT_MS }),
        `git checkout ${checkoutRef}`,
      )
    }
    if (durable) await verifyDurableCheckout(cwd, vcs.repository, cloneUrl, runner, true)
    return source
  }

  if (durable ? (await lstatOrNull(gitDir)) !== null : await pathExists(gitDir)) {
    await checkWorkspaceDirectory(cwd)
    if (durable) return verifyDurableCheckout(cwd, vcs.repository, cloneUrl, runner, false).then(() => 'existing')
    assertCommandSuccess(
      await runner('git', ['remote', 'set-url', 'origin', cloneUrl], { cwd }),
      'git remote set-url origin (the workspace must be a valid checkout with an origin remote)',
    )
    if (process.env.AGENTS_SWARM_WORKSPACE === cwd) {
      // A replacement runner owns the same PVC. Never reset away unlanded commits.
      if (vcs.writeEnabled) {
        const head = vcs.headBranch ?? vcs.baseBranch
        assertCommandSuccess(
          await runner('git', ['checkout', head], { cwd, timeoutMs: GIT_CHECKOUT_TIMEOUT_MS }),
          `git checkout ${head}`,
        )
      }
      return 'existing'
    }
    return completeCheckout('existing')
  }

  await mkdir(dirname(cwd), { recursive: true })
  const cwdExistedBeforeCheckout = await pathExists(cwd)
  if (cwdExistedBeforeCheckout) {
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

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const source = await cloneWorkspace(cwd, vcs, cloneUrl, cacheRoot, runner)
      return await completeCheckout(source)
    } catch (error) {
      // Only clean partial artifacts we created during a fresh checkout into an empty workspace.
      await cleanupFreshCheckout(cwd, !cwdExistedBeforeCheckout)
      if (attempt < 2 && isTransientGitCheckoutError(error)) {
        console.warn(
          `[agents] fresh git checkout failed transiently (${describeRunnerError(error)}); retrying once cleanly`,
        )
        continue
      }
      throw error
    }
  }
  throw new Error('Unexpected fresh git checkout retry termination')
}

const installWorkspaceContextDependencies = async (cwd: string, cacheRoot: string, runner: CommandRunner) => {
  if (
    !(await isDirectory(cacheRoot).catch(() => false)) ||
    (await pathExists(join(cwd, 'node_modules'))) ||
    !(await pathExists(join(cwd, 'bun.lock'))) ||
    !(await pathExists(join(cwd, 'services/memories/package.json')))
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
    lockedVersions = readLockedOxVersions(await readFile(join(cwd, 'bun.lock'), 'utf8'))
  } catch {
    return
  }

  const nodeModulesDir = join(cwd, 'node_modules')
  const binDir = join(nodeModulesDir, '.bin')
  const needed: (typeof SHARED_OX_TOOLS)[number][] = []
  for (const name of SHARED_OX_TOOLS) {
    if (lockedVersions[name] !== cachedVersions[name]) continue
    const existingBin = await lstat(join(binDir, name)).then(
      () => true,
      () => false,
    )
    const existingPkg = await lstat(join(nodeModulesDir, name)).then(
      () => true,
      () => false,
    )
    if (existingBin && existingPkg) continue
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
  const privateOxModules = join(nodeModulesDir, '.agents-ox-tools')
  try {
    await mkdir(binDir, { recursive: true })
    const alreadyCopied = await lstat(privateOxModules).then(
      () => true,
      () => false,
    )
    if (!alreadyCopied) {
      try {
        await cp(join(oxRoot, 'node_modules'), privateOxModules, { recursive: true, verbatimSymlinks: true })
      } catch (error) {
        await rm(privateOxModules, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    }
    for (const name of needed) {
      const binLinkPath = join(binDir, name)
      const binExists = await lstat(binLinkPath).then(
        () => true,
        () => false,
      )
      if (!binExists) await symlink(join(privateOxModules, name, 'bin', name), binLinkPath)
      const pkgLinkPath = join(nodeModulesDir, name)
      const pkgExists = await lstat(pkgLinkPath).then(
        () => true,
        () => false,
      )
      if (!pkgExists) await symlink(join(privateOxModules, name), pkgLinkPath)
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
  const durable = isDurableWorkspace(cwd)
  if (durable && (await lstatOrNull(cwd))?.isSymbolicLink()) throw new Error(`Durable workspace ${cwd} is a symlink`)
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
      const tools =
        'bun.lock node_modules node_modules/.bin node_modules/.agents-ox-tools node_modules/oxfmt node_modules/oxlint services services/memories'
      const skip = durable && (await hasSymlink(cwd, [...tools.split(' '), 'services/memories/package.json']))
      const bunOutcome = skip ? 'skipped' : await installWorkspaceContextDependencies(cwd, cacheRoot, runner)
      reportStartupPhase('bun_bootstrap', bunStarted, bunOutcome)
      if (!skip) await linkSharedOxTools(cwd, cacheRoot)
    }
    return
  }

  if (!(await pathExists(cwd))) await mkdir(cwd, { recursive: true })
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
  now,
}: {
  spec: AgentRunnerSpec
  adapter: CodexAppServerAdapterConfig
  options: RunCodexAppServerAdapterOptions
  state: CodexAppServerAdapterState
  reportStartupPhase: ReportStartupPhase
  logger: CodexAppServerOptions['logger']
  now: () => Date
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

    const recovery = options.recovery
    const recoveryFence = recovery ? resolveDurableWriterFenceFromEnv(process.env, recovery.fence) : null
    const recoveryCapabilities = recovery ? resolveCodexRecoveryCapabilities(recovery) : null
    const inspectNative = recovery?.inspectNativeSession ?? inspectCodexNativeSession
    let checkpointRevision: string | null = null
    let checkpointState: SessionCheckpoint | null = null
    let checkpointTurns: TurnIdentity[] = []
    let pendingApprovals: PendingApprovalRecord[] = []
    let currentResultRef: OpaqueArtifactReference | undefined
    let currentOperation: LogicalOperationIdentity | undefined
    let writerFenceRejected = false
    let activeTurnToolCalls = new Map<string, ToolCallIdentity>()
    let checkpointChain: Promise<void> = Promise.resolve()
    let checkpointAsyncError: unknown

    const isFenceRejectionCode = (code: SessionRecoveryRefusalCode) =>
      code === 'stale_writer_fence' ||
      code === 'fence_agent_run_mismatch' ||
      code === 'fence_workspace_mismatch' ||
      code === 'provider_mismatch'

    const saveRecoveryCheckpoint = async (
      status: SessionCheckpointStatus,
      patch?: { readonly refusalReason?: SessionRecoveryRefusalCode; readonly signal?: AbortSignal },
    ): Promise<void> => {
      if (!recovery || !recoveryFence || !recoveryCapabilities || writerFenceRejected) return
      const checkpoint: SessionCheckpoint = {
        schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
        provider: 'codex-app-server',
        fence: recoveryFence,
        ...(state.threadId ? { conversationId: state.threadId } : {}),
        status,
        ...(currentResultRef ? { resultRef: currentResultRef } : {}),
        ...(currentOperation ? { currentOperation } : {}),
        turns: checkpointTurns,
        steering: state.steering?.exportRecoveryState() ?? checkpointState?.steering ?? EMPTY_STEERING_RECOVERY_STATE,
        pendingApprovals,
        capabilities: recoveryCapabilities,
        updatedAt: now().toISOString(),
        ...(patch?.refusalReason ? { refusalReason: patch.refusalReason } : {}),
      }
      try {
        const saved = await recovery.checkpointStore.save(checkpoint, {
          expectedRevision: checkpointRevision,
          signal: patch?.signal ?? options.abortSignal,
        })
        checkpointRevision = saved.revision
        checkpointState = saved.checkpoint
      } catch (error) {
        if (isDurableSessionRecoveryError(error) && isFenceRejectionCode(error.code)) {
          writerFenceRejected = true
        }
        throw error
      }
    }

    const runRecoveryEffect = <A>(fn: () => Promise<A>) =>
      Effect.tryPromise({
        try: fn,
        catch: (cause) =>
          isCodexRunnerError(cause)
            ? cause
            : new CodexRunnerTurnError({
                operation: 'start-turn',
                threadId: state.threadId,
                turnId: state.turnId,
                cause,
              }),
      })

    if (recovery && recoveryFence) {
      yield* runRecoveryEffect(async () => {
        const loaded = await recovery.checkpointStore.load(recoveryFence, options.abortSignal)
        if (!loaded) return
        assertJournalSafeCheckpoint(loaded.checkpoint)
        checkpointRevision = loaded.revision
        checkpointState = loaded.checkpoint
        checkpointTurns = [...loaded.checkpoint.turns]
        pendingApprovals = [...loaded.checkpoint.pendingApprovals]
        currentResultRef = loaded.checkpoint.resultRef
        currentOperation = loaded.checkpoint.currentOperation
        if (loaded.checkpoint.conversationId) {
          state.threadId = loaded.checkpoint.conversationId
        }
        state.steering?.hydrateRecoveryState(loaded.checkpoint.steering)
      })
    }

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
        if (recovery) {
          const tool = extractCodexToolCallFromNotification(notification)
          if (tool) activeTurnToolCalls.set(tool.toolCallId, tool)
        }
      },
      ...(recovery && recoveryFence
        ? {
            onApprovalLifecycle: (event) => {
              pendingApprovals = applyCodexApprovalLifecycle(pendingApprovals, event, {
                attemptGeneration: recoveryFence.attemptGeneration,
                operationId: currentOperation?.operationId,
                nowIso: now().toISOString(),
              })
              checkpointChain = checkpointChain
                .then(() => saveRecoveryCheckpoint(event.phase === 'requested' ? 'waiting_for_approval' : 'running'))
                .catch((error) => {
                  checkpointAsyncError ??= error
                })
            },
          }
        : {}),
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
              timeoutMs: commandOptions?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS,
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
    if (recovery && recoveryFence && !checkpointState) {
      yield* runRecoveryEffect(() => saveRecoveryCheckpoint('idle'))
    }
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
    let turnCounter = 0
    let skipResultCheckpoint = false
    while (true) {
      yield* throwIfCancelledEffect(options.abortSignal, state.threadId, state.turnId)
      if (nextPrompt !== null) {
        const operationId = turnCounter === 0 ? (recovery?.operationId ?? 'turn-1') : `steering-turn-${turnCounter + 1}`
        turnCounter += 1
        let activeTurnIndex: number | undefined
        let clientUserMessageId: string | undefined
        let reconciledWithoutStart = false

        if (recovery && recoveryFence && recoveryCapabilities) {
          const preparation = yield* runRecoveryEffect(async () => {
            if (checkpointState?.steering.paused && !steering) {
              throw new DurableSessionRecoveryError(
                'needs_reconciliation',
                'Recovered Codex session is paused without an active steering transport to lift the pause gate',
              )
            }
            const inputDigest = computeCanonicalInputDigest({
              provider: spec.provider,
              adapter: 'codex-app-server',
              model: adapter.model ?? null,
              effort: state.currentEffort ?? null,
              cwd: clientOptions.cwd ?? null,
              operationId,
              prompt: nextPrompt,
            })
            const operation: LogicalOperationIdentity = {
              agentRunUid: recoveryFence.agentRunUid,
              operationId,
              inputDigest,
            }

            let resultBodyVerified = false
            let reusedResult:
              | { threadId?: string; turnId?: string; responseText: string; responseTruncated: boolean }
              | undefined
            const matchedCompletedTurn = checkpointState?.turns.findLast(
              (turn) => turn.operationId === operationId && turn.status === 'completed',
            )
            const matchedCurrentOp =
              checkpointState?.currentOperation?.operationId === operationId
                ? checkpointState.currentOperation
                : undefined
            const matchingResultRef = matchedCurrentOp
              ? (matchedCompletedTurn?.resultRef ?? checkpointState?.resultRef)
              : matchedCompletedTurn?.resultRef
            const inputDigestMatches =
              (!matchedCurrentOp || matchedCurrentOp.inputDigest === inputDigest) &&
              (!matchedCompletedTurn || matchedCompletedTurn.inputDigest === inputDigest)
            const isCompletedOperation =
              Boolean(matchedCompletedTurn || (matchedCurrentOp && checkpointState?.status === 'completed')) &&
              checkpointState?.status !== 'needs_reconciliation'

            if (isCompletedOperation && inputDigestMatches && matchingResultRef) {
              if (!recovery.checkpointStore.getResultBlob) {
                throw new DurableSessionRecoveryError(
                  'missing_result_body',
                  `Completed operation ${operationId} cannot verify its result body without getResultBlob`,
                )
              }
              const rawBody = await recovery.checkpointStore.getResultBlob(
                { fence: recoveryFence, ref: matchingResultRef },
                options.abortSignal,
              )
              const verifiedBytes = verifyArtifactBodyIntegrity(rawBody, matchingResultRef, 'result')
              let parsedBody: unknown
              try {
                parsedBody = JSON.parse(new TextDecoder().decode(verifiedBytes))
              } catch (error) {
                throw new DurableSessionRecoveryError(
                  'result_digest_mismatch',
                  `Verified result body for operation ${operationId} is not valid JSON`,
                  { cause: error },
                )
              }
              if (!isRecord(parsedBody) || typeof parsedBody.responseText !== 'string') {
                throw new DurableSessionRecoveryError(
                  'result_digest_mismatch',
                  `Verified result body for operation ${operationId} is missing responseText`,
                )
              }
              reusedResult = {
                threadId: nonEmptyString(parsedBody.threadId) ?? checkpointState?.conversationId,
                turnId: nonEmptyString(parsedBody.turnId) ?? matchedCompletedTurn?.turnId,
                responseText: parsedBody.responseText,
                responseTruncated: parsedBody.responseTruncated === true,
              }
              resultBodyVerified = true
            }

            const candidateThreadId = checkpointState?.conversationId ?? state.threadId ?? adapter.threadId
            let nativeState: NativeSessionInspection | null = null
            if (candidateThreadId && !resultBodyVerified) {
              if (recoveryCapabilities.nativeStateInspection) {
                nativeState = await inspectNative({
                  client: state.client!,
                  threadId: candidateThreadId,
                  signal: options.abortSignal,
                })
              } else {
                nativeState = {
                  provider: 'codex-app-server',
                  available: false,
                  unavailableReason: 'native_state_inspection_disabled',
                  conversationId: candidateThreadId,
                  sessionExists: false,
                  waitingOnApproval: false,
                  waitingOnUserInput: false,
                  unresolvedToolCallIds: [],
                  observedOperationCorrelationIds: [],
                }
              }
            }

            const decision = evaluateSessionRecovery({
              capabilities: recoveryCapabilities,
              fence: recoveryFence,
              operation,
              checkpoint: checkpointState,
              explicitResumeConversationId: state.threadId ?? adapter.threadId,
              nativeState,
              resultBodyVerified,
              canReadAuthoritativeTurnResult: Boolean(state.client?.getTurnItems),
              inProcessPendingDirectiveIds: pending.directives.map((directive) => directive.id),
            })

            if (decision.action === 'refuse') {
              if (isFenceRejectionCode(decision.code)) {
                writerFenceRejected = true
              } else if (decision.canPersistNeedsReconciliation && checkpointState) {
                await saveRecoveryCheckpoint('needs_reconciliation', { refusalReason: decision.code })
              }
              throw new DurableSessionRecoveryError(decision.code, decision.message)
            }

            return { decision, operation, reusedResult }
          })

          if (preparation.decision.action === 'reuse_completed_result' && preparation.reusedResult) {
            state.threadId = preparation.reusedResult.threadId ?? preparation.decision.conversationId ?? state.threadId
            state.turnId = preparation.reusedResult.turnId ?? state.turnId
            state.responseText = preparation.reusedResult.responseText
            state.responseTruncated = preparation.reusedResult.responseTruncated
            skipResultCheckpoint = true
            break
          }

          if (preparation.decision.action === 'reconcile_completed_turn') {
            const reconciledThreadId = preparation.decision.conversationId
            const reconciledTurnId = preparation.decision.turnId
            if (!reconciledTurnId) {
              return yield* Effect.fail(
                new DurableSessionRecoveryError(
                  'ambiguous_turn_start',
                  `Reconciled Codex turn for operation ${operationId} is missing an authoritative turnId`,
                ),
              )
            }
            const reconciled = yield* runRecoveryEffect(() =>
              reconcileCodexCompletedTurnResult({
                client: state.client!,
                threadId: reconciledThreadId,
                turnId: reconciledTurnId,
                signal: options.abortSignal,
              }),
            )
            state.threadId = reconciledThreadId
            state.turnId = lastExplicitTurnId = reconciledTurnId
            state.responseText = reconciled.responseText
            state.responseTruncated = reconciled.responseTruncated
            currentOperation = preparation.operation
            const matchedIdx = checkpointTurns.findLastIndex((turn) => turn.operationId === operationId)
            if (matchedIdx >= 0 && checkpointTurns[matchedIdx]) {
              checkpointTurns[matchedIdx] = {
                ...checkpointTurns[matchedIdx]!,
                turnId: reconciledTurnId,
                status: 'completed',
                finishedAt: now().toISOString(),
                toolCalls: reconciled.toolCalls,
              }
            }
            yield* runRecoveryEffect(() => saveRecoveryCheckpoint('idle'))
            reconciledWithoutStart = true
          } else {
            if (preparation.decision.action === 'resume_turn') {
              state.threadId = preparation.decision.conversationId
            }
            clientUserMessageId = buildCodexClientCorrelationId(recoveryFence.agentRunUid, operationId)
            currentOperation = preparation.operation
            activeTurnToolCalls = new Map()
            activeTurnIndex = checkpointTurns.length
            checkpointTurns.push({
              operationId: preparation.operation.operationId,
              inputDigest: preparation.operation.inputDigest,
              turnSequence: activeTurnIndex + 1,
              status: 'starting',
              clientCorrelationId: clientUserMessageId,
              startedAt: now().toISOString(),
              toolCalls: [],
            })
            yield* runRecoveryEffect(() => saveRecoveryCheckpoint('starting'))
          }
        }

        if (!reconciledWithoutStart) {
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
              ...(clientUserMessageId ? { clientUserMessageId } : {}),
            },
            options.abortSignal,
          ).pipe(
            Effect.tapError(() =>
              Effect.promise(() => checkpointChain.catch(() => undefined)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => steering?.settle(pending.directives, 'rejected', 'Follow-up turn did not start')),
                ),
              ),
            ),
          )
          if (lastExplicitTurnId === undefined) reportStartupPhase('first_turn_started', turnStarted)
          state.threadId = response.threadId
          state.turnId = lastExplicitTurnId = response.turnId
          if (recovery && activeTurnIndex !== undefined && checkpointTurns[activeTurnIndex]) {
            checkpointTurns[activeTurnIndex] = {
              ...checkpointTurns[activeTurnIndex]!,
              turnId: response.turnId,
              status: 'in_progress',
            }
            yield* runRecoveryEffect(() => saveRecoveryCheckpoint('running'))
          }
          codexSteering?.turnStarted(response.threadId, response.turnId)
          steering?.settle(pending.directives, 'applied')
          if (controls) yield* resumeSuspendedGoal()
          const completion = yield* consumeTurnStreamEffect({
            stream: response.stream,
            signal: options.abortSignal,
            threadId: response.threadId,
            turnId: response.turnId,
          }).pipe(Effect.tapError(() => Effect.promise(() => checkpointChain.catch(() => undefined))))
          codexSteering?.turnCompleted(response.threadId, response.turnId)
          state.finalTurn = completion.turn
          state.responseText = completion.responseText
          state.responseTruncated = completion.responseTruncated
        }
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

      if (recovery && checkpointTurns.length > 0) {
        yield* runRecoveryEffect(async () => {
          await checkpointChain
          if (checkpointAsyncError) {
            const asyncError = checkpointAsyncError
            checkpointAsyncError = undefined
            throw asyncError
          }
          const latestIndex = checkpointTurns.length - 1
          const latestTurnRecord = checkpointTurns[latestIndex]
          if (latestTurnRecord && latestTurnRecord.status !== 'completed') {
            const finalItemsSummary =
              state.finalTurn?.itemsView === 'full' ? summarizeCodexTurnItems(state.finalTurn.items).toolCalls : null
            const mergedToolCalls = finalItemsSummary ?? [...activeTurnToolCalls.values()]
            const hasUnfinishedTool = mergedToolCalls.some(
              (tool) => tool.status === 'in_progress' || tool.status === 'unknown',
            )
            const nextStatus: TurnIdentity['status'] = hasUnfinishedTool
              ? 'unknown'
              : state.finalTurn?.status === 'failed'
                ? 'failed'
                : state.finalTurn?.status === 'interrupted'
                  ? 'interrupted'
                  : state.finalTurn?.status === 'inProgress'
                    ? 'in_progress'
                    : 'completed'
            checkpointTurns[latestIndex] = {
              ...latestTurnRecord,
              ...(state.turnId ? { turnId: state.turnId } : {}),
              status: nextStatus,
              finishedAt: now().toISOString(),
              toolCalls: mergedToolCalls,
            }
            const nextCheckpointStatus: SessionCheckpointStatus = hasUnfinishedTool
              ? 'needs_reconciliation'
              : nextStatus === 'completed'
                ? 'idle'
                : nextStatus === 'interrupted'
                  ? steering && !options.abortSignal?.aborted
                    ? 'idle'
                    : 'cancelled'
                  : 'failed'
            await saveRecoveryCheckpoint(
              nextCheckpointStatus,
              hasUnfinishedTool ? { refusalReason: 'unresolved_tool_calls' } : undefined,
            )
            if (hasUnfinishedTool) {
              steering?.seal()
              throw new DurableSessionRecoveryError(
                'unresolved_tool_calls',
                'Codex app-server turn ended with unresolved tool call(s) requiring reconciliation',
              )
            }
          }
        })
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
      if (recovery && terminalError instanceof CodexRunnerCancellationError) {
        yield* runRecoveryEffect(async () => {
          const currentStatus = checkpointState?.status
          if (currentStatus && currentStatus !== 'cancelled' && currentStatus !== 'needs_reconciliation') {
            await saveRecoveryCheckpoint('cancelled')
          }
        })
      }
      yield* Effect.fail(terminalError)
    }

    yield* throwIfCancelledEffect(options.abortSignal, state.threadId, state.turnId)

    const resultPayload = {
      schemaVersion: 'agents.proompteng.ai/result/v1',
      threadId: state.threadId,
      turnId: state.turnId,
      responseText: state.responseText,
      responseTruncated: state.responseTruncated,
      trajectory: state.telemetry?.trajectorySummary(),
    }

    if (recovery && recoveryFence && !skipResultCheckpoint) {
      yield* runRecoveryEffect(async () => {
        if (recovery.checkpointStore.putResultBlob && currentOperation) {
          currentResultRef = await recovery.checkpointStore.putResultBlob(
            {
              fence: recoveryFence,
              operationId: currentOperation.operationId,
              body: new TextEncoder().encode(`${stringifyRunnerOutput(resultPayload, 2)}\n`),
              contentType: 'application/json',
            },
            options.abortSignal,
          )
          const latestIdx = checkpointTurns.findLastIndex((turn) => turn.operationId === currentOperation?.operationId)
          if (latestIdx >= 0 && checkpointTurns[latestIdx]) {
            checkpointTurns[latestIdx] = {
              ...checkpointTurns[latestIdx]!,
              resultRef: currentResultRef,
            }
          }
        }
        await saveRecoveryCheckpoint('completed')
      })
    }

    if (spec.artifacts?.resultPath) {
      const resultPath = spec.artifacts.resultPath
      yield* Effect.tryPromise({
        try: async () => {
          await ensureFileDirectory(resultPath)
          await writeFile(resultPath, `${stringifyRunnerOutput(resultPayload, 2)}\n`, { mode: 0o600 })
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
      runCodexAppServerAdapterEffect({ spec, adapter, options, state, reportStartupPhase, logger, now }),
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
      ...(isDurableSessionRecoveryError(caughtError) ? { reconciliationReason: caughtError.code } : {}),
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
