import type * as restate from '@restatedev/restate-sdk'

export const AGENT_RUN_EXECUTION_WORKFLOW_NAME = 'AgentRunExecution' as const

export const AGENT_RUN_TERMINAL_PHASES = ['Succeeded', 'Failed', 'Cancelled'] as const
export type AgentRunTerminalPhase = (typeof AGENT_RUN_TERMINAL_PHASES)[number]

export const AGENT_RUN_STOP_REASONS = ['identity_lost', 'superseded'] as const
export type AgentRunStopReason = (typeof AGENT_RUN_STOP_REASONS)[number]

export type AgentRunWakeSource = 'initial' | 'timer' | 'signal'

export const DEFAULT_MIN_WAIT_DELAY_MS = 1_000
export const DEFAULT_MAX_WAIT_DELAY_MS = 300_000
export const DEFAULT_AMBIGUOUS_START_DELAY_MS = 5_000
export const DEFAULT_SIGNAL_DEBOUNCE_MS = 1_000
export const DEFAULT_MAX_SIGNAL_DEBOUNCE_MS = 10_000
export const DEFAULT_MAX_RECONCILE_STEPS = 1_000
export const DEFAULT_RECONCILE_INITIAL_RETRY_INTERVAL_MS = 500
export const DEFAULT_RECONCILE_MAX_RETRY_INTERVAL_MS = 15_000
export const DEFAULT_RECONCILE_RETRY_FACTOR = 2
export const DEFAULT_WORKFLOW_INACTIVITY_TIMEOUT_MS = 120_000
export const DEFAULT_WORKFLOW_ABORT_TIMEOUT_MS = 15_000
export const DEFAULT_WORKFLOW_RETENTION_MS = 24 * 60 * 60_000

const MIN_CONFIGURABLE_DELAY_MS = 100
const MAX_CONFIGURABLE_DELAY_MS = 24 * 60 * 60_000
const MAX_SAFE_REASON_LENGTH = 64
const MAX_SAFE_ERROR_MESSAGE_LENGTH = 240

const KUBE_DNS_LABEL_PATTERN = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const KUBE_DNS_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/
const AGENT_RUN_UID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MACHINE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

const INPUT_ALLOWED_KEYS = new Set(['namespace', 'name', 'uid'])
const WAKE_INPUT_ALLOWED_KEYS = new Set(['uid'])
const WAIT_RESULT_ALLOWED_KEYS = new Set(['outcome', 'delayMs', 'reason', 'ambiguousStart'])
const COMPLETED_RESULT_ALLOWED_KEYS = new Set(['outcome', 'phase', 'reason'])
const STOPPED_RESULT_ALLOWED_KEYS = new Set(['outcome', 'reason'])
const EXECUTION_COMPLETED_ALLOWED_KEYS = new Set(['outcome', 'run', 'phase', 'steps', 'reason'])
const EXECUTION_STOPPED_ALLOWED_KEYS = new Set(['outcome', 'run', 'reason', 'steps'])

/**
 * Minimal durable workflow input bound strictly to immutable Kubernetes AgentRun identity.
 * No task prompts, credentials, logs, model data, or arbitrary payloads are allowed.
 */
export interface AgentRunExecutionInput {
  readonly namespace: string
  readonly name: string
  readonly uid: string
}

/**
 * Minimal wake signal input for external job-change notifications.
 * Accepts an empty body / `{}` or `{ uid }` matching the workflow key.
 */
export interface AgentRunWakeSignalInput {
  readonly uid?: string
}

export type AgentRunWakeSignalResult =
  | { readonly woken: true; readonly epoch: number }
  | {
      readonly woken: false
      readonly reason: 'not_started' | 'finished' | 'already_woken'
      readonly epoch?: number
    }

/**
 * Context passed to the injected provider-neutral reconcile operation for one logical reconcile.
 */
