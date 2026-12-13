import type { EffectClass, ManagedInterruptCommand, ManagedTokenUsage, ManagedWriterFence } from './contracts'

/**
 * Private checkpoint bodies persisted ONLY in access-controlled artifact storage.
 * None of these structures may ever be serialized into Restate journals or K/V state.
 */
export type ManagedRunInputBody = {
  task: string
  systemPrompt?: string
  parameters?: Record<string, string>
  metadata?: Record<string, unknown>
}

export type ProviderRequestedToolCall = {
  toolName: string
  arguments: unknown
  effectClass: EffectClass
  requiresApproval: boolean
}

export type ManagedModelResponseBody = {
  decision: 'final' | 'tool_calls'
  text?: string
  output?: unknown
  reasoning?: unknown
  toolCalls: ProviderRequestedToolCall[]
  usage?: ManagedTokenUsage
}

export type ManagedToolRequestBody = {
  toolName: string
  arguments: unknown
  effectClass: EffectClass
}

export type ManagedToolResultBody = {
  toolName: string
  outcome: 'completed' | 'denied'
  output?: unknown
  reasonCode?: 'approval_denied' | 'approval_expired' | 'policy_denied'
}

export type HydratedTranscriptEntry =
  | { kind: 'model_response'; refId: string; body: ManagedModelResponseBody }
  | { kind: 'tool_result'; refId: string; body: ManagedToolResultBody }

export type ProviderModelStepInput = {
  fence: ManagedWriterFence
  step: number
  logicalStepId: string
  operationId: string
  inputDigest: string
  runInput: ManagedRunInputBody
  transcript: readonly HydratedTranscriptEntry[]
}

export type ProviderModelStepOutput = {
  decision: 'final' | 'tool_calls'
  text?: string
  output?: unknown
  reasoning?: unknown
  toolCalls?: ProviderRequestedToolCall[]
  usage?: ManagedTokenUsage
}

export type ProviderToolStepInput = {
  fence: ManagedWriterFence
  step: number
  logicalStepId: string
  operationId: string
  inputDigest: string
  toolName: string
  effectClass: EffectClass
  arguments: unknown
  approvalId?: string
  authorizationReceiptId?: string
}

export type ProviderToolStepOutput = {
  output: unknown
}

export type ProviderReconcileInput = {
  fence: ManagedWriterFence
  logicalStepId: string
  operationId: string
  inputDigest: string
  kind: 'model' | 'tool'
  toolName?: string
  effectClass?: EffectClass
}

export type ProviderReconcileResult =
  | { outcome: 'completed'; modelOutput?: ProviderModelStepOutput; toolOutput?: ProviderToolStepOutput }
  | { outcome: 'not_started' }
  | { outcome: 'in_progress' }
  | { outcome: 'unknown' }

export type ProviderInterruptInput = {
  fence: ManagedWriterFence
  command: ManagedInterruptCommand
  inFlightOperationId?: string
}

export type ProviderInterruptReceipt =
  | { stopped: true; inFlightOutcome: 'none' | 'not_started' | 'stopped' | 'completed' }
  | { stopped: false; inFlightOutcome: 'unknown' | 'still_running' }

/**
 * Error thrown by a provider adapter when a write's outcome is ambiguous (e.g. lost ACK
 * or process crash after dispatch). The managed executor reconciles or halts in
 * NeedsReconciliation and never blindly repeats the write.
 */
export class ProviderAmbiguousOutcomeError extends Error {
  constructor(message = 'Provider operation outcome is unknown after dispatch', options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProviderAmbiguousOutcomeError'
  }
}

/**
 * Error thrown when an in-flight operation is still executing on the provider/workspace
 * and should be observed again on retry with the same logical operationId.
 */
export class ProviderOperationInProgressError extends Error {
  constructor(
    readonly operationId: string,
    message = `Provider operation ${operationId} is still in progress`,
  ) {
    super(message)
    this.name = 'ProviderOperationInProgressError'
  }
}

/**
 * Provider-independent native execution adapter.
 * Implementations run on the privileged worker/runner boundary and preserve native
 * provider access (Codex app-server, Agy CLI, Pi/Flamingo, or direct native APIs)
 * without leaking credentials or model text into Restate.
 */
export interface ManagedProviderAdapter {
  readonly provider: string
  executeModelStep(input: ProviderModelStepInput, signal?: AbortSignal): Promise<ProviderModelStepOutput>
  executeToolStep(input: ProviderToolStepInput, signal?: AbortSignal): Promise<ProviderToolStepOutput>
  reconcileOperation(input: ProviderReconcileInput, signal?: AbortSignal): Promise<ProviderReconcileResult>
  interruptRun(input: ProviderInterruptInput, signal?: AbortSignal): Promise<ProviderInterruptReceipt>
}

export interface ManagedProviderRegistry {
  resolve(provider: string): ManagedProviderAdapter
}

export const createManagedProviderRegistry = (adapters: readonly ManagedProviderAdapter[]): ManagedProviderRegistry => {
  const byName = new Map<string, ManagedProviderAdapter>()
  for (const adapter of adapters) {
    if (byName.has(adapter.provider)) {
      throw new Error(`Duplicate managed provider adapter registered: ${adapter.provider}`)
    }
    byName.set(adapter.provider, adapter)
  }
  return {
    resolve: (provider) => {
      const adapter = byName.get(provider)
      if (!adapter) {
        throw new Error(`Unsupported managed provider "${provider}"`)
      }
      return adapter
    },
  }
}
