import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureFileDirectory } from '../../scripts/codex/lib/fs'
import {
  canonicalizeAgyModelIdentifier,
  resolveAgyExecutionConfig,
  type AgyOrchestratorStatus,
  type ResolvedAgyExecutionConfig,
} from '../agy-model'
import { AGENT_RUNNER_RESULT_PREVIEW_CHARS, type AgentRunnerResultPreview } from '../runner-result'
import { withDerivedRunnerLogKey } from '../runner-artifacts'
import { encodeRunnerStatus } from '../runner-status'
import { type RunnerTelemetry } from '../runner-telemetry'
import { SHARED_WORKSPACE_CACHE_MOUNT_PATH } from '../workspace-cache'

import { uploadOutputArtifacts } from './artifact-upload'
import {
  exportAgyNativeSessionState,
  inspectAgyNativeSession,
  readAgyObservedOrchestratorModels,
  resolveAgyRecoveryCapabilities,
  restoreAgyNativeSessionState,
  type AgyObservedOrchestratorModels,
  type AgySessionRecoveryOptions,
} from './agy-session-recovery'
import {
  describeRunnerError,
  ensureGitAskpass,
  GIT_COMMAND_TIMEOUT_MS,
  prepareRunnerWorkspace,
  readRunnerSystemPrompt,
  readRunnerWorkspaceTmpfsBytes,
  runDefaultCommand,
  type CommandRunner,
  type ReportStartupPhase,
} from './codex-app-server'
import { detachRunnerProcess, RUNNER_PROCESS_TERM_GRACE_MS, signalRunnerProcess } from './process-command'
import { redactCredentials, stringifyRunnerOutput } from '../runner-redact'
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
import { createRemoteFlushDeadline, waitWithSignal } from './shutdown'
import {
  asNumber,
  asString,
  buildTemplateContext,
  isRecord,
  renderOutputArtifacts,
  type AgentProviderOutputArtifact,
  type AgentRunnerSpec,
  type AgyCliAdapterConfig,
} from './spec'
import { createRunnerTelemetry, createTelemetryPublisher } from './telemetry'
import { createRunnerSteering, createSteeringTransport, steeringPrompt, type SteeringTransport } from './steering'
import { createWorkspaceDiffReader } from './workspace-diff'

export const DEFAULT_AGY_BINARY_PATH = '/usr/local/bin/agy'
export const DEFAULT_AGY_CREDENTIALS_ENV_VAR = 'GOOGLE_APPLICATION_CREDENTIALS_JSON'

const AGY_NON_ADC_PAID_MODEL_ENV_VARS = new Set([
  'AGY_ACP_ENABLE_GATEWAY_AUTH',
  'AGY_BUSINESS_PAYGO_TIER',
  'AGY_CDE_ENTERPRISE_AUTH',
  'AGY_CDE_SEAMLESS_AUTH',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
])

const AGY_ADC_AND_CLOUD_ENV_VARS = new Set([
  'AGY_ADC_AUTH',
  'CLOUD_ML_REGION',
  'GCE_METADATA_HOST',
  'GCLOUD_PROJECT',
  'GCP_PROJECT',
  'GEMINI_DEFAULT_PROJECT',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_CLOUD_REGION',
  'GOOGLE_CREDENTIALS',
  'GOOGLE_GENAI_API_VERSION',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_VERTEX_BASE_URL',
  'VERTEX_AI_MODEL',
  'VERTEX_BASE_URL',
])

const AGY_NON_ADC_PAID_MODEL_ENV_PREFIXES = ['AGY_LLM_GATEWAY_'] as const
const AGY_SUBSCRIPTION_BLOCKED_ENV_PREFIXES = ['AGY_LLM_GATEWAY_', 'CLOUDSDK_'] as const

const AGY_PAID_SETTINGS_KEYS = new Set([
  'adcauth',
  'adcauthmode',
  'apikey',
  'auth',
  'authmethod',
  'authtype',
  'gateway',
  'gcpprojectid',
  'modelprovider',
  'previousauthmethod',
  'projectid',
  'quotaproject',
  'quotaprojectid',
  'vertex',
])

const isNonAdcPaidGoogleModelEnvVar = (key: string): boolean =>
  AGY_NON_ADC_PAID_MODEL_ENV_VARS.has(key) ||
  AGY_NON_ADC_PAID_MODEL_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))

const isPaidGoogleModelEnvVar = (key: string): boolean =>
  AGY_NON_ADC_PAID_MODEL_ENV_VARS.has(key) ||
  AGY_ADC_AND_CLOUD_ENV_VARS.has(key) ||
  AGY_SUBSCRIPTION_BLOCKED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))

const containsPaidSettingsKey = (value: unknown, seen = new Set<unknown>()): boolean => {
  if (typeof value !== 'object' || value === null || seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsPaidSettingsKey(item, seen))
  }
  for (const [key, nested] of Object.entries(value)) {
    if (AGY_PAID_SETTINGS_KEYS.has(key.toLowerCase().replaceAll('_', ''))) {
      return true
    }
    if (containsPaidSettingsKey(nested, seen)) {
      return true
    }
  }
  return false
}

const MAX_RESULT_RESPONSE_CHARS = 64_000
const MAX_STDERR_CHARS = 8_192

export const MAX_AGY_QUOTA_RESET_MS = 60 * 60 * 1000
export const DEFAULT_AGY_QUOTA_RESET_BUFFER_MS = 5_000
const MAX_AGY_QUOTA_RECOVERIES = 1
export const MAX_AGY_NOT_FOUND_RECOVERIES = 2
export const DEFAULT_AGY_NOT_FOUND_BACKOFF_MS = 2_000

const AGY_SUBSCRIPTION_QUOTA_PREFIX = 'Individual quota reached.'
const AGY_SUBSCRIPTION_QUOTA_ERROR_RE =
  /^Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)? Resets in ((?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?)\.?$/
const AGY_NOT_FOUND_ERROR_RE =
  /^NOT_FOUND \(code 404\): Requested entity was not found\.?(?: \(response may be truncated\))?$/
const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const AGY_QUOTA_CONTINUATION_PROMPT =
  'The previous turn stopped because subscription quota was reached, and the quota window has now reset. Continue the existing task in this same workspace from your current state. Inspect the workspace and conversation history before acting, do not redo completed changes, and do not replay already-completed external actions.'
const AGY_NOT_FOUND_CONTINUATION_PROMPT =
  'The previous model request terminated with a transient upstream NOT_FOUND (HTTP 404) error after completed work. Continue the existing task in this same workspace from your current conversation and filesystem state. Inspect the workspace and git status before acting, preserve existing edits, do not redo completed changes, and do not replay already-completed external actions.'

const AGY_TRUNCATION_PLAIN_PREFIX =
  "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\n"
const AGY_TRUNCATION_FILE_PREFIX =
  "The tool's output was truncated due to being too long. You can find the full output in a file at "
const AGY_TRUNCATION_FILE_SUFFIX = '.\n\nHere is a preview with the middle of the output truncated:\n'
const AGY_RFC3339_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const AGY_RUN_COMMAND_EXIT_LINE = /^Command exited with code (0|[1-9]\d{0,2})\.$/
const AGY_RUN_COMMAND_SANDBOX_GUIDANCE =
  'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.'
const AGY_RUN_COMMAND_TRUSTED_CLI_GUIDANCE =
  /^This command includes call\(s\) to `[^`\n]+`, which MUST run inside the sandbox, so `BypassSandbox` was not applied to this command\. If you really need to run the other parts outside the sandbox, run them as a separate command\.$/
const AGY_RUN_COMMAND_NO_OUTPUT = 'No output from the command.'
const AGY_RUN_COMMAND_OUTPUT_MARKER = 'Command output:\n'

type AgentRunPayload = Record<string, unknown>

export type AgyCliRunnerStatus = {
  provider: string
  adapter: 'agy-cli'
  binary: string
  exitCode: number
  signal?: string | null
  status: 'succeeded' | 'failed' | 'cancelled'
  startedAt: string
  finishedAt: string
  threadId?: string
  model?: string
  effort?: string
  orchestrator?: AgyOrchestratorStatus
  finishedReason?: string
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

export type RunAgyCliAdapterOptions = {
  runCommand?: CommandRunner
  sharedCachePath?: string
  uploadArtifacts?: typeof uploadOutputArtifacts
  now?: () => Date
  abortSignal?: AbortSignal
  publishTelemetry?: (snapshot: RunnerTelemetry, signal?: AbortSignal) => Promise<void>
  env?: NodeJS.ProcessEnv
  sigkillGraceMs?: number
  steeringTransport?: SteeringTransport
  steeringPollIntervalMs?: number
  quotaResetBufferMs?: number
  maxQuotaResetMs?: number
  waitForQuotaReset?: (waitMs: number, signal?: AbortSignal) => Promise<void>
  transientRetryBackoffMs?: number
  waitForTransientRetry?: (waitMs: number, signal?: AbortSignal) => Promise<void>
  inspectNativeSession?: AgySessionRecoveryOptions['inspectNativeSession']
  recovery?: AgySessionRecoveryOptions
}

export type AgyCliStructuredError = {
  readonly shortError?: string
  readonly status?: string
  readonly errorCode?: number
  readonly codeKind?: string
  readonly retryable?: boolean
  readonly errorId?: string
}

export type AgySubscriptionQuotaReset = {
  resetMs: number
  resetText: string
}

type StagedCredentials = {
  path: string
  projectId: string | null
  cleanup: () => Promise<void>
}

type AgyStreamResult = {
  conversationId?: string
  resultConversationId?: string
  status?: string
  response?: string
  error?: string
  usage?: Record<string, unknown>
  finishedReason?: string
}

export const isAgySubscriptionQuotaError = (error: string | undefined): boolean => {
  if (typeof error !== 'string' || error.includes('\n') || error.includes('\r')) return false
  return error.trim().startsWith(AGY_SUBSCRIPTION_QUOTA_PREFIX)
}

export const parseAgyCliStructuredError = (line: string): AgyCliStructuredError | null => {
  const trimmed = line.trim()
  if (!trimmed.startsWith('AGY_ERROR:')) return null
  const payload = trimmed.slice('AGY_ERROR:'.length).trim()
  if (!payload.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const shortError = nonEmptyString(parsed.short_error)
  const status = nonEmptyString(parsed.status)
  const errorCode = asNumber(parsed.error_code)
  const codeKind = nonEmptyString(parsed.code_kind)
  const errorId = nonEmptyString(parsed.error_id)
  return {
    ...(shortError ? { shortError } : {}),
    ...(status ? { status } : {}),
    ...(errorCode !== null ? { errorCode } : {}),
    ...(codeKind ? { codeKind } : {}),
    ...(typeof parsed.retryable === 'boolean' ? { retryable: parsed.retryable } : {}),
    ...(errorId ? { errorId } : {}),
  }
}

export const isAgyTransientNotFoundError = (
  terminalError: string | undefined,
  structuredError?: AgyCliStructuredError,
): boolean => {
  if (
    structuredError &&
    structuredError.status === 'NOT_FOUND' &&
    structuredError.errorCode === 404 &&
    structuredError.codeKind === 'http' &&
    (!structuredError.shortError || AGY_NOT_FOUND_ERROR_RE.test(structuredError.shortError.trim()))
  ) {
    return true
  }
  if (typeof terminalError === 'string' && !terminalError.includes('\n') && !terminalError.includes('\r')) {
    return AGY_NOT_FOUND_ERROR_RE.test(terminalError.trim())
  }
  return false
}

export const isValidAgyConversationId = (value: string | undefined | null): value is string =>
  typeof value === 'string' && AGY_CONVERSATION_ID_RE.test(value)

const parseQuotaDurationComponent = (raw: string | undefined, maxExclusive?: number): number | null => {
  if (raw === undefined) return 0
  if (!/^\d{1,4}$/.test(raw)) return null
  if (raw.length > 2 && raw.startsWith('0')) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null
  if (maxExclusive !== undefined && parsed >= maxExclusive) return null
  return parsed
}

export const parseAgySubscriptionQuotaReset = (
  error: string | undefined,
  maxResetMs = MAX_AGY_QUOTA_RESET_MS,
): AgySubscriptionQuotaReset | null => {
  if (typeof error !== 'string' || error.includes('\n') || error.includes('\r')) return null
  if (!Number.isFinite(maxResetMs) || maxResetMs <= 0) return null
  const trimmed = error.trim()
  const match = AGY_SUBSCRIPTION_QUOTA_ERROR_RE.exec(trimmed)
  if (!match) return null
  const [, resetText, rawHours, rawMinutes, rawSeconds] = match
  if (!resetText) return null
  const hours = parseQuotaDurationComponent(rawHours)
  const minutes = parseQuotaDurationComponent(rawMinutes, rawHours !== undefined ? 60 : undefined)
  const seconds = parseQuotaDurationComponent(
    rawSeconds,
    rawHours !== undefined || rawMinutes !== undefined ? 60 : undefined,
  )
  if (hours === null || minutes === null || seconds === null) return null
  const totalSeconds = hours * 3600 + minutes * 60 + seconds
  if (!Number.isSafeInteger(totalSeconds) || totalSeconds <= 0) return null
  const resetMs = totalSeconds * 1000
  if (!Number.isSafeInteger(resetMs) || resetMs <= 0 || resetMs > maxResetMs) return null
  return { resetMs, resetText }
}

const waitForQuotaResetDelay = (waitMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, waitMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

const buildQuotaResetContinuationPrompt = (directives: Parameters<typeof steeringPrompt>[0]): string => {
  const steeringText = steeringPrompt(directives)
  return steeringText ? `${AGY_QUOTA_CONTINUATION_PROMPT}\n\n${steeringText}` : AGY_QUOTA_CONTINUATION_PROMPT
}

const buildNotFoundRecoveryContinuationPrompt = (directives: Parameters<typeof steeringPrompt>[0]): string => {
  const steeringText = steeringPrompt(directives)
  return steeringText ? `${AGY_NOT_FOUND_CONTINUATION_PROMPT}\n\n${steeringText}` : AGY_NOT_FOUND_CONTINUATION_PROMPT
}

const nonEmptyString = (value: unknown): string | null => {
  const text = asString(value)?.trim()
  return text ? text : null
}

const nonBlankStringPreserve = (value: unknown): string | null => {
  const text = asString(value)
  return text && text.trim() ? text : null
}

const timestampUtc = (now: () => Date): string =>
  now()
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')

const toErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const resolveAgyBinaryPath = (
  adapter: AgyCliAdapterConfig,
  env: Record<string, string | undefined> = process.env,
): string =>
  nonEmptyString(adapter.binaryPath) ??
  nonEmptyString(env.AGENTS_AGY_BINARY) ??
  nonEmptyString(env.AGY_BINARY) ??
  DEFAULT_AGY_BINARY_PATH

const loadRunPayload = async (spec: AgentRunnerSpec): Promise<AgentRunPayload> => {
  const payloadPath = asString(spec.payloads?.eventFilePath)
  if (!payloadPath) {
    throw new Error('agent-runner payloads.eventFilePath is required')
  }
  const raw = await readFile(payloadPath, 'utf8')
  const parsed = JSON.parse(raw) as unknown
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in ${payloadPath}`)
  }
  return parsed
}