export interface AgentRunReconcileRequest {
  readonly run: AgentRunExecutionInput
  readonly step: number
  readonly idempotencyKey: string
  readonly stepKey: string
  readonly previousStartAmbiguous: boolean
  readonly wakeSource: AgentRunWakeSource
  readonly signal: AbortSignal
}

export interface AgentRunReconcileWaitResult {
  readonly outcome: 'wait'
  readonly delayMs: number
  readonly reason?: string
  readonly ambiguousStart?: boolean
}

export interface AgentRunReconcileCompletedResult {
  readonly outcome: 'completed'
  readonly phase: AgentRunTerminalPhase
  readonly reason?: string
}

export interface AgentRunReconcileStoppedResult {
  readonly outcome: 'stopped'
  readonly reason: AgentRunStopReason
}

export type AgentRunReconcileResult =
  | AgentRunReconcileWaitResult
  | AgentRunReconcileCompletedResult
  | AgentRunReconcileStoppedResult

export type AgentRunReconcileOperation = (request: AgentRunReconcileRequest) => Promise<AgentRunReconcileResult>

export type AgentRunExecutionResult =
  | {
      readonly outcome: 'completed'
      readonly run: AgentRunExecutionInput
      readonly phase: AgentRunTerminalPhase
      readonly steps: number
      readonly reason?: string
    }
  | {
      readonly outcome: 'stopped'
      readonly run: AgentRunExecutionInput
      readonly reason: AgentRunStopReason
      readonly steps: number
    }

export interface AgentRunReconcileRetryPolicy {
  readonly initialRetryIntervalMs?: number
  readonly maxRetryIntervalMs?: number
  readonly retryIntervalFactor?: number
  readonly maxRetryAttempts?: number
  readonly maxRetryDurationMs?: number
}

export interface AgentRunExecutionOptions {
  readonly minWaitDelayMs?: number
  readonly maxWaitDelayMs?: number
  readonly ambiguousStartDelayMs?: number
  readonly signalDebounceMs?: number
  readonly maxSignalDebounceMs?: number
  readonly maxReconcileSteps?: number
  readonly reconcileRetryPolicy?: AgentRunReconcileRetryPolicy
  readonly inactivityTimeoutMs?: number
  readonly abortTimeoutMs?: number
  readonly workflowRetentionMs?: number
  readonly ingressPrivate?: boolean
  readonly hooks?: readonly restate.HooksProvider[]
}

export interface ResolvedAgentRunExecutionConfig {
  readonly minWaitDelayMs: number
  readonly maxWaitDelayMs: number
  readonly ambiguousStartDelayMs: number
  readonly signalDebounceMs: number
  readonly maxSignalDebounceMs: number
  readonly maxReconcileSteps: number
  readonly reconcileRetryPolicy: {
    readonly initialRetryIntervalMs: number
    readonly maxRetryIntervalMs: number
    readonly retryIntervalFactor: number
    readonly maxRetryAttempts?: number
    readonly maxRetryDurationMs?: number
  }
  readonly inactivityTimeoutMs: number
  readonly abortTimeoutMs: number
  readonly workflowRetentionMs: number
  readonly ingressPrivate?: boolean
  readonly hooks: readonly restate.HooksProvider[]
}

export interface AgentRunExecutionDependencies {
  readonly reconcile: AgentRunReconcileOperation
  readonly options?: AgentRunExecutionOptions
}

export class AgentRunContractValidationError extends Error {
  readonly errorCode: number
  readonly reason: string

  constructor(message: string, options?: { readonly errorCode?: number; readonly reason?: string }) {
    super(message)
    this.name = 'AgentRunContractValidationError'
    this.errorCode = options?.errorCode ?? 400
    this.reason = options?.reason ?? 'ContractValidationFailed'
  }
}

/**
 * Thrown by a reconciler when a runtime/job start attempt may have taken effect externally
 * without a durable confirmation. The workflow journals this as an ambiguous-start wait and
 * advances to an observation/adoption step instead of blindly retrying the start in place.
 */
export class AgentRunAmbiguousStartError extends Error {
  readonly retryAfterMs?: number
  readonly reason: string