const resolvePrompt = (adapter: AgyCliAdapterConfig, runPayload: AgentRunPayload): string => {
  const adapterPrompt = nonBlankStringPreserve(adapter.prompt)
  if (adapterPrompt) return adapterPrompt
  const impl = isRecord(runPayload.implementation) ? runPayload.implementation : {}
  const event = isRecord(runPayload.event) ? runPayload.event : {}
  const candidates = [runPayload.prompt, impl.text, impl.summary, runPayload.issueBody, event.body]
  for (const candidate of candidates) {
    const text = nonBlankStringPreserve(candidate)
    if (text) return text
  }
  throw new Error('agy-cli adapter requires a prompt in adapter.agy.prompt or run.json')
}

export const composeAgyPrompt = (prompt: string, systemPrompt: string | null): string => {
  if (!systemPrompt) return prompt
  return `<system_instructions>\n${systemPrompt.trim()}\n</system_instructions>\n\n<task>\n${prompt}\n</task>`
}

const validateAgyAdapterAuthConfig = (adapter: AgyCliAdapterConfig): boolean => {
  if (adapter.adcAuth !== undefined && typeof adapter.adcAuth !== 'boolean') {
    throw new Error('agy-cli adapter.adcAuth must be a boolean when provided')
  }
  const adcAuth = adapter.adcAuth === true
  if (adapter.quotaProject !== undefined && !nonEmptyString(adapter.quotaProject)) {
    throw new Error('agy-cli adapter.quotaProject must be a non-empty string when provided')
  }
  if (adapter.credentialsEnvVar !== undefined && !nonEmptyString(adapter.credentialsEnvVar)) {
    throw new Error('agy-cli adapter.credentialsEnvVar must be a non-empty string when provided')
  }
  if (adapter.location !== undefined && !nonEmptyString(adapter.location)) {
    throw new Error('agy-cli adapter.location must be a non-empty string when provided')
  }
  if (!adcAuth) {
    if (adapter.quotaProject !== undefined) {
      throw new Error('agy-cli adapter.quotaProject requires explicit adcAuth: true')
    }
    if (adapter.credentialsEnvVar !== undefined) {
      throw new Error('agy-cli adapter.credentialsEnvVar requires explicit adcAuth: true')
    }
  }
  return adcAuth
}

const parseAgySettingsForResolution = (
  settings: AgyCliAdapterConfig['settings'],
  adcAuth: boolean,
  requireObject: boolean,
): { parsed?: Record<string, unknown>; rawPassthrough?: string } => {
  if (settings === undefined) return {}
  if (typeof settings !== 'string' && !isRecord(settings)) {
    throw new Error('agy-cli adapter.settings must be a JSON object or string')
  }
  if (typeof settings === 'string') {
    const trimmed = settings.trim()
    if (!trimmed) return {}
    if (adcAuth && !requireObject) {
      try {
        const parsed = JSON.parse(trimmed)
        if (isRecord(parsed)) return { parsed }
      } catch {
        return { rawPassthrough: settings }
      }
      return { rawPassthrough: settings }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      if (!existsSync(trimmed)) {
        throw new Error(
          adcAuth
            ? 'agy-cli adapter.settings must be valid JSON or an existing settings file when configuring orchestrator settings'
            : 'agy-cli adapter.settings must be valid JSON or an existing settings file in subscription mode',
        )
      }
      let fileText: string
      try {
        fileText = readFileSync(trimmed, 'utf8')
      } catch {
        throw new Error('agy-cli adapter.settings file could not be read')
      }
      try {
        parsed = JSON.parse(fileText)
      } catch {
        throw new Error('agy-cli adapter.settings file does not contain valid JSON')
      }
    }
    if (!isRecord(parsed)) {
      throw new Error('agy-cli adapter.settings must contain a JSON object')
    }
    if (!adcAuth && containsPaidSettingsKey(parsed)) {
      throw new Error('agy-cli adapter.settings cannot configure paid model authentication in subscription mode')
    }
    return { parsed }
  }
  if (!adcAuth && containsPaidSettingsKey(settings)) {
    throw new Error('agy-cli adapter.settings cannot configure paid model authentication in subscription mode')
  }
  return { parsed: settings }
}

export const resolveAgyCliInvocation = (
  adapter: AgyCliAdapterConfig,
): {
  readonly adcAuth: boolean
  readonly execution: ResolvedAgyExecutionConfig
  readonly serializedSettings: string | null
} => {
  const adcAuth = validateAgyAdapterAuthConfig(adapter)
  const rawModel = nonEmptyString(adapter.model)
  const canonicalModel = canonicalizeAgyModelIdentifier(rawModel)
  const needsOrchestratorObject = Boolean(
    canonicalModel &&
    (canonicalModel === 'gemini-pro-orchestrator-neon' ||
      canonicalModel === 'gemini-pro-orchestrator' ||
      canonicalModel === 'gemini-pro-orchestrator-argon'),
  )
  const parsedSettings = parseAgySettingsForResolution(adapter.settings, adcAuth, needsOrchestratorObject)
  const execution = resolveAgyExecutionConfig({
    model: adapter.model,
    effort: adapter.effort,
    settings: parsedSettings.parsed,
    adcAuth,
  })
  if (!adcAuth && execution.settings && containsPaidSettingsKey(execution.settings)) {
    throw new Error('agy-cli adapter.settings cannot configure paid model authentication in subscription mode')
  }
  const serializedSettings = execution.settings
    ? JSON.stringify(execution.settings)
    : (parsedSettings.rawPassthrough ?? null)
  return { adcAuth, execution, serializedSettings }
}

const TMPFS_MAGIC = 0x01021994
const GEMINI_HOME_TMPFS_PRESSURE_RATIO = 0.95
const GEMINI_HOME_TMPFS_LOW_FREE_BYTES = 16 * 1024 * 1024

export type AgyTmpfsUsage = {
  readonly usedBytes: number
  readonly limitBytes: number
  readonly availableBytes: number
}

export const readAgyGeminiHomeTmpfsUsage = async (homeDir: string): Promise<AgyTmpfsUsage | undefined> => {
  const stats = await statfs(join(homeDir, '.gemini')).catch(() => undefined)
  if (!stats || stats.type !== TMPFS_MAGIC) return undefined
  const limitBytes = stats.blocks * stats.bsize
  const usedBytes = (stats.blocks - stats.bfree) * stats.bsize
  const availableBytes = stats.bavail * stats.bsize
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return undefined
  return {
    usedBytes: Math.max(0, usedBytes),
    limitBytes,
    availableBytes: Math.max(0, availableBytes),
  }
}