  constructor(
    message = 'AgentRun start outcome is ambiguous',
    options?: { readonly retryAfterMs?: number; readonly reason?: string; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentRunAmbiguousStartError'
    this.retryAfterMs = options?.retryAfterMs
    this.reason = sanitizeMachineReason(options?.reason) ?? 'AmbiguousStart'
  }
}

/**
 * Explicit non-retryable domain failure raised by a reconciler.
 */
export class AgentRunTerminalError extends Error {
  readonly errorCode: number
  readonly reason?: string

  constructor(
    message: string,
    options?: { readonly errorCode?: number; readonly reason?: string; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentRunTerminalError'
    this.errorCode = options?.errorCode ?? 500
    this.reason = sanitizeMachineReason(options?.reason)
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const assertAllowedKeys = (
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  errorCode: 400 | 500 = 400,
): void => {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new AgentRunContractValidationError(`${label} contains disallowed properties`, {
        errorCode,
        reason: 'DisallowedProperties',
      })
    }
  }
}

const isTerminalPhase = (value: unknown): value is AgentRunTerminalPhase =>
  typeof value === 'string' && (AGENT_RUN_TERMINAL_PHASES as readonly string[]).includes(value)

const isStopReason = (value: unknown): value is AgentRunStopReason =>
  typeof value === 'string' && (AGENT_RUN_STOP_REASONS as readonly string[]).includes(value)

export const sanitizeMachineReason = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SAFE_REASON_LENGTH) return undefined
  return MACHINE_REASON_PATTERN.test(trimmed) ? trimmed : undefined
}

export const sanitizeTerminalMessage = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback
  const compact = value.replace(/[\r\n\t]+/g, ' ').trim()
  if (compact.length === 0) return fallback
  return compact.length <= MAX_SAFE_ERROR_MESSAGE_LENGTH
    ? compact
    : `${compact.slice(0, MAX_SAFE_ERROR_MESSAGE_LENGTH - 3).trimEnd()}...`
}

export const validateAgentRunUid = (raw: unknown, label = 'AgentRun uid'): string => {
  if (typeof raw !== 'string' || !AGENT_RUN_UID_PATTERN.test(raw)) {
    throw new AgentRunContractValidationError(`${label} must be a valid immutable UID`, {
      errorCode: 400,
      reason: 'InvalidUid',
    })
  }
  return raw
}

export const parseAgentRunExecutionInput = (raw: unknown): AgentRunExecutionInput => {
  if (!isPlainObject(raw)) {
    throw new AgentRunContractValidationError('AgentRunExecution input must be a plain object', {
      errorCode: 400,
      reason: 'InvalidInput',
    })
  }
  assertAllowedKeys(raw, INPUT_ALLOWED_KEYS, 'AgentRunExecution input')

  const { namespace, name, uid } = raw
  if (typeof namespace !== 'string' || !KUBE_DNS_LABEL_PATTERN.test(namespace)) {
    throw new AgentRunContractValidationError(
      'AgentRunExecution input.namespace must be a valid Kubernetes DNS label',
      {
        errorCode: 400,
        reason: 'InvalidNamespace',
      },
    )
  }
  if (typeof name !== 'string' || name.length > 253 || !KUBE_DNS_SUBDOMAIN_PATTERN.test(name)) {
    throw new AgentRunContractValidationError('AgentRunExecution input.name must be a valid Kubernetes resource name', {
      errorCode: 400,
      reason: 'InvalidName',
    })
  }
  const validatedUid = validateAgentRunUid(uid, 'AgentRunExecution input.uid')
  return { namespace, name, uid: validatedUid }
}

export const validateWorkflowKeyMatchesInput = (workflowKey: unknown, input: AgentRunExecutionInput): string => {
  const validatedKey = validateAgentRunUid(workflowKey, 'AgentRunExecution workflow key')
  if (validatedKey !== input.uid) {
    throw new AgentRunContractValidationError('AgentRunExecution workflow key must equal input.uid', {
      errorCode: 400,
      reason: 'WorkflowKeyMismatch',
    })
  }
  return validatedKey
}

export const parseAgentRunWakeSignalInput = (raw: unknown): AgentRunWakeSignalInput => {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) {
    throw new AgentRunContractValidationError('AgentRunExecution wake input must be empty or a plain object', {
      errorCode: 400,
      reason: 'InvalidWakeInput',
    })
  }
  assertAllowedKeys(raw, WAKE_INPUT_ALLOWED_KEYS, 'AgentRunExecution wake input')
  if (raw.uid === undefined) return {}
  return { uid: validateAgentRunUid(raw.uid, 'AgentRunExecution wake input.uid') }
}

const parseOptionalReason = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !MACHINE_REASON_PATTERN.test(value)) {
    throw new AgentRunContractValidationError(`${label} must be a short machine reason code`, {
      errorCode: 500,
      reason: 'InvalidReason',
    })
  }
  return value
}

export const parseAgentRunReconcileResult = (raw: unknown): AgentRunReconcileResult => {
  if (!isPlainObject(raw)) {
    throw new AgentRunContractValidationError('AgentRun reconcile result must be a plain object', {
      errorCode: 500,
      reason: 'InvalidReconcileResult',
    })
  }

  const outcome = raw.outcome
  if (outcome === 'wait') {
    assertAllowedKeys(raw, WAIT_RESULT_ALLOWED_KEYS, 'AgentRun reconcile wait result', 500)
    if (typeof raw.delayMs !== 'number' || !Number.isFinite(raw.delayMs) || raw.delayMs < 0) {
      throw new AgentRunContractValidationError('AgentRun reconcile wait result delayMs must be a finite number >= 0', {
        errorCode: 500,
        reason: 'InvalidWaitDelay',
      })
    }
    const reason = parseOptionalReason(raw.reason, 'AgentRun reconcile wait result reason')
    if (raw.ambiguousStart !== undefined && typeof raw.ambiguousStart !== 'boolean') {
      throw new AgentRunContractValidationError('AgentRun reconcile wait result ambiguousStart must be a boolean', {
        errorCode: 500,
        reason: 'InvalidAmbiguousStartFlag',
      })
    }
    return {
      outcome: 'wait',
      delayMs: Math.trunc(raw.delayMs),
      ...(reason === undefined ? {} : { reason }),
      ...(raw.ambiguousStart === true ? { ambiguousStart: true } : {}),
    }
  }

  if (outcome === 'completed') {
    assertAllowedKeys(raw, COMPLETED_RESULT_ALLOWED_KEYS, 'AgentRun reconcile completed result', 500)
    if (!isTerminalPhase(raw.phase)) {
      throw new AgentRunContractValidationError(
        'AgentRun reconcile completed result phase must be Succeeded, Failed, or Cancelled',
        { errorCode: 500, reason: 'InvalidTerminalPhase' },
      )
    }
    const reason = parseOptionalReason(raw.reason, 'AgentRun reconcile completed result reason')
    return {
      outcome: 'completed',
      phase: raw.phase,
      ...(reason === undefined ? {} : { reason }),
    }
  }

  if (outcome === 'stopped') {
    assertAllowedKeys(raw, STOPPED_RESULT_ALLOWED_KEYS, 'AgentRun reconcile stopped result', 500)
    if (!isStopReason(raw.reason)) {
      throw new AgentRunContractValidationError(
        'AgentRun reconcile stopped result reason must be identity_lost or superseded',
        { errorCode: 500, reason: 'InvalidStopReason' },
      )
    }
    return {
      outcome: 'stopped',
      reason: raw.reason,
    }
  }

  throw new AgentRunContractValidationError('AgentRun reconcile result outcome must be wait, completed, or stopped', {
    errorCode: 500,
    reason: 'InvalidReconcileOutcome',
  })
}