export const formatAgyTurnFailureMessage = ({
  exitCode,
  exitSignal,
  terminalResult,
  stderrTail,
  geminiHomeTmpfs,
}: {
  readonly exitCode: number
  readonly exitSignal: NodeJS.Signals | null
  readonly terminalResult: Pick<AgyStreamResult, 'status' | 'error' | 'finishedReason'> | null
  readonly stderrTail: string
  readonly geminiHomeTmpfs?: AgyTmpfsUsage
}): string => {
  const stderrSummary = redactCredentials(stderrTail).replace(/\s+/g, ' ').trim()
  const finishedReasonSuffix = terminalResult?.finishedReason
    ? ` (finished_reason: ${terminalResult.finishedReason})`
    : ''
  const geminiHomeExhausted =
    geminiHomeTmpfs !== undefined &&
    (geminiHomeTmpfs.availableBytes <= GEMINI_HOME_TMPFS_LOW_FREE_BYTES ||
      geminiHomeTmpfs.usedBytes >= geminiHomeTmpfs.limitBytes * GEMINI_HOME_TMPFS_PRESSURE_RATIO)
  const geminiHomeSuffix = geminiHomeExhausted
    ? ` (gemini-home tmpfs ${Math.round(geminiHomeTmpfs.usedBytes / (1024 * 1024))}MiB/${Math.round(geminiHomeTmpfs.limitBytes / (1024 * 1024))}MiB)`
    : ''
  const stderrSuffix = stderrSummary ? `: ${stderrSummary}` : ''
  const exitDescription = exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`

  if (terminalResult?.error) {
    if (terminalResult.status === 'SUCCESS' && exitCode !== 0) {
      return `agy-cli exited with ${exitDescription} after reporting status SUCCESS${finishedReasonSuffix}${geminiHomeSuffix}: ${terminalResult.error}`
    }
    return `${terminalResult.error}${geminiHomeSuffix}`
  }

  if (terminalResult?.status === 'SUCCESS') {
    return `agy-cli exited with ${exitDescription} after reporting status SUCCESS${finishedReasonSuffix}${geminiHomeSuffix}${stderrSuffix}`
  }

  if (terminalResult?.status) {
    const codeSuffix = exitCode !== 0 ? ` (${exitDescription})` : ''
    return `agy-cli finished with status ${terminalResult.status}${codeSuffix}${finishedReasonSuffix}${geminiHomeSuffix}${stderrSuffix}`
  }

  if (stderrSummary) {
    return exitCode === 0
      ? `agy-cli exited without emitting a terminal result event${geminiHomeSuffix}: ${stderrSummary}`
      : `agy-cli exited with ${exitDescription}${geminiHomeSuffix}: ${stderrSummary}`
  }

  return exitCode === 0
    ? `agy-cli exited without emitting a terminal result event${geminiHomeSuffix}`
    : `agy-cli exited with ${exitDescription}${geminiHomeSuffix}`
}

export const buildAgyArgs = (adapter: AgyCliAdapterConfig): string[] => {
  const { execution, serializedSettings } = resolveAgyCliInvocation(adapter)
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
  if (execution.model) args.push('--model', execution.model)
  if (execution.cliEffort) args.push('--effort', execution.cliEffort)
  const agent = nonEmptyString(adapter.agent)
  if (agent) args.push('--agent', agent)
  const mode = nonEmptyString(adapter.mode)
  if (mode) args.push('--mode', mode)
  const printTimeout = nonEmptyString(adapter.printTimeout)
  if (printTimeout) args.push('--print-timeout', printTimeout)
  if (adapter.dangerouslySkipPermissions !== false) {
    args.push('--dangerously-skip-permissions')
  }
  if (adapter.disableSlashCommands === true) {
    args.push('--disable-slash-commands')
  }
  if (serializedSettings) {
    args.push('--settings', serializedSettings)
  }
  return args
}

export const stageAgyCredentials = async (
  adapter: AgyCliAdapterConfig,
  env: Record<string, string | undefined>,
): Promise<StagedCredentials | null> => {
  const adcAuth = validateAgyAdapterAuthConfig(adapter)
  if (!adcAuth) {
    return null
  }

  const credentialsEnvVar = nonEmptyString(adapter.credentialsEnvVar) ?? DEFAULT_AGY_CREDENTIALS_ENV_VAR
  const rawExistingPath = env.GOOGLE_APPLICATION_CREDENTIALS
  const existingPath = nonEmptyString(rawExistingPath)
  if (rawExistingPath !== undefined && !existingPath) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS must be a non-empty file path when set')
  }
  if (existingPath) {
    if (!existsSync(existingPath)) {
      throw new Error('GOOGLE_APPLICATION_CREDENTIALS does not point to an existing file')
    }
    let rawFile: string
    try {
      rawFile = await readFile(existingPath, 'utf8')
    } catch {
      throw new Error('GOOGLE_APPLICATION_CREDENTIALS could not be read')
    }
    let parsedFile: unknown
    try {
      parsedFile = JSON.parse(rawFile)
    } catch {
      throw new Error('GOOGLE_APPLICATION_CREDENTIALS does not contain valid JSON')
    }
    if (!isRecord(parsedFile)) {
      throw new Error('GOOGLE_APPLICATION_CREDENTIALS must contain a JSON object')
    }
    return null
  }

  const rawJson = nonEmptyString(env[credentialsEnvVar])
  if (!rawJson) {
    throw new Error(
      `agy-cli adapter with adcAuth: true requires GOOGLE_APPLICATION_CREDENTIALS or ${credentialsEnvVar}`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error(`${credentialsEnvVar} does not contain valid JSON`)
  }
  if (!isRecord(parsed)) {
    throw new Error(`${credentialsEnvVar} must contain a JSON object`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'agents-agy-adc-'))
  const filePath = join(dir, 'credentials.json')
  await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 })
  await chmod(filePath, 0o600)

  return {
    path: filePath,
    projectId: nonEmptyString(parsed.quota_project_id) ?? nonEmptyString(parsed.project_id),
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export const parseAgyRunCommandExitCode = (output: string): number | null => {
  let pos = 0

  if (output.startsWith(AGY_TRUNCATION_PLAIN_PREFIX)) {
    pos = AGY_TRUNCATION_PLAIN_PREFIX.length
  } else if (output.startsWith(AGY_TRUNCATION_FILE_PREFIX)) {
    const lineEnd = output.indexOf('\n', AGY_TRUNCATION_FILE_PREFIX.length)
    if (lineEnd === -1) return null
    const uriLine = output.slice(AGY_TRUNCATION_FILE_PREFIX.length, lineEnd)
    if (!uriLine.endsWith('.') || uriLine.length <= 1) return null
    const afterUri = lineEnd - 1
    if (!output.startsWith(AGY_TRUNCATION_FILE_SUFFIX, afterUri)) return null
    pos = afterUri + AGY_TRUNCATION_FILE_SUFFIX.length
  }

  if (output.startsWith('Created At: ', pos)) {
    const createdEnd = output.indexOf('\n', pos)
    if (createdEnd === -1) return null
    const createdAt = output.slice(pos + 'Created At: '.length, createdEnd)
    if (!AGY_RFC3339_TIMESTAMP.test(createdAt)) return null
    const completedStart = createdEnd + 1
    if (!output.startsWith('Completed At: ', completedStart)) return null
    const completedEnd = output.indexOf('\n', completedStart)
    if (completedEnd === -1) return null
    const completedAt = output.slice(completedStart + 'Completed At: '.length, completedEnd)
    if (!AGY_RFC3339_TIMESTAMP.test(completedAt)) return null
    pos = completedEnd + 1
  }

  const statusEnd = output.indexOf('\n\n', pos)
  if (statusEnd === -1) return null
  const match = AGY_RUN_COMMAND_EXIT_LINE.exec(output.slice(pos, statusEnd))
  if (!match) return null
  const exitCode = Number(match[1])
  if (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) return null

  let bodyPos = statusEnd + 2
  if (output.startsWith(AGY_RUN_COMMAND_OUTPUT_MARKER, bodyPos)) return exitCode
  if (output.slice(bodyPos) === AGY_RUN_COMMAND_NO_OUTPUT) return exitCode

  const guidanceEnd = output.indexOf('\n\n', bodyPos)
  if (guidanceEnd === -1) return null
  const guidance = output.slice(bodyPos, guidanceEnd)
  if (guidance !== AGY_RUN_COMMAND_SANDBOX_GUIDANCE && !AGY_RUN_COMMAND_TRUSTED_CLI_GUIDANCE.test(guidance)) {
    return null
  }
  bodyPos = guidanceEnd + 2
  if (output.startsWith(AGY_RUN_COMMAND_OUTPUT_MARKER, bodyPos)) return exitCode
  if (output.slice(bodyPos) === AGY_RUN_COMMAND_NO_OUTPUT) return exitCode
  return null
}

const mapAgyToolKind = (
  toolName: string,
): 'commandExecution' | 'mcpToolCall' | 'fileChange' | 'webSearch' | 'dynamicToolCall' => {
  if (toolName === 'run_command' || toolName === 'bash') return 'commandExecution'
  if (
    toolName === 'write_file' ||
    toolName === 'write_to_file' ||
    toolName === 'edit_file' ||
    toolName === 'replace_file_content' ||
    toolName === 'multi_replace_file_content'
  ) {
    return 'fileChange'
  }
  if (toolName === 'search_web' || toolName === 'read_url_content') return 'webSearch'
  if (toolName === 'call_mcp_tool' || toolName.startsWith('mcp_')) return 'mcpToolCall'
  return 'dynamicToolCall'
}

const mapAgyUsage = (rawUsage: unknown) => {
  if (!isRecord(rawUsage)) return null
  const inputTokens = asNumber(rawUsage.input_tokens)
  const outputTokens = asNumber(rawUsage.output_tokens)
  const totalTokens = asNumber(rawUsage.total_tokens)
  if (inputTokens === null || outputTokens === null || totalTokens === null) return null
  const cachedInputTokens = asNumber(rawUsage.cache_read_tokens) ?? 0
  const reasoningOutputTokens = asNumber(rawUsage.thinking_tokens) ?? 0
  return {
    inputTokens: Math.max(0, Math.trunc(inputTokens)),
    cachedInputTokens: Math.max(0, Math.trunc(cachedInputTokens)),
    cacheWriteInputTokens: 0,
    outputTokens: Math.max(0, Math.trunc(outputTokens)),
    reasoningOutputTokens: Math.max(0, Math.trunc(reasoningOutputTokens)),
    totalTokens: Math.max(0, Math.trunc(totalTokens)),
  }
}

const writeStatus = async (statusPath: string | undefined, status: AgyCliRunnerStatus) => {
  if (!statusPath) return
  await ensureFileDirectory(statusPath)
  const encoded = encodeRunnerStatus(status)
  if (encoded.logLine) {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(encoded.logLine, (error) => (error ? reject(error) : resolve()))
    })
  }
  await writeFile(statusPath, encoded.message, 'utf8')
}

export const runAgyCliAdapter = async (
  spec: AgentRunnerSpec,
  adapter: AgyCliAdapterConfig,
  options: RunAgyCliAdapterOptions = {},
): Promise<number> => {
  const startupStarted = performance.now()
  const now = options.now ?? (() => new Date())
  const startedAt = timestampUtc(now)
  const statusPath = spec.artifacts?.statusPath
  const logPath = spec.artifacts?.logPath
  const baseEnv: Record<string, string | undefined> = { ...(options.env ?? process.env) }
  const binary = resolveAgyBinaryPath(adapter, baseEnv)

  let exitCode = 1
  let exitSignal: NodeJS.Signals | null = null
  let errorMessage: string | undefined
  let caughtError: unknown
  let conversationId: string | undefined
  let lastFinishedReason: string | undefined
  let resolvedExecution: ResolvedAgyExecutionConfig | undefined
  let resolvedHomeDir: string | undefined
  let responseText = ''
  let responseTruncated = false
  let outputArtifacts = renderOutputArtifacts(spec.providerSpec?.outputArtifacts, buildTemplateContext(spec))
  let logStream: ReturnType<typeof createWriteStream> | null = null
  let telemetry: ReturnType<typeof createRunnerTelemetry> | null = null
  let steering: ReturnType<typeof createRunnerSteering> | undefined
  let readDiff: Awaited<ReturnType<typeof createWorkspaceDiffReader>>
  let stagedCreds: StagedCredentials | null = null
  const remoteFlush = createRemoteFlushDeadline(options.abortSignal)

  try {
    if (logPath) {
      await ensureFileDirectory(logPath)
      logStream = createWriteStream(logPath, { flags: 'a' })
    }
    const publishTelemetry = options.publishTelemetry ?? createTelemetryPublisher(baseEnv)
    const write = (line: string) => {
      logStream?.write(line)
      process.stdout.write(line)
    }
    const reportStartupPhase: ReportStartupPhase = (phase, started, outcome = 'ok') => {
      const finished = performance.now()
      write(
        `${JSON.stringify({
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

    telemetry = createRunnerTelemetry({
      cwd: adapter.cwd,
      model: canonicalizeAgyModelIdentifier(adapter.model) ?? adapter.model,
      effort: adapter.effort,
      now,
      podName: baseEnv.AGENT_RUN_POD_NAME,
      run: baseEnv.AGENT_RUN_NAME ? { name: baseEnv.AGENT_RUN_NAME, provider: spec.provider } : undefined,
      signal: options.abortSignal,
      readDiff: (signal) => readDiff?.(signal) ?? Promise.resolve(null),
      publish: async (snapshot, signal) => {
        const workspaceTmpfsUsedBytes = await readRunnerWorkspaceTmpfsBytes()
        const geminiHomeTmpfs = await readAgyGeminiHomeTmpfsUsage(
          resolvedHomeDir ?? nonEmptyString(baseEnv.HOME) ?? '/root',
        )
        signal?.throwIfAborted()
        if (workspaceTmpfsUsedBytes !== undefined || geminiHomeTmpfs !== undefined) {
          write(
            `${JSON.stringify({
              ts: snapshot.heartbeatAt,
              component: 'agent-runner',
              ...(baseEnv.AGENT_RUN_NAME
                ? { agent_run: redactCredentials(baseEnv.AGENT_RUN_NAME), provider: redactCredentials(spec.provider) }
                : {}),
              event: {
                type: 'workspace_usage',
                ...(workspaceTmpfsUsedBytes !== undefined ? { workspaceTmpfsUsedBytes } : {}),
                ...(geminiHomeTmpfs
                  ? {
                      geminiHomeTmpfsUsedBytes: geminiHomeTmpfs.usedBytes,
                      geminiHomeTmpfsLimitBytes: geminiHomeTmpfs.limitBytes,
                    }
                  : {}),
              },
            })}\n`,
          )
        }
        await publishTelemetry?.(snapshot, signal)
      },
      write,
    })
    const transport = options.steeringTransport ?? createSteeringTransport(baseEnv)
    if (transport)
      steering = createRunnerSteering({
        ...telemetry.forSteering(transport),
        signal: options.abortSignal,
        pollIntervalMs: options.steeringPollIntervalMs,
      })
    void telemetry.start()

    if (options.abortSignal?.aborted) {
      exitCode = 130
      throw new Error('agent runner cancelled before start')
    }

    const invocation = resolveAgyCliInvocation(adapter)
    const adcAuth = invocation.adcAuth
    resolvedExecution = invocation.execution
    const baseArgs = buildAgyArgs(adapter)

    const runPayload = await loadRunPayload(spec)
    outputArtifacts = renderOutputArtifacts(spec.providerSpec?.outputArtifacts, {
      ...runPayload,
      ...buildTemplateContext(spec),
      run: runPayload,
    })

    const rawPrompt = resolvePrompt(adapter, runPayload)
    const systemPrompt = await readRunnerSystemPrompt(adapter, spec, runPayload, options.abortSignal)
    const effectivePrompt = composeAgyPrompt(rawPrompt, systemPrompt)

    const runCommand = options.runCommand ?? runDefaultCommand
    await prepareRunnerWorkspace(
      { cwd: adapter.cwd },
      runPayload,
      (command, args, commandOptions) =>
        runCommand(command, args, {
          ...commandOptions,
          signal: options.abortSignal,
          ...(command === 'git'
            ? {
                timeoutMs: commandOptions?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS,
                env: { ...commandOptions?.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
              }
            : {}),
        }),
      options.sharedCachePath ?? SHARED_WORKSPACE_CACHE_MOUNT_PATH,
      reportStartupPhase,
    )

    readDiff = await createWorkspaceDiffReader(nonEmptyString(adapter.cwd), options.abortSignal)
    const effectiveEnv: Record<string, string | undefined> = options.env ? { ...options.env } : { ...process.env }
    const credentialsEnvVar = nonEmptyString(adapter.credentialsEnvVar) ?? DEFAULT_AGY_CREDENTIALS_ENV_VAR
    stagedCreds = adcAuth ? await stageAgyCredentials(adapter, effectiveEnv) : null
    const childEnv: Record<string, string> = {}
    for (const [key, value] of Object.entries(effectiveEnv)) {
      if (
        value === undefined ||
        key === credentialsEnvVar ||
        key === DEFAULT_AGY_CREDENTIALS_ENV_VAR ||
        key === 'AGENTS_STEERING_TOKEN_PATH' ||
        key === 'AGENTS_STEERING_RUNNER_URL'
      ) {
        continue
      }
      if (!adcAuth && isPaidGoogleModelEnvVar(key)) {
        continue
      }
      if (adcAuth && isNonAdcPaidGoogleModelEnvVar(key)) {
        continue
      }
      childEnv[key] = value
    }
    await ensureGitAskpass(childEnv)
    if (adcAuth) {
      if (stagedCreds) {
        childEnv.GOOGLE_APPLICATION_CREDENTIALS = stagedCreds.path
      }
      childEnv.AGY_ADC_AUTH = 'true'
      const quotaProject =
        nonEmptyString(adapter.quotaProject) ??
        nonEmptyString(childEnv.GOOGLE_CLOUD_QUOTA_PROJECT) ??
        stagedCreds?.projectId
      if (quotaProject) {
        childEnv.GOOGLE_CLOUD_QUOTA_PROJECT = quotaProject
      }
      const location = nonEmptyString(adapter.location) ?? nonEmptyString(childEnv.GOOGLE_CLOUD_LOCATION) ?? 'global'
      childEnv.GOOGLE_CLOUD_LOCATION = location
    }
    childEnv.AGY_CLI_DISABLE_AUTO_UPDATE ??= 'true'

    const homeDir = nonEmptyString(childEnv.HOME) ?? '/root'
    resolvedHomeDir = homeDir
    await mkdir(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true })

    if (options.abortSignal?.aborted) {
      exitCode = 130
      throw new Error('agent runner cancelled before launching agy')
    }

    const maxQuotaResetMs =
      options.maxQuotaResetMs !== undefined && Number.isFinite(options.maxQuotaResetMs) && options.maxQuotaResetMs > 0
        ? Math.min(Math.trunc(options.maxQuotaResetMs), MAX_AGY_QUOTA_RESET_MS)
        : MAX_AGY_QUOTA_RESET_MS
    const quotaResetBufferMs =
      options.quotaResetBufferMs !== undefined &&
      Number.isFinite(options.quotaResetBufferMs) &&
      options.quotaResetBufferMs >= 0
        ? Math.trunc(options.quotaResetBufferMs)
        : DEFAULT_AGY_QUOTA_RESET_BUFFER_MS
    const waitForQuotaReset = options.waitForQuotaReset ?? waitForQuotaResetDelay
    const transientRetryBackoffMs =
      options.transientRetryBackoffMs !== undefined &&
      Number.isFinite(options.transientRetryBackoffMs) &&
      options.transientRetryBackoffMs >= 0
        ? Math.trunc(options.transientRetryBackoffMs)
        : DEFAULT_AGY_NOT_FOUND_BACKOFF_MS
    const waitForTransientRetry = options.waitForTransientRetry ?? waitForQuotaResetDelay
    const runLabels = baseEnv.AGENT_RUN_NAME
      ? { agent_run: redactCredentials(baseEnv.AGENT_RUN_NAME), provider: redactCredentials(spec.provider) }
      : {}
    const writeQuotaEvent = (event: Record<string, unknown>) => {
      write(
        `${stringifyRunnerOutput({
          ts: now().toISOString(),
          component: 'agent-runner',
          ...runLabels,
          event,
        })}\n`,
      )
    }

    const initialThreadId = nonEmptyString(adapter.threadId) ?? undefined
    let ownedConversationId = initialThreadId && isValidAgyConversationId(initialThreadId) ? initialThreadId : undefined
    let ownedConversationIdInvalid = initialThreadId !== undefined && !isValidAgyConversationId(initialThreadId)
    let ownedConversationIdConflict = false

    const recovery = options.recovery
    const recoveryFence = recovery ? resolveDurableWriterFenceFromEnv(baseEnv, recovery.fence) : null
    const recoveryCapabilities = recovery ? resolveAgyRecoveryCapabilities(recovery) : null
    const inspectNative = options.inspectNativeSession ?? recovery?.inspectNativeSession ?? inspectAgyNativeSession
    let checkpointRevision: string | null = null
    let checkpointState: SessionCheckpoint | null = null
    let checkpointTurns: TurnIdentity[] = []
    let pendingApprovals: PendingApprovalRecord[] = []
    let currentStateRef: OpaqueArtifactReference | undefined
    let currentResultRef: OpaqueArtifactReference | undefined
    let currentOperation: LogicalOperationIdentity | undefined
    let writerFenceRejected = false
    let checkpointChain: Promise<void> = Promise.resolve()
    let checkpointAsyncError: unknown

    const isFenceRejectionCode = (code: SessionRecoveryRefusalCode) =>
      code === 'stale_writer_fence' ||
      code === 'fence_agent_run_mismatch' ||
      code === 'fence_workspace_mismatch' ||
      code === 'provider_mismatch'

    const saveRecoveryCheckpoint = async (
      status: SessionCheckpointStatus,
      patch?: {
        readonly refusalReason?: SessionRecoveryRefusalCode
        readonly signal?: AbortSignal
      },
    ): Promise<void> => {
      if (!recovery || !recoveryFence || !recoveryCapabilities || writerFenceRejected) return
      const checkpoint: SessionCheckpoint = {
        schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
        provider: 'agy-cli',
        fence: recoveryFence,
        ...(conversationId ? { conversationId } : {}),
        status,
        ...(currentStateRef ? { stateRef: currentStateRef } : {}),
        ...(currentResultRef ? { resultRef: currentResultRef } : {}),
        ...(currentOperation ? { currentOperation } : {}),
        turns: checkpointTurns,
        steering: steering?.exportRecoveryState() ?? checkpointState?.steering ?? EMPTY_STEERING_RECOVERY_STATE,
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

    const enqueueCheckpointSave = (status: SessionCheckpointStatus) => {
      if (!recovery) return
      checkpointChain = checkpointChain.then(
        () => saveRecoveryCheckpoint(status),
        (error) => {
          checkpointAsyncError ??= error
        },
      )
      checkpointChain = checkpointChain.catch((error) => {
        checkpointAsyncError ??= error
      })
    }

    if (recovery && recoveryFence) {
      const loaded = await recovery.checkpointStore.load(recoveryFence, options.abortSignal)
      if (loaded) {
        assertJournalSafeCheckpoint(loaded.checkpoint)
        checkpointRevision = loaded.revision
        checkpointState = loaded.checkpoint
        checkpointTurns = [...loaded.checkpoint.turns]
        pendingApprovals = [...loaded.checkpoint.pendingApprovals]
        currentStateRef = loaded.checkpoint.stateRef
        currentResultRef = loaded.checkpoint.resultRef
        currentOperation = loaded.checkpoint.currentOperation
        if (loaded.checkpoint.conversationId && isValidAgyConversationId(loaded.checkpoint.conversationId)) {
          conversationId = loaded.checkpoint.conversationId
          ownedConversationId = loaded.checkpoint.conversationId
        }
        steering?.hydrateRecoveryState(loaded.checkpoint.steering)
      } else {
        // Persist an initial workspace-ready idle checkpoint so an eviction before turn 1
        // can cleanly recover on Attempt 2 instead of stalling with NoCommittedCheckpoint.
        await saveRecoveryCheckpoint('idle')
      }
    }

    const inspectAgyBeforeTurn = async (
      targetConversationId: string,
      stateRef: OpaqueArtifactReference | undefined,
    ): Promise<NativeSessionInspection> => {
      let inspection = await inspectNative({
        homeDir,
        conversationId: targetConversationId,
        signal: options.abortSignal,
      })
      if (recovery && recoveryFence && !inspection.sessionExists && stateRef) {
        await restoreAgyNativeSessionState({
          homeDir,
          conversationId: targetConversationId,
          fence: recoveryFence,
          stateRef,
          checkpointStore: recovery.checkpointStore,
          signal: options.abortSignal,
        })
        inspection = await inspectNative({
          homeDir,
          conversationId: targetConversationId,
          signal: options.abortSignal,
        })
      }
      return inspection
    }

    const prepareAgyLogicalTurn = async ({
      operationId,
      promptText,
      explicitResumeId,
      inProcessPendingDirectiveIds = [],
      inProcessCompletedTurn = false,
    }: {
      readonly operationId: string
      readonly promptText: string
      readonly explicitResumeId?: string
      readonly inProcessPendingDirectiveIds?: readonly string[]
      readonly inProcessCompletedTurn?: boolean
    }): Promise<{
      readonly action: 'start_fresh' | 'resume_turn' | 'reuse_completed_result'
      readonly resumeConversationId?: string
      readonly operation?: LogicalOperationIdentity
      readonly reusedResult?: { threadId?: string; responseText: string; responseTruncated: boolean }
    }> => {
      if (!recovery || !recoveryFence || !recoveryCapabilities) {
        return {
          action: explicitResumeId ? 'resume_turn' : 'start_fresh',
          resumeConversationId: explicitResumeId,
        }
      }

      if (checkpointState?.steering.paused && !steering) {
        throw new DurableSessionRecoveryError(
          'needs_reconciliation',
          'Recovered AGY session is paused without an active steering transport to lift the pause gate',
        )
      }

      if (
        checkpointState &&
        adapter.dangerouslySkipPermissions === false &&
        !recoveryCapabilities.approvalStateInspection
      ) {
        const refusal = new DurableSessionRecoveryError(
          'capability_unavailable',
          'AGY CLI recovery with interactive permissions cannot inspect pending approvals natively',
        )
        await saveRecoveryCheckpoint('needs_reconciliation', { refusalReason: refusal.code })
        throw refusal
      }

      const inputDigest = computeCanonicalInputDigest({
        provider: spec.provider,
        adapter: 'agy-cli',
        model: resolvedExecution?.model ?? adapter.model ?? null,
        effort: resolvedExecution?.effort ?? adapter.effort ?? null,
        ...(resolvedExecution?.orchestrator ? { orchestrator: resolvedExecution.orchestrator } : {}),
        cwd: adapter.cwd ?? null,
        operationId,
        prompt: promptText,
      })
      const operation: LogicalOperationIdentity = {
        agentRunUid: recoveryFence.agentRunUid,
        operationId,
        inputDigest,
      }

      let resultBodyVerified = false
      let reusedResult: { threadId?: string; responseText: string; responseTruncated: boolean } | undefined
      const matchedCompletedTurn = checkpointState?.turns.findLast(
        (turn) => turn.operationId === operationId && turn.status === 'completed',
      )
      const matchedCurrentOp =
        checkpointState?.currentOperation?.operationId === operationId ? checkpointState.currentOperation : undefined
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
          responseText: parsedBody.responseText,
          responseTruncated: parsedBody.responseTruncated === true,
        }
        resultBodyVerified = true
      }

      const candidateConversationId = checkpointState?.conversationId ?? explicitResumeId
      let nativeState: NativeSessionInspection | null = null
      if (candidateConversationId && !resultBodyVerified) {
        if (recoveryCapabilities.nativeStateInspection) {
          nativeState = await inspectAgyBeforeTurn(candidateConversationId, checkpointState?.stateRef)
          // After an in-process turn exits 0/SUCCESS with zero unfinished streamed tool steps,
          // stale background-task RUNNING entries in transcript.jsonl must not abort steering
          // continuation into NeedsReconciliation. Cold-start recovery and interrupted turns
          // still run full fail-closed unresolved_tool_calls checks.
          if (
            inProcessCompletedTurn &&
            checkpointState?.fence.attemptGeneration === recoveryFence.attemptGeneration &&
            checkpointState.status === 'idle' &&
            nativeState.available &&
            !nativeState.corrupted &&
            nativeState.sessionExists &&
            !nativeState.waitingOnApproval &&
            !nativeState.waitingOnUserInput &&
            nativeState.threadStatus !== 'system_error' &&
            (nativeState.unresolvedToolCallIds.length > 0 ||
              nativeState.threadStatus === 'active' ||
              nativeState.lastTurn?.status === 'in_progress')
          ) {
            nativeState = {
              ...nativeState,
              threadStatus: 'idle',
              unresolvedToolCallIds: [],
              ...(nativeState.lastTurn ? { lastTurn: { ...nativeState.lastTurn, status: 'completed' } } : {}),
            }
          }
        } else {
          nativeState = {
            provider: 'agy-cli',
            available: false,
            unavailableReason: 'native_state_inspection_disabled',
            conversationId: candidateConversationId,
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
        explicitResumeConversationId: explicitResumeId,
        nativeState,
        resultBodyVerified,
        canReadAuthoritativeTurnResult: false,
        inProcessPendingDirectiveIds,
      })

      if (decision.action === 'refuse') {
        if (isFenceRejectionCode(decision.code)) {
          writerFenceRejected = true
        } else if (decision.canPersistNeedsReconciliation && checkpointState) {
          await saveRecoveryCheckpoint('needs_reconciliation', { refusalReason: decision.code })
        }
        throw new DurableSessionRecoveryError(decision.code, decision.message)
      }

      if (decision.action === 'reuse_completed_result') {
        return {
          action: 'reuse_completed_result',
          resumeConversationId: decision.conversationId,
          operation,
          reusedResult,
        }
      }

      if (decision.action === 'resume_turn') {
        return {
          action: 'resume_turn',
          resumeConversationId: decision.conversationId,
          operation,
        }
      }

      return {
        action: 'start_fresh',
        operation,
      }
    }

    let pendingRecoveryStart: Record<string, unknown> | undefined

    const runTurn = async (
      turnNumber: number,
      nextPrompt: string,
      resume: string | undefined,
      directives: Parameters<typeof steeringPrompt>[0],
      activeTurnIndex?: number,
    ) => {
      const args = resume ? [...baseArgs, '--resume', resume] : baseArgs
      responseText = ''
      responseTruncated = false
      const turnStarted = performance.now()
      let started = false
      const streamState: { terminalResult: AgyStreamResult | null } = { terminalResult: null }
      let resultEventCount = 0
      let turnConversationId = ownedConversationId
      let hasEstablishedPrimaryId = Boolean(ownedConversationId)
      let conversationIdInvalid = ownedConversationIdInvalid
      let conversationIdConflict = ownedConversationIdConflict
      let stderrTail = ''
      let stdoutBuffer = ''
      let stderrBuffer = ''
      let structuredError: AgyCliStructuredError | undefined
      let completedStepCount = 0
      let hasUsage = false
      const startedSteps = new Set<string>()
      const finishedSteps = new Set<string>()
      const turnToolCalls = new Map<string, ToolCallIdentity>()
      let initCheckpointQueued = false
      const sigkillGraceMs = options.sigkillGraceMs ?? RUNNER_PROCESS_TERM_GRACE_MS

      const establishPrimaryConversationId = (candidate: string | null) => {
        if (!candidate) return
        if (!isValidAgyConversationId(candidate)) {
          conversationIdInvalid = true
          return
        }
        if (turnConversationId && turnConversationId !== candidate) {
          conversationIdConflict = true
          return
        }
        turnConversationId = candidate
        hasEstablishedPrimaryId = true
      }

      const confirmTerminalConversationId = (candidate: string | null) => {
        if (!candidate) return
        if (!isValidAgyConversationId(candidate)) {
          conversationIdInvalid = true
          return
        }
        if (!hasEstablishedPrimaryId || !turnConversationId) return
        if (turnConversationId !== candidate) {
          conversationIdConflict = true
        }
      }

      const turnId = `turn-${turnNumber}`
      // Consume the event for this attempt even if the process exits before reporting a turn.
      const recoveryStart = pendingRecoveryStart
      pendingRecoveryStart = undefined
      const startReported = () => {
        if (started) return
        started = true
        if (turnNumber === 1) reportStartupPhase('first_turn_started', turnStarted)
        if (recoveryStart) writeQuotaEvent(recoveryStart)
        telemetry?.observe({ method: 'turn/started', params: { threadId: conversationId ?? 'agy-session', turnId } })
        steering?.settle(directives, 'applied')
      }

      const appendResponse = (chunk: string) => {
        if (!chunk) return
        const remaining = MAX_RESULT_RESPONSE_CHARS - responseText.length
        if (remaining > 0) {
          responseText += chunk.slice(0, remaining)
        }
        if (chunk.length > remaining) {
          responseTruncated = true
        }
      }

      const observeStreamLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          write(
            `${stringifyRunnerOutput({ ts: now().toISOString(), component: 'agy-cli', ...runLabels, event: { type: 'stdout', line: redactCredentials(trimmed).slice(0, 4096) } })}\n`,
          )
          return
        }
        if (!isRecord(parsed)) return

        const eventType = asString(parsed.event)
        if (eventType === 'init') {
          const initConversationId = nonEmptyString(parsed.conversation_id)
          if (initConversationId) {
            conversationId = initConversationId
            establishPrimaryConversationId(initConversationId)
          }
          startReported()
          if (recovery && !initCheckpointQueued) {
            initCheckpointQueued = true
            if (activeTurnIndex !== undefined && checkpointTurns[activeTurnIndex]) {
              checkpointTurns[activeTurnIndex] = {
                ...checkpointTurns[activeTurnIndex]!,
                turnId,
                status: 'in_progress',
              }
            }
            enqueueCheckpointSave('running')
          }
          return
        }

        if (eventType === 'step_update' && isRecord(parsed.step_update)) {
          const step = parsed.step_update
          const stepConversationId = nonEmptyString(step.conversation_id)
          if (stepConversationId) {
            if (!conversationId) conversationId = stepConversationId
            if (!step.subagent_info) establishPrimaryConversationId(stepConversationId)
          }
          startReported()
          const stepType = asString(step.step_type)
          const state = asString(step.state)
          const stepIndex = asNumber(step.step_index) ?? 0
          const stepId = `step-${stepIndex}`

          if (stepType === 'agent_response') {
            const delta = asString(step.text_delta) ?? ''
            if (delta) {
              completedStepCount += 1
              appendResponse(delta)
              telemetry?.observe({
                method: 'item/agentMessage/delta',
                params: { threadId: conversationId ?? 'agy-session', turnId, delta },
              })
            }
          } else if (stepType === 'tool') {
            const toolName = nonEmptyString(step.tool_name) ?? 'tool'
            const toolInfo = isRecord(step.tool_info) ? step.tool_info : {}
            const params = isRecord(toolInfo.parameters) ? toolInfo.parameters : {}
            const commandTitle = nonEmptyString(params.CommandLine) ?? nonEmptyString(params.Path) ?? toolName
            const output = asString(toolInfo.output) ?? ''
            const kind = mapAgyToolKind(toolName)
            const server =
              kind === 'mcpToolCall'
                ? (nonEmptyString(toolInfo.server_name ?? toolInfo.server ?? params.ServerName ?? params.server_name) ??
                  /^mcp__(.+?)__/.exec(toolName)?.[1] ??
                  /^mcp_(colab|auto_ontology)(?:_|$)/.exec(toolName)?.[1])
                : undefined
            const item = { id: stepId, type: kind, tool: toolName, command: commandTitle, server, arguments: params }
            const explicitExitCode = asNumber(toolInfo.exit_code)
            const parsedExitCode =
              explicitExitCode === null && state !== 'ACTIVE' && toolName === 'run_command'
                ? parseAgyRunCommandExitCode(output)
                : null
            const resolvedExitCode = explicitExitCode ?? parsedExitCode
            const failed =
              ['FAILED', 'ERROR'].includes(state ?? '') ||
              toolInfo.is_error === true ||
              Boolean(toolInfo.error ?? step.error) ||
              (resolvedExitCode ?? 0) !== 0
            const durationMs =
              asNumber(step.duration_seconds) !== null
                ? Math.round((asNumber(step.duration_seconds) ?? 0) * 1000)
                : undefined
            if (state === 'ACTIVE' && !startedSteps.has(stepId)) {
              startedSteps.add(stepId)
              turnToolCalls.set(stepId, {
                toolCallId: stepId,
                toolName,
                kind,
                status: 'in_progress',
              })
              telemetry?.observe({
                method: 'item/started',
                params: {
                  threadId: conversationId ?? 'agy-session',
                  turnId,
                  item,
                },
              })
            } else if ((state === 'DONE' || failed) && !finishedSteps.has(stepId)) {
              finishedSteps.add(stepId)
              completedStepCount += 1
              turnToolCalls.set(stepId, {
                toolCallId: stepId,
                toolName,
                kind,
                status: failed ? 'failed' : 'completed',
                exitCode: resolvedExitCode ?? (failed ? 1 : 0),
              })
              if (!startedSteps.has(stepId)) {
                startedSteps.add(stepId)
                telemetry?.observe({
                  method: 'item/started',
                  params: {
                    threadId: conversationId ?? 'agy-session',
                    turnId,
                    item,
                  },
                })
              }
              telemetry?.observe({
                method: 'item/completed',
                params: {
                  threadId: conversationId ?? 'agy-session',
                  turnId,
                  item: {
                    ...item,
                    cwd: nonEmptyString(params.Cwd) ?? adapter.cwd,
                    exitCode: resolvedExitCode ?? (failed ? 1 : 0),
                    toolStatus: resolvedExitCode === null,
                    ...(failed
                      ? {
                          status: 'failed',
                          error: toolInfo.error ?? step.error,
                        }
                      : {}),
                    aggregatedOutput: output,
                    ...(durationMs !== undefined ? { durationMs } : {}),
                  },
                },
              })
            }
          } else if (stepType === 'thinking' || stepType === 'agent_thought') {
            telemetry?.observe({
              method: 'item/reasoning/summaryTextDelta',
              params: {
                threadId: conversationId ?? 'agy-session',
                turnId,
                itemId: stepId,
                delta: asString(step.summary_delta),
              },
            })
          }

          const usage = mapAgyUsage(step.usage)
          if (usage) {
            if (
              usage.totalTokens > 0 ||
              usage.inputTokens > 0 ||
              usage.cachedInputTokens > 0 ||
              usage.outputTokens > 0
            ) {
              hasUsage = true
            }
            telemetry?.observe({
              method: 'thread/tokenUsage/updated',
              params: { threadId: conversationId ?? 'agy-session', turnId, tokenUsage: { total: usage } },
            })
          }
          return
        }

        if (eventType === 'result' && isRecord(parsed.result)) {
          resultEventCount += 1
          const res = parsed.result
          const topConversationId = nonEmptyString(parsed.conversation_id)
          const resConversationId = nonEmptyString(res.conversation_id)
          if (topConversationId) confirmTerminalConversationId(topConversationId)
          if (resConversationId) {
            conversationId = resConversationId
            confirmTerminalConversationId(resConversationId)
          }
          const result: AgyStreamResult = {
            conversationId: resConversationId ?? conversationId,
            resultConversationId: resConversationId ?? undefined,
            status: nonEmptyString(res.status) ?? undefined,
            response: asString(res.response) ?? undefined,
            error: nonEmptyString(res.error) ?? undefined,
            usage: isRecord(res.usage) ? res.usage : undefined,
            finishedReason: nonEmptyString(res.finished_reason) ?? undefined,
          }
          streamState.terminalResult = result
          if (result.status === 'SUCCESS') startReported()
          if (!responseText && result.response) {
            appendResponse(result.response)
          }
          const usage = mapAgyUsage(res.usage)
          if (usage) {
            if (
              usage.totalTokens > 0 ||
              usage.inputTokens > 0 ||
              usage.cachedInputTokens > 0 ||
              usage.outputTokens > 0
            ) {
              hasUsage = true
            }
            telemetry?.observe({
              method: 'thread/tokenUsage/updated',
              params: { threadId: conversationId ?? 'agy-session', turnId, tokenUsage: { total: usage } },
            })
          }
          telemetry?.observe({
            method: 'turn/completed',
            params: {
              threadId: conversationId ?? 'agy-session',
              turnId,
              turn: { status: result.status === 'SUCCESS' ? 'completed' : 'failed' },
            },
          })
        }
      }

      const observeStderrLine = (line: string) => {
        const trimmed = line.trim()
        if (trimmed) {
          const parsedError = parseAgyCliStructuredError(trimmed)
          if (parsedError) structuredError = parsedError
          write(
            `${stringifyRunnerOutput({ ts: now().toISOString(), component: 'agy-cli', ...runLabels, event: { type: 'stderr', line: redactCredentials(trimmed).slice(0, 4096) } })}\n`,
          )
        }
      }

      let interrupted = false
      const childResult = await new Promise<{ code: number; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const child = spawn(binary, args, {
          cwd: nonEmptyString(adapter.cwd) ?? undefined,
          env: childEnv,
          detached: detachRunnerProcess,
          stdio: ['pipe', 'pipe', 'pipe'],
        })

        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')

        let killTimer: ReturnType<typeof setTimeout> | undefined
        let reapTimer: ReturnType<typeof setTimeout> | undefined
        let closed = false
        let exitResult: { code: number; signal: NodeJS.Signals | null } | undefined
        const complete = () => {
          clearTimeout(killTimer)
          clearTimeout(reapTimer)
          options.abortSignal?.removeEventListener('abort', onAbort)
          steering?.setActive(undefined)
          if (exitResult) resolve(exitResult)
        }
        const stopChild = (childSignal: 'SIGTERM' | 'SIGINT') => {
          if (closed || killTimer) return false
          if (!signalRunnerProcess(child, childSignal)) return false
          killTimer = setTimeout(() => {
            killTimer = undefined
            signalRunnerProcess(child, 'SIGKILL')
            if (closed) complete()
            else
              reapTimer = setTimeout(() => {
                child.stdout?.destroy()
                child.stderr?.destroy()
              }, RUNNER_PROCESS_TERM_GRACE_MS)
          }, sigkillGraceMs)
          return true
        }
        const onAbort = () => {
          stopChild('SIGTERM')
        }
        options.abortSignal?.addEventListener('abort', onAbort, { once: true })
        if (options.abortSignal?.aborted) onAbort()
        steering?.setActive(async (directive) => {
          if (directive.mode === 'interrupt' && stopChild('SIGINT')) interrupted = true
          return 'follow-up'
        })

        child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
            stderrTail = `${stderrTail}\nstdin write error: ${error.message}`.slice(-MAX_STDERR_CHARS)
          }
        })
        child.stdin?.end(`${JSON.stringify({ event: 'user', message: { content: nextPrompt } })}\n`, 'utf8')

        child.stdout?.on('data', (chunk: string) => {
          stdoutBuffer += chunk
          let newlineIndex = stdoutBuffer.indexOf('\n')
          while (newlineIndex !== -1) {
            const line = stdoutBuffer.slice(0, newlineIndex)
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
            observeStreamLine(line)
            newlineIndex = stdoutBuffer.indexOf('\n')
          }
        })

        child.stderr?.on('data', (chunk: string) => {
          stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS)
          stderrBuffer += chunk
          let newlineIndex = stderrBuffer.indexOf('\n')
          while (newlineIndex !== -1) {
            const line = stderrBuffer.slice(0, newlineIndex)
            stderrBuffer = stderrBuffer.slice(newlineIndex + 1)
            observeStderrLine(line)
            newlineIndex = stderrBuffer.indexOf('\n')
          }
        })

        child.on('error', (error) => {
          complete()
          reject(error)
        })

        child.on('close', (code, signal) => {
          closed = true
          if (stdoutBuffer.trim()) {
            observeStreamLine(stdoutBuffer)
            stdoutBuffer = ''
          }
          if (stderrBuffer.trim()) {
            observeStderrLine(stderrBuffer)
            stderrBuffer = ''
          }
          exitResult = { code: code ?? (signal ? 130 : 1), signal }
          if (!killTimer || !signalRunnerProcess(child, 0)) complete()
        })
      })

      let unfinishedToolStepCount = 0
      for (const stepId of startedSteps) {
        if (!finishedSteps.has(stepId)) unfinishedToolStepCount += 1
      }

      if (!started) steering?.settle(directives, 'rejected', 'Follow-up session did not start')
      await checkpointChain
      if (checkpointAsyncError) {
        const asyncError = checkpointAsyncError
        checkpointAsyncError = undefined
        throw asyncError
      }
      return {
        ...childResult,
        interrupted,
        started,
        terminalResult: streamState.terminalResult,
        resultEventCount,
        ownedConversationId:
          !conversationIdInvalid && !conversationIdConflict && hasEstablishedPrimaryId ? turnConversationId : undefined,
        conversationIdInvalid,
        conversationIdConflict,
        unfinishedToolStepCount,
        completedStepCount,
        hasUsage,
        structuredError,
        toolCalls: [...turnToolCalls.values()],
        stderrTail,
      }
    }

    const evaluateQuotaRecovery = (
      result: Awaited<ReturnType<typeof runTurn>>,
      quotaRecoveriesUsed: number,
    ):
      | { eligible: true; reset: AgySubscriptionQuotaReset; conversationId: string }
      | { eligible: false; reason: string } => {
      if (adcAuth) return { eligible: false, reason: 'adc_auth_enabled' }
      if (quotaRecoveriesUsed >= MAX_AGY_QUOTA_RECOVERIES) {
        return { eligible: false, reason: 'quota_retry_limit_reached' }
      }
      if (
        result.signal !== null ||
        (result.code !== 0 && result.code !== 1 && result.code !== 3) ||
        result.terminalResult?.finishedReason === 'print_timeout' ||
        result.terminalResult?.finishedReason === 'interrupted'
      ) {
        return { eligible: false, reason: 'non_recoverable_exit' }
      }
      if (!result.started) return { eligible: false, reason: 'session_not_started' }
      if (result.resultEventCount !== 1) return { eligible: false, reason: 'ambiguous_terminal_result' }
      if (result.conversationIdInvalid) return { eligible: false, reason: 'invalid_owned_thread' }
      if (result.conversationIdConflict) return { eligible: false, reason: 'thread_id_mismatch' }
      const resultConversationId = result.terminalResult?.resultConversationId
      if (
        !result.ownedConversationId ||
        !resultConversationId ||
        resultConversationId !== result.ownedConversationId ||
        !isValidAgyConversationId(resultConversationId)
      ) {
        return { eligible: false, reason: 'missing_owned_thread' }
      }
      if (result.unfinishedToolStepCount > 0) return { eligible: false, reason: 'unfinished_tool_steps' }
      const reset = parseAgySubscriptionQuotaReset(result.terminalResult?.error, maxQuotaResetMs)
      if (!reset) {
        const unbounded = parseAgySubscriptionQuotaReset(result.terminalResult?.error, Number.MAX_SAFE_INTEGER)
        return { eligible: false, reason: unbounded ? 'reset_exceeds_max' : 'invalid_or_missing_reset' }
      }
      return { eligible: true, reset, conversationId: resultConversationId }
    }

    const evaluateNotFoundRecovery = async (
      result: Awaited<ReturnType<typeof runTurn>>,
      notFoundRecoveriesUsed: number,
      priorCompletedProgress: boolean,
    ): Promise<
      | { eligible: true; conversationId: string; backoffMs: number }
      | { eligible: false; reason: string; refusalCode?: SessionRecoveryRefusalCode }
    > => {
      if (notFoundRecoveriesUsed >= MAX_AGY_NOT_FOUND_RECOVERIES) {
        return { eligible: false, reason: 'not_found_retry_limit_reached' }
      }
      if (
        result.signal !== null ||
        (result.code !== 0 && result.code !== 1 && result.code !== 3) ||
        result.terminalResult?.finishedReason === 'print_timeout' ||
        result.terminalResult?.finishedReason === 'interrupted'
      ) {
        return { eligible: false, reason: 'non_recoverable_exit' }
      }
      if (!result.started) return { eligible: false, reason: 'session_not_started' }
      if (result.resultEventCount !== 1) {
        return { eligible: false, reason: 'ambiguous_terminal_result', refusalCode: 'ambiguous_turn_start' }
      }
      if (result.conversationIdInvalid) return { eligible: false, reason: 'invalid_owned_thread' }
      if (result.conversationIdConflict) {
        return { eligible: false, reason: 'thread_id_mismatch', refusalCode: 'needs_reconciliation' }
      }
      const resultConversationId = result.terminalResult?.resultConversationId
      if (
        !result.ownedConversationId ||
        !resultConversationId ||
        resultConversationId !== result.ownedConversationId ||
        !isValidAgyConversationId(resultConversationId)
      ) {
        return { eligible: false, reason: 'missing_owned_thread' }
      }
      if (result.unfinishedToolStepCount > 0) {
        return { eligible: false, reason: 'unfinished_tool_steps', refusalCode: 'unresolved_tool_calls' }
      }
      const establishedProgress = priorCompletedProgress || result.completedStepCount > 0 || result.hasUsage
      if (!establishedProgress) {
        return { eligible: false, reason: 'session_not_established' }
      }
      const nativeInspection = await inspectNative({
        homeDir,
        conversationId: resultConversationId,
        signal: options.abortSignal,
      })
      if (!nativeInspection.available) {
        return { eligible: false, reason: 'native_state_unavailable', refusalCode: 'native_state_unavailable' }
      }
      if (nativeInspection.corrupted) {
        return { eligible: false, reason: 'native_state_corrupted', refusalCode: 'native_state_corrupted' }
      }
      if (!nativeInspection.sessionExists) {
        return { eligible: false, reason: 'missing_native_session', refusalCode: 'missing_native_session' }
      }
      if (nativeInspection.waitingOnApproval || nativeInspection.waitingOnUserInput) {
        return {
          eligible: false,
          reason: 'pending_approval_unresolved',
          refusalCode: 'pending_approval_requires_reconciliation',
        }
      }
      if (nativeInspection.unresolvedToolCallIds.length > 0) {
        return { eligible: false, reason: 'unresolved_native_tool_calls', refusalCode: 'unresolved_tool_calls' }
      }
      return {
        eligible: true,
        conversationId: resultConversationId,
        backoffMs: transientRetryBackoffMs * 2 ** notFoundRecoveriesUsed,
      }
    }

    steering?.start()
    let directives = (await steering?.boundary()) ?? []
    let nextPrompt = directives.length
      ? `${effectivePrompt}

${steeringPrompt(directives)}`
      : effectivePrompt
    let resume = initialThreadId
    let quotaRecoveriesUsed = 0
    let notFoundRecoveriesUsed = 0
    let priorCompletedProgress = Boolean(initialThreadId || checkpointState?.turns.length)
    let nextOperationId = recovery?.operationId ?? 'turn-1'
    let lastTurnCompletedCleanly = false
    let skipTurnExecution = false

    const exportAgyStateIfAvailable = async (operationId: string) => {
      if (!recovery || !recoveryFence || !conversationId || !isValidAgyConversationId(conversationId)) return
      const exported = await exportAgyNativeSessionState({
        homeDir,
        conversationId,
        fence: recoveryFence,
        operationId,
        checkpointStore: recovery.checkpointStore,
        signal: options.abortSignal,
      })
      if (exported) currentStateRef = exported
    }

    for (let turnNumber = 1; ; turnNumber++) {
      options.abortSignal?.throwIfAborted()
      const prepared = await prepareAgyLogicalTurn({
        operationId: nextOperationId,
        promptText: nextPrompt,
        explicitResumeId: resume,
        inProcessPendingDirectiveIds: directives.map((directive) => directive.id),
        inProcessCompletedTurn: lastTurnCompletedCleanly,
      })
      lastTurnCompletedCleanly = false
      if (prepared.action === 'reuse_completed_result' && prepared.reusedResult) {
        conversationId = prepared.reusedResult.threadId ?? prepared.resumeConversationId ?? conversationId
        responseText = prepared.reusedResult.responseText
        responseTruncated = prepared.reusedResult.responseTruncated
        skipTurnExecution = true
        steering?.seal()
        break
      }
      if (prepared.action === 'resume_turn' && prepared.resumeConversationId) {
        resume = prepared.resumeConversationId
        conversationId = prepared.resumeConversationId
        ownedConversationId = prepared.resumeConversationId
      }

      let activeTurnIndex: number | undefined
      if (recovery && prepared.operation) {
        currentOperation = prepared.operation
        activeTurnIndex = checkpointTurns.length
        checkpointTurns.push({
          operationId: prepared.operation.operationId,
          inputDigest: prepared.operation.inputDigest,
          turnId: `turn-${turnNumber}`,
          turnSequence: activeTurnIndex + 1,
          status: 'starting',
          startedAt: now().toISOString(),
          toolCalls: [],
        })
        await saveRecoveryCheckpoint('starting')
      }

      const result = await runTurn(turnNumber, nextPrompt, resume, directives, activeTurnIndex).catch(
        (error: unknown) => {
          steering?.settle(directives, 'rejected', 'Follow-up session did not start')
          throw error
        },
      )
      exitCode = result.code
      exitSignal = result.signal
      if (result.conversationIdInvalid) ownedConversationIdInvalid = true
      if (result.conversationIdConflict) ownedConversationIdConflict = true
      if (!ownedConversationIdInvalid && !ownedConversationIdConflict && result.ownedConversationId) {
        ownedConversationId = result.ownedConversationId
      }
      if (result.interrupted && !result.terminalResult) {
        telemetry?.observe({
          method: 'turn/completed',
          params: {
            threadId: conversationId ?? 'agy-session',
            turnId: `turn-${turnNumber}`,
            turn: { status: 'interrupted' },
          },
        })
      }
      const terminalResult = result.terminalResult
      if (terminalResult?.finishedReason) {
        lastFinishedReason = terminalResult.finishedReason
      }
      const turnFinalStatus: TurnIdentity['status'] =
        result.unfinishedToolStepCount > 0
          ? 'unknown'
          : options.abortSignal?.aborted ||
              result.interrupted ||
              terminalResult?.status === 'CANCELED' ||
              terminalResult?.status === 'INTERRUPTED'
            ? 'interrupted'
            : exitCode === 0 && terminalResult?.status === 'SUCCESS'
              ? 'completed'
              : 'failed'
      if (recovery && activeTurnIndex !== undefined && checkpointTurns[activeTurnIndex]) {
        checkpointTurns[activeTurnIndex] = {
          ...checkpointTurns[activeTurnIndex]!,
          turnId: `turn-${turnNumber}`,
          status: turnFinalStatus,
          finishedAt: now().toISOString(),
          toolCalls: result.toolCalls,
        }
        await exportAgyStateIfAvailable(nextOperationId)
      }
      if (terminalResult?.status === 'ERROR' && isAgySubscriptionQuotaError(terminalResult.error)) {
        if (options.abortSignal?.aborted) {
          steering?.seal()
          exitCode = 130
          throw new Error(`agy-cli cancelled${exitSignal ? ` (${exitSignal})` : ''}`)
        }
        const decision = evaluateQuotaRecovery(result, quotaRecoveriesUsed)
        if (!decision.eligible) {
          writeQuotaEvent({
            type: 'quota_reset_wait_skipped',
            adapter: 'agy-cli',
            threadId: result.ownedConversationId ?? conversationId ?? null,
            turnId: `turn-${turnNumber}`,
            reason: decision.reason,
          })
          if (recovery) {
            await saveRecoveryCheckpoint(
              result.unfinishedToolStepCount > 0 ? 'needs_reconciliation' : 'failed',
              result.unfinishedToolStepCount > 0 ? { refusalReason: 'unresolved_tool_calls' } : undefined,
            )
          }
          steering?.seal()
          exitCode = exitCode || 1
          throw new Error(terminalResult.error)
        }
        if (recovery) {
          await saveRecoveryCheckpoint('idle')
        }
        const waitStartedAtMs = now().getTime()
        const waitMs = Math.min(decision.reset.resetMs + quotaResetBufferMs, maxQuotaResetMs)
        const resumeAtMs = waitStartedAtMs + waitMs
        const attempt = quotaRecoveriesUsed + 1
        telemetry?.observe({
          method: 'account/rateLimits/updated',
          params: {
            threadId: decision.conversationId,
            turnId: `turn-${turnNumber}`,
            rateLimits: {
              limitId: 'agy-subscription',
              limitName: 'Individual quota',
              primary: {
                usedPercent: 100,
                windowDurationMins: null,
                resetsAt: Math.max(0, Math.ceil(resumeAtMs / 1000)),
              },
              secondary: null,
            },
          },
        })
        writeQuotaEvent({
          type: 'quota_reset_wait_queued',
          adapter: 'agy-cli',
          threadId: decision.conversationId,
          turnId: `turn-${turnNumber}`,
          attempt,
          maxAttempts: MAX_AGY_QUOTA_RECOVERIES,
          resetText: decision.reset.resetText,
          resetMs: decision.reset.resetMs,
          waitMs,
          resumeAt: new Date(resumeAtMs).toISOString(),
        })
        const abortQuotaWait = (): never => {
          writeQuotaEvent({
            type: 'quota_reset_wait_cancelled',
            adapter: 'agy-cli',
            threadId: decision.conversationId,
            turnId: `turn-${turnNumber}`,
            attempt,
            waitedMs: Math.max(0, now().getTime() - waitStartedAtMs),
            reason: 'aborted',
          })
          steering?.seal()
          exitCode = 130
          throw new Error('agy-cli cancelled while waiting for subscription quota reset')
        }
        void telemetry?.flush()
        try {
          await waitForQuotaReset(waitMs, options.abortSignal)
        } catch (waitError) {
          if (options.abortSignal?.aborted) abortQuotaWait()
          throw waitError
        }
        if (options.abortSignal?.aborted) abortQuotaWait()
        const waitFinishedAtMs = now().getTime()
        directives = (await steering?.boundary()) ?? []
        if (options.abortSignal?.aborted) {
          steering?.seal()
          exitCode = 130
          throw new Error('agy-cli cancelled while waiting for subscription quota reset')
        }
        quotaRecoveriesUsed = attempt
        if (result.completedStepCount > 0 || result.hasUsage) priorCompletedProgress = true
        pendingRecoveryStart = {
          type: 'quota_reset_continuation_started',
          adapter: 'agy-cli',
          threadId: decision.conversationId,
          previousTurnId: `turn-${turnNumber}`,
          turnId: `turn-${turnNumber + 1}`,
          attempt,
          waitedMs: Math.max(0, waitFinishedAtMs - waitStartedAtMs),
          steeringDirectives: directives.length,
        }
        resume = decision.conversationId
        nextOperationId = `quota-continuation-${attempt}`
        nextPrompt = buildQuotaResetContinuationPrompt(directives)
        continue
      }
      if (
        (terminalResult?.status === 'ERROR' || exitCode !== 0) &&
        isAgyTransientNotFoundError(terminalResult?.error, result.structuredError)
      ) {
        if (options.abortSignal?.aborted) {
          steering?.seal()
          exitCode = 130
          throw new Error(`agy-cli cancelled${exitSignal ? ` (${exitSignal})` : ''}`)
        }
        const errorDetail =
          terminalResult?.error ??
          result.structuredError?.shortError ??
          'NOT_FOUND (code 404): Requested entity was not found.'
        const decision = await evaluateNotFoundRecovery(result, notFoundRecoveriesUsed, priorCompletedProgress)
        if (!decision.eligible) {
          writeQuotaEvent({
            type: 'transient_error_recovery_skipped',
            adapter: 'agy-cli',
            errorKind: 'not_found_404',
            threadId: result.ownedConversationId ?? conversationId ?? null,
            turnId: `turn-${turnNumber}`,
            reason: decision.reason,
            ...(decision.refusalCode ? { refusalCode: decision.refusalCode } : {}),
            errorId: result.structuredError?.errorId ?? null,
          })
          if (recovery) {
            await saveRecoveryCheckpoint(decision.refusalCode ? 'needs_reconciliation' : 'failed', {
              ...(decision.refusalCode ? { refusalReason: decision.refusalCode } : {}),
              signal: remoteFlush.signal,
            })
          }
          steering?.seal()
          exitCode = exitCode || 1
          if (decision.refusalCode) {
            throw new DurableSessionRecoveryError(
              decision.refusalCode,
              `AGY NOT_FOUND (404) recovery refused (${decision.reason}): ${errorDetail}`,
            )
          }
          throw new Error(errorDetail)
        }
        if (recovery) {
          await saveRecoveryCheckpoint('idle')
        }
        const waitStartedAtMs = now().getTime()
        const attempt = notFoundRecoveriesUsed + 1
        writeQuotaEvent({
          type: 'transient_error_recovery_queued',
          adapter: 'agy-cli',
          errorKind: 'not_found_404',
          threadId: decision.conversationId,
          turnId: `turn-${turnNumber}`,
          attempt,
          maxAttempts: MAX_AGY_NOT_FOUND_RECOVERIES,
          waitMs: decision.backoffMs,
          errorId: result.structuredError?.errorId ?? null,
        })
        const abortNotFoundWait = (): never => {
          writeQuotaEvent({
            type: 'transient_error_recovery_cancelled',
            adapter: 'agy-cli',
            errorKind: 'not_found_404',
            threadId: decision.conversationId,
            turnId: `turn-${turnNumber}`,
            attempt,
            waitedMs: Math.max(0, now().getTime() - waitStartedAtMs),
            reason: 'aborted',
          })
          steering?.seal()
          exitCode = 130
          throw new Error('agy-cli cancelled while waiting to recover from transient NOT_FOUND (404)')
        }
        void telemetry?.flush()
        try {
          if (decision.backoffMs > 0) {
            await waitForTransientRetry(decision.backoffMs, options.abortSignal)
          }
        } catch (waitError) {
          if (options.abortSignal?.aborted) abortNotFoundWait()
          throw waitError
        }
        if (options.abortSignal?.aborted) abortNotFoundWait()
        const waitFinishedAtMs = now().getTime()
        directives = (await steering?.boundary()) ?? []
        if (options.abortSignal?.aborted) abortNotFoundWait()
        notFoundRecoveriesUsed = attempt
        priorCompletedProgress = true
        pendingRecoveryStart = {
          type: 'transient_error_recovery_started',
          adapter: 'agy-cli',
          errorKind: 'not_found_404',
          threadId: decision.conversationId,
          previousTurnId: `turn-${turnNumber}`,
          turnId: `turn-${turnNumber + 1}`,
          attempt,
          waitedMs: Math.max(0, waitFinishedAtMs - waitStartedAtMs),
          steeringDirectives: directives.length,
        }
        resume = decision.conversationId
        nextOperationId = `not-found-continuation-${attempt}`
        nextPrompt = buildNotFoundRecoveryContinuationPrompt(directives)
        continue
      }
      if (result.completedStepCount > 0 || result.hasUsage) {
        priorCompletedProgress = true
      }
      if (result.unfinishedToolStepCount > 0) {
        if (recovery) {
          await saveRecoveryCheckpoint('needs_reconciliation', {
            refusalReason: 'unresolved_tool_calls',
            signal: remoteFlush.signal,
          })
        }
        steering?.seal()
        exitCode = exitCode || 1
        throw new DurableSessionRecoveryError(
          'unresolved_tool_calls',
          'AGY turn ended with unresolved tool call(s) requiring reconciliation',
        )
      }
      if (
        recovery &&
        (turnFinalStatus === 'completed' || (turnFinalStatus === 'interrupted' && !options.abortSignal?.aborted))
      ) {
        await saveRecoveryCheckpoint('idle')
      }
      directives = options.abortSignal?.aborted ? [] : ((await steering?.boundary()) ?? [])
      if (directives.length && !options.abortSignal?.aborted) {
        const tools = telemetry
          ?.snapshot()
          .recentEvents?.filter(({ type }) => type === 'tool')
          .map(({ text }) => text)
        const preview = redactCredentials(responseText).slice(-2048)
        const summary = [preview, ...(tools ?? [])].filter(Boolean).join('\n')
        const continuation = [
          steeringPrompt(directives),
          'Keep the existing workspace. Inspect it before making further changes.',
          ...(summary
            ? [
                `Prior step summary:
${summary}`,
              ]
            : []),
        ].join('\n\n')
        resume = conversationId
        lastTurnCompletedCleanly = turnFinalStatus === 'completed' && result.unfinishedToolStepCount === 0
        nextOperationId = `steering-turn-${turnNumber + 1}`
        nextPrompt = resume
          ? continuation
          : `${effectivePrompt}

${continuation}`
        continue
      }
      steering?.seal()
      if (
        options.abortSignal?.aborted ||
        terminalResult?.status === 'CANCELED' ||
        terminalResult?.status === 'INTERRUPTED'
      ) {
        if (recovery) {
          await saveRecoveryCheckpoint(result.unfinishedToolStepCount > 0 ? 'needs_reconciliation' : 'cancelled', {
            ...(result.unfinishedToolStepCount > 0 ? { refusalReason: 'unresolved_tool_calls' } : {}),
            signal: remoteFlush.signal,
          })
        }
        exitCode = 130
        throw new Error(terminalResult?.error ?? `agy-cli cancelled${exitSignal ? ` (${exitSignal})` : ''}`)
      }
      if (exitCode !== 0 || terminalResult?.status !== 'SUCCESS') {
        if (recovery) {
          await saveRecoveryCheckpoint(result.unfinishedToolStepCount > 0 ? 'needs_reconciliation' : 'failed', {
            ...(result.unfinishedToolStepCount > 0 ? { refusalReason: 'unresolved_tool_calls' } : {}),
            signal: remoteFlush.signal,
          })
        }
        const geminiHomeTmpfs = resolvedHomeDir ? await readAgyGeminiHomeTmpfsUsage(resolvedHomeDir) : undefined
        const detail = formatAgyTurnFailureMessage({
          exitCode,
          exitSignal,
          terminalResult,
          stderrTail: result.stderrTail,
          geminiHomeTmpfs,
        })
        exitCode = exitCode || 1
        throw new Error(detail)
      }
      if (responseTruncated) responseText = responseText.slice(0, responseText.lastIndexOf('\n') + 1)
      responseText = redactCredentials(responseText)
      break
    }
    await telemetry.refreshDiff(options.abortSignal)

    const resultPayload = {
      schemaVersion: 'agents.proompteng.ai/result/v1',
      threadId: conversationId,
      responseText,
      responseTruncated,
      trajectory: telemetry.trajectorySummary(),
    }

    if (recovery && recoveryFence && !skipTurnExecution) {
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
    }

    if (spec.artifacts?.resultPath) {
      await ensureFileDirectory(spec.artifacts.resultPath)
      await writeFile(spec.artifacts.resultPath, `${stringifyRunnerOutput(resultPayload, 2)}\n`, { mode: 0o600 })
    }

    exitCode = 0
  } catch (error) {
    caughtError = error
    errorMessage = describeRunnerError(error)
    if (options.abortSignal?.aborted && exitCode !== 130) {
      exitCode = 130
    } else if (exitCode === 0) {
      exitCode = 1
    }
    telemetry?.observe({ method: 'error', params: { error: { message: errorMessage } } })
  } finally {
    await stagedCreds?.cleanup().catch(() => undefined)
    const signal = remoteFlush.signal
    await steering?.close(signal)
    const finishArtifacts = async () => {
      const log = logStream
      logStream = null
      if (log) {
        await waitWithSignal(new Promise<void>((resolve) => log.end(resolve)), signal)
      }

      outputArtifacts = withDerivedRunnerLogKey(outputArtifacts, Boolean(logPath))

      const upload = options.uploadArtifacts ?? uploadOutputArtifacts
      const uploadMatching = async (isLog: boolean, uploadSignal: AbortSignal) => {
        const artifacts = outputArtifacts.filter((artifact) => (artifact.name === 'runner-log') === isLog)
        if (artifacts.length === 0) return
        uploadSignal.throwIfAborted()
        const uploaded = await waitWithSignal(upload(artifacts, { env: baseEnv, signal: uploadSignal }), uploadSignal)
        outputArtifacts = outputArtifacts.map(
          (artifact) => uploaded.find((retained) => retained.name === artifact.name) ?? artifact,
        )
      }
      await uploadMatching(true, signal)
      if (exitCode === 0 && !options.abortSignal?.aborted) {
        await uploadMatching(false, options.abortSignal ?? signal)
      }
    }
    // Queue the terminal heartbeat in the log before closing it, then flush both in parallel.
    const [finalTelemetry] = await Promise.all([
      telemetry?.finish(signal),
      finishArtifacts().catch((artifactError: unknown) => {
        caughtError ??= artifactError
        const detail = toErrorMessage(artifactError)
        errorMessage = errorMessage ? `${errorMessage}; ${detail}` : detail
        if (exitCode !== 130) exitCode = 1
      }),
    ]).finally(remoteFlush.dispose)
    if (options.abortSignal?.aborted) exitCode = 130

    let observedOrchestrator: AgyObservedOrchestratorModels | null = null
    if (resolvedHomeDir && conversationId && isValidAgyConversationId(conversationId)) {
      observedOrchestrator = await readAgyObservedOrchestratorModels({
        homeDir: resolvedHomeDir,
        conversationId,
      }).catch(() => null)
    }

    const orchestratorStatus: AgyOrchestratorStatus | undefined =
      resolvedExecution?.isOrchestrator || observedOrchestrator?.handoffObserved
        ? {
            ...(resolvedExecution?.orchestrator?.planner ? { planner: resolvedExecution.orchestrator.planner } : {}),
            ...(resolvedExecution?.orchestrator?.executor ? { executor: resolvedExecution.orchestrator.executor } : {}),
            ...(observedOrchestrator?.observedPlanner ? { observedPlanner: observedOrchestrator.observedPlanner } : {}),
            ...(observedOrchestrator?.observedExecutor
              ? { observedExecutor: observedOrchestrator.observedExecutor }
              : {}),
            ...(observedOrchestrator ? { handoffObserved: observedOrchestrator.handoffObserved } : {}),
          }
        : undefined
    const reportedModel = resolvedExecution?.model ?? canonicalizeAgyModelIdentifier(adapter.model) ?? adapter.model
    const reportedEffort = resolvedExecution?.effort ?? adapter.effort

    const runnerStatus: AgyCliRunnerStatus = {
      provider: spec.provider,
      adapter: 'agy-cli',
      binary,
      ...(finalTelemetry ? { telemetry: finalTelemetry } : {}),
      exitCode,
      ...(exitSignal ? { signal: exitSignal } : {}),
      status: exitCode === 0 ? 'succeeded' : exitCode === 130 ? 'cancelled' : 'failed',
      startedAt,
      finishedAt: timestampUtc(now),
      ...(conversationId ? { threadId: conversationId } : {}),
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedEffort ? { effort: reportedEffort } : {}),
      ...(orchestratorStatus && Object.keys(orchestratorStatus).length > 0 ? { orchestrator: orchestratorStatus } : {}),
      ...(lastFinishedReason ? { finishedReason: lastFinishedReason } : {}),
      ...(adapter.cwd !== undefined ? { cwd: adapter.cwd } : {}),
      ...(responseText
        ? {
            result: {
              text: responseText.slice(0, AGENT_RUNNER_RESULT_PREVIEW_CHARS),
              truncated: responseTruncated || responseText.length > AGENT_RUNNER_RESULT_PREVIEW_CHARS,
            },
          }
        : {}),
      artifacts: {
        statusPath,
        logPath,
        ...(outputArtifacts.length > 0 ? { outputArtifacts } : {}),
      },
      ...(errorMessage ? { error: errorMessage.slice(0, 640) } : {}),
      ...(isDurableSessionRecoveryError(caughtError) ? { reconciliationReason: caughtError.code } : {}),
    }

    try {
      await writeStatus(statusPath, runnerStatus)
    } catch (statusError) {
      if (!caughtError) {
        caughtError = statusError
        errorMessage = toErrorMessage(statusError)
        exitCode = 1
      } else {
        process.stderr.write(`failed to write agy-cli runner status: ${toErrorMessage(statusError)}\n`)
      }
    }
  }

  if (caughtError) {
    if (isDurableSessionRecoveryError(caughtError)) throw caughtError
    throw new Error(errorMessage ?? describeRunnerError(caughtError))
  }

  return exitCode
}