export const parseAgentRunExecutionResult = (raw: unknown): AgentRunExecutionResult => {
  if (!isPlainObject(raw)) {
    throw new AgentRunContractValidationError('AgentRunExecution result must be a plain object', {
      errorCode: 500,
      reason: 'InvalidExecutionResult',
    })
  }
  const run = parseAgentRunExecutionInput(raw.run)
  if (typeof raw.steps !== 'number' || !Number.isInteger(raw.steps) || raw.steps < 1) {
    throw new AgentRunContractValidationError('AgentRunExecution result steps must be a positive integer', {
      errorCode: 500,
      reason: 'InvalidExecutionSteps',
    })
  }

  if (raw.outcome === 'completed') {
    assertAllowedKeys(raw, EXECUTION_COMPLETED_ALLOWED_KEYS, 'AgentRunExecution completed result', 500)
    if (!isTerminalPhase(raw.phase)) {
      throw new AgentRunContractValidationError('AgentRunExecution completed phase is invalid', {
        errorCode: 500,
        reason: 'InvalidTerminalPhase',
      })
    }
    const reason = parseOptionalReason(raw.reason, 'AgentRunExecution completed reason')
    return {
      outcome: 'completed',
      run,
      phase: raw.phase,
      steps: raw.steps,
      ...(reason === undefined ? {} : { reason }),
    }
  }

  if (raw.outcome === 'stopped') {
    assertAllowedKeys(raw, EXECUTION_STOPPED_ALLOWED_KEYS, 'AgentRunExecution stopped result', 500)
    if (!isStopReason(raw.reason)) {
      throw new AgentRunContractValidationError('AgentRunExecution stopped reason is invalid', {
        errorCode: 500,
        reason: 'InvalidStopReason',
      })
    }
    return {
      outcome: 'stopped',
      run,
      reason: raw.reason,
      steps: raw.steps,
    }
  }

  throw new AgentRunContractValidationError('AgentRunExecution result outcome must be completed or stopped', {
    errorCode: 500,
    reason: 'InvalidExecutionOutcome',
  })
}

export const agentRunLaunchIdempotencyKey = (uid: string): string => `agent-run:${validateAgentRunUid(uid)}`

export const agentRunReconcileStepKey = (uid: string, step: number): string => {
  if (!Number.isInteger(step) || step < 0) {
    throw new AgentRunContractValidationError('AgentRun reconcile step must be a non-negative integer', {
      errorCode: 500,
      reason: 'InvalidStep',
    })
  }
  return `agent-run:${validateAgentRunUid(uid)}:step:${step}`
}

export const agentRunWakePromiseName = (epoch: number): string => {
  if (!Number.isInteger(epoch) || epoch < 0) {
    throw new AgentRunContractValidationError('AgentRun wake epoch must be a non-negative integer', {
      errorCode: 500,
      reason: 'InvalidWakeEpoch',
    })
  }
  return `wake:${epoch}`
}

export const clampAgentRunWaitDelayMs = (
  delayMs: number,
  bounds: { readonly minWaitDelayMs: number; readonly maxWaitDelayMs: number },
): number => {
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    return bounds.minWaitDelayMs
  }
  return Math.min(bounds.maxWaitDelayMs, Math.max(bounds.minWaitDelayMs, Math.trunc(delayMs)))
}

const requirePositiveInt = (value: number, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AgentRunContractValidationError(`${label} must be an integer between ${min} and ${max}`, {
      errorCode: 400,
      reason: 'InvalidConfiguration',
    })
  }
  return value
}

export const resolveAgentRunExecutionConfig = (options?: AgentRunExecutionOptions): ResolvedAgentRunExecutionConfig => {
  const minWaitDelayMs = requirePositiveInt(
    options?.minWaitDelayMs ?? DEFAULT_MIN_WAIT_DELAY_MS,
    'minWaitDelayMs',
    MIN_CONFIGURABLE_DELAY_MS,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const maxWaitDelayMs = requirePositiveInt(
    options?.maxWaitDelayMs ?? DEFAULT_MAX_WAIT_DELAY_MS,
    'maxWaitDelayMs',
    minWaitDelayMs,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const ambiguousStartDelayMs = clampAgentRunWaitDelayMs(
    requirePositiveInt(
      options?.ambiguousStartDelayMs ?? DEFAULT_AMBIGUOUS_START_DELAY_MS,
      'ambiguousStartDelayMs',
      MIN_CONFIGURABLE_DELAY_MS,
      MAX_CONFIGURABLE_DELAY_MS,
    ),
    { minWaitDelayMs, maxWaitDelayMs },
  )
  const signalDebounceMs = requirePositiveInt(
    options?.signalDebounceMs ?? DEFAULT_SIGNAL_DEBOUNCE_MS,
    'signalDebounceMs',
    0,
    maxWaitDelayMs,
  )
  const maxSignalDebounceMs = requirePositiveInt(
    options?.maxSignalDebounceMs ?? Math.max(DEFAULT_MAX_SIGNAL_DEBOUNCE_MS, signalDebounceMs),
    'maxSignalDebounceMs',
    signalDebounceMs,
    maxWaitDelayMs,
  )
  const maxReconcileSteps = requirePositiveInt(
    options?.maxReconcileSteps ?? DEFAULT_MAX_RECONCILE_STEPS,
    'maxReconcileSteps',
    1,
    100_000,
  )
  const initialRetryIntervalMs = requirePositiveInt(
    options?.reconcileRetryPolicy?.initialRetryIntervalMs ?? DEFAULT_RECONCILE_INITIAL_RETRY_INTERVAL_MS,
    'reconcileRetryPolicy.initialRetryIntervalMs',
    MIN_CONFIGURABLE_DELAY_MS,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const maxRetryIntervalMs = requirePositiveInt(
    options?.reconcileRetryPolicy?.maxRetryIntervalMs ??
      Math.max(DEFAULT_RECONCILE_MAX_RETRY_INTERVAL_MS, initialRetryIntervalMs),
    'reconcileRetryPolicy.maxRetryIntervalMs',
    initialRetryIntervalMs,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const retryIntervalFactor = options?.reconcileRetryPolicy?.retryIntervalFactor ?? DEFAULT_RECONCILE_RETRY_FACTOR
  if (!Number.isFinite(retryIntervalFactor) || retryIntervalFactor < 1 || retryIntervalFactor > 10) {
    throw new AgentRunContractValidationError('reconcileRetryPolicy.retryIntervalFactor must be between 1 and 10', {
      errorCode: 400,
      reason: 'InvalidConfiguration',
    })
  }
  const maxRetryAttempts =
    options?.reconcileRetryPolicy?.maxRetryAttempts === undefined
      ? undefined
      : requirePositiveInt(
          options.reconcileRetryPolicy.maxRetryAttempts,
          'reconcileRetryPolicy.maxRetryAttempts',
          1,
          10_000,
        )
  const maxRetryDurationMs =
    options?.reconcileRetryPolicy?.maxRetryDurationMs === undefined
      ? undefined
      : requirePositiveInt(
          options.reconcileRetryPolicy.maxRetryDurationMs,
          'reconcileRetryPolicy.maxRetryDurationMs',
          initialRetryIntervalMs,
          MAX_CONFIGURABLE_DELAY_MS,
        )
  const inactivityTimeoutMs = requirePositiveInt(
    options?.inactivityTimeoutMs ?? DEFAULT_WORKFLOW_INACTIVITY_TIMEOUT_MS,
    'inactivityTimeoutMs',
    1_000,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const abortTimeoutMs = requirePositiveInt(
    options?.abortTimeoutMs ?? DEFAULT_WORKFLOW_ABORT_TIMEOUT_MS,
    'abortTimeoutMs',
    1_000,
    MAX_CONFIGURABLE_DELAY_MS,
  )
  const workflowRetentionMs = requirePositiveInt(
    options?.workflowRetentionMs ?? DEFAULT_WORKFLOW_RETENTION_MS,
    'workflowRetentionMs',
    60_000,
    30 * 24 * 60 * 60_000,
  )

  return {
    minWaitDelayMs,
    maxWaitDelayMs,
    ambiguousStartDelayMs,
    signalDebounceMs,
    maxSignalDebounceMs,
    maxReconcileSteps,
    reconcileRetryPolicy: {
      initialRetryIntervalMs,
      maxRetryIntervalMs,
      retryIntervalFactor,
      ...(maxRetryAttempts === undefined ? {} : { maxRetryAttempts }),
      ...(maxRetryDurationMs === undefined ? {} : { maxRetryDurationMs }),
    },
    inactivityTimeoutMs,
    abortTimeoutMs,
    workflowRetentionMs,
    ...(options?.ingressPrivate === undefined ? {} : { ingressPrivate: options.ingressPrivate }),
    hooks: options?.hooks ? [...options.hooks] : [],
  }
}

export const AGENT_RUN_EXECUTION_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    namespace: { type: 'string', minLength: 1, maxLength: 63, pattern: KUBE_DNS_LABEL_PATTERN.source },
    name: { type: 'string', minLength: 1, maxLength: 253, pattern: KUBE_DNS_SUBDOMAIN_PATTERN.source },
    uid: { type: 'string', minLength: 1, maxLength: 128, pattern: AGENT_RUN_UID_PATTERN.source },
  },
  required: ['namespace', 'name', 'uid'],
  additionalProperties: false,
} as const

export const AGENT_RUN_WAKE_SIGNAL_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    uid: { type: 'string', minLength: 1, maxLength: 128, pattern: AGENT_RUN_UID_PATTERN.source },
  },
  additionalProperties: false,
} as const

export const AGENT_RUN_RECONCILE_RESULT_JSON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        outcome: { const: 'wait' },
        delayMs: { type: 'integer', minimum: 0 },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SAFE_REASON_LENGTH,
          pattern: MACHINE_REASON_PATTERN.source,
        },
        ambiguousStart: { type: 'boolean' },
      },
      required: ['outcome', 'delayMs'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        outcome: { const: 'completed' },
        phase: { enum: [...AGENT_RUN_TERMINAL_PHASES] },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SAFE_REASON_LENGTH,
          pattern: MACHINE_REASON_PATTERN.source,
        },
      },
      required: ['outcome', 'phase'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        outcome: { const: 'stopped' },
        reason: { enum: [...AGENT_RUN_STOP_REASONS] },
      },
      required: ['outcome', 'reason'],
      additionalProperties: false,
    },
  ],
} as const

export const AGENT_RUN_EXECUTION_RESULT_JSON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        outcome: { const: 'completed' },
        run: AGENT_RUN_EXECUTION_INPUT_JSON_SCHEMA,
        phase: { enum: [...AGENT_RUN_TERMINAL_PHASES] },
        steps: { type: 'integer', minimum: 1 },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SAFE_REASON_LENGTH,
          pattern: MACHINE_REASON_PATTERN.source,
        },
      },
      required: ['outcome', 'run', 'phase', 'steps'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        outcome: { const: 'stopped' },
        run: AGENT_RUN_EXECUTION_INPUT_JSON_SCHEMA,
        reason: { enum: [...AGENT_RUN_STOP_REASONS] },
        steps: { type: 'integer', minimum: 1 },
      },
      required: ['outcome', 'run', 'reason', 'steps'],
      additionalProperties: false,
    },
  ],
} as const

export const AGENT_RUN_WAKE_SIGNAL_RESULT_JSON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        woken: { const: true },
        epoch: { type: 'integer', minimum: 0 },
      },
      required: ['woken', 'epoch'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        woken: { const: false },
        reason: { enum: ['not_started', 'finished', 'already_woken'] },
        epoch: { type: 'integer', minimum: 0 },
      },
      required: ['woken', 'reason'],
      additionalProperties: false,
    },
  ],
} as const
