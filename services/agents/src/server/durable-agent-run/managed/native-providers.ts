import { type KubernetesClient, RESOURCE_MAP } from '../../kube-types'
import { asRecord, asString, readNested } from '../../primitives'
import type { EffectClass } from './contracts'
import {
  ProviderAmbiguousOutcomeError,
  ProviderOperationInProgressError,
  type HydratedTranscriptEntry,
  type ManagedProviderAdapter,
  type ManagedProviderRegistry,
  type ProviderInterruptInput,
  type ProviderInterruptReceipt,
  type ProviderModelStepInput,
  type ProviderModelStepOutput,
  type ProviderReconcileInput,
  type ProviderReconcileResult,
  type ProviderRequestedToolCall,
  type ProviderToolStepInput,
  type ProviderToolStepOutput,
} from './provider-adapter'

export type NativeManagedToolDefinition = {
  name: string
  description: string
  parameters: Record<string, unknown>
  effectClass: EffectClass
  requiresApproval: boolean
  execute: (input: ProviderToolStepInput, signal?: AbortSignal) => Promise<unknown>
  reconcile?: (input: ProviderReconcileInput, signal?: AbortSignal) => Promise<ProviderReconcileResult>
}

export type OpenAiCompatibleManagedConfig = {
  provider: string
  baseUrl: string
  model: string
  apiKey?: string
  extraHeaders?: Record<string, string>
  tools?: readonly NativeManagedToolDefinition[]
  fetch?: typeof fetch
  timeoutMs?: number
}

const DEFAULT_NATIVE_TIMEOUT_MS = 120_000

const toOpenAiMessages = (
  runInput: ProviderModelStepInput['runInput'],
  transcript: readonly HydratedTranscriptEntry[],
): Array<Record<string, unknown>> => {
  const messages: Array<Record<string, unknown>> = []
  if (runInput.systemPrompt?.trim()) {
    messages.push({ role: 'system', content: runInput.systemPrompt })
  }
  messages.push({ role: 'user', content: runInput.task })
  let pendingCallIds: string[] = []
  let callIndex = 0
  for (const entry of transcript) {
    if (entry.kind === 'model_response') {
      if (entry.body.decision === 'tool_calls' && entry.body.toolCalls.length > 0) {
        pendingCallIds = entry.body.toolCalls.map(() => `call_${++callIndex}`)
        messages.push({
          role: 'assistant',
          content: entry.body.text ?? null,
          tool_calls: entry.body.toolCalls.map((call, idx) => ({
            id: pendingCallIds[idx]!,
            type: 'function',
            function: {
              name: call.toolName,
              arguments: JSON.stringify(call.arguments ?? {}),
            },
          })),
        })
      } else {
        messages.push({ role: 'assistant', content: entry.body.text ?? '' })
      }
    } else {
      const toolCallId = pendingCallIds.shift() ?? `call_${++callIndex}`
      messages.push({
        role: 'tool',
        tool_call_id: toolCallId,
        name: entry.body.toolName,
        content: JSON.stringify(
          entry.body.outcome === 'denied'
            ? { denied: true, reasonCode: entry.body.reasonCode ?? 'policy_denied' }
            : (entry.body.output ?? null),
        ),
      })
    }
  }
  return messages
}

/**
 * Native OpenAI-compatible / AnyPi / Flamingo step-level ManagedProviderAdapter.
 * Runs exclusively on the privileged worker/controller boundary so API keys, prompts,
 * model responses, and tool arguments never cross into Restate.
 */
export const createOpenAiCompatibleManagedAdapter = (config: OpenAiCompatibleManagedConfig): ManagedProviderAdapter => {
  const fetchImpl = config.fetch ?? fetch
  const timeoutMs = config.timeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  const toolsByName = new Map<string, NativeManagedToolDefinition>((config.tools ?? []).map((t) => [t.name, t]))
  const activeControllers = new Map<string, AbortController>()

  const trackInFlight = async <T>(
    operationId: string,
    externalSignal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (activeControllers.has(operationId)) {
      throw new ProviderOperationInProgressError(operationId)
    }
    const controller = new AbortController()
    activeControllers.set(operationId, controller)
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal, timeout])
      : AbortSignal.any([controller.signal, timeout])
    try {
      return await fn(combined)
    } finally {
      activeControllers.delete(operationId)
    }
  }

  return {
    provider: config.provider,

    executeModelStep: async (input, signal): Promise<ProviderModelStepOutput> =>
      trackInFlight(input.operationId, signal, async (runSignal) => {
        const body: Record<string, unknown> = {
          model: config.model,
          messages: toOpenAiMessages(input.runInput, input.transcript),
          ...(toolsByName.size > 0
            ? {
                tools: [...toolsByName.values()].map((tool) => ({
                  type: 'function',
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  },
                })),
                tool_choice: 'auto',
              }
            : {}),
        }
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'idempotency-key': input.operationId,
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          ...config.extraHeaders,
        }
        const completionsUrl = baseUrl.endsWith('/v1')
          ? `${baseUrl}/chat/completions`
          : `${baseUrl}/v1/chat/completions`
        const response = await fetchImpl(completionsUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: runSignal,
        })
        if (!response.ok) {
          throw new Error(`Provider ${config.provider} model step failed with HTTP ${response.status}`)
        }
        const parsed = asRecord(await response.json())
        const choices = Array.isArray(parsed?.choices) ? parsed.choices : []
        const first = asRecord(choices[0])
        const message = asRecord(first?.message)
        if (!message) {
          throw new Error(`Provider ${config.provider} returned malformed chat completion choice`)
        }
        const usageRecord = asRecord(parsed?.usage)
        const promptTokens = Number(usageRecord?.prompt_tokens ?? 0)
        const completionTokens = Number(usageRecord?.completion_tokens ?? 0)
        const totalTokens = Number(usageRecord?.total_tokens ?? promptTokens + completionTokens)
        const usage =
          Number.isFinite(promptTokens) && Number.isFinite(completionTokens) && Number.isFinite(totalTokens)
            ? {
                inputTokens: Math.max(0, Math.trunc(promptTokens)),
                outputTokens: Math.max(0, Math.trunc(completionTokens)),
                totalTokens: Math.max(0, Math.trunc(totalTokens)),
              }
            : undefined

        const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
        if (rawToolCalls.length > 0) {
          const toolCalls: ProviderRequestedToolCall[] = rawToolCalls.map((rawCall) => {
            const call = asRecord(rawCall)
            const fn = asRecord(call?.function)
            const toolName = asString(fn?.name)
            if (!toolName) throw new Error(`Provider ${config.provider} emitted tool call without name`)
            const registered = toolsByName.get(toolName)
            let parsedArgs: unknown = {}
            const rawArgs = asString(fn?.arguments)
            if (rawArgs) {
              try {
                parsedArgs = JSON.parse(rawArgs) as unknown
              } catch {
                parsedArgs = { raw: rawArgs }
              }
            }
            return {
              toolName,
              arguments: parsedArgs,
              effectClass: registered?.effectClass ?? 'non_idempotent_write',
              requiresApproval: registered?.requiresApproval ?? true,
            }
          })
          return {
            decision: 'tool_calls',
            ...(asString(message.content) ? { text: asString(message.content)! } : {}),
            toolCalls,
            ...(usage ? { usage } : {}),
          }
        }
        return {
          decision: 'final',
          text: asString(message.content) ?? '',
          ...(usage ? { usage } : {}),
        }
      }),

    executeToolStep: async (input, signal): Promise<ProviderToolStepOutput> => {
      const tool = toolsByName.get(input.toolName)
      if (!tool) {
        throw new Error(`Tool "${input.toolName}" is not registered for managed provider "${config.provider}"`)
      }
      return trackInFlight(input.operationId, signal, async (runSignal) => {
        try {
          const output = await tool.execute(input, runSignal)
          return { output }
        } catch (error) {
          if (error instanceof ProviderAmbiguousOutcomeError || error instanceof ProviderOperationInProgressError) {
            throw error
          }
          if (input.effectClass !== 'read_only') {
            throw new ProviderAmbiguousOutcomeError(
              `Tool "${input.toolName}" failed with ambiguous write outcome: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
          }
          throw error
        }
      })
    },

    reconcileOperation: async (input, signal): Promise<ProviderReconcileResult> => {
      if (activeControllers.has(input.operationId)) {
        return { outcome: 'in_progress' }
      }
      if (input.kind === 'tool' && input.toolName) {
        const tool = toolsByName.get(input.toolName)
        if (tool?.reconcile) {
          return tool.reconcile(input, signal)
        }
      }
      return { outcome: 'unknown' }
    },

    interruptRun: async (input): Promise<ProviderInterruptReceipt> => {
      if (input.inFlightOperationId) {
        const controller = activeControllers.get(input.inFlightOperationId)
        if (controller) {
          controller.abort(new Error(`Interrupted by ${input.command.mode}:${input.command.reasonCode}`))
          return { stopped: true, inFlightOutcome: 'stopped' }
        }
        return { stopped: true, inFlightOutcome: 'none' }
      }
      for (const controller of activeControllers.values()) {
        controller.abort(new Error(`Interrupted by ${input.command.mode}:${input.command.reasonCode}`))
      }
      return { stopped: true, inFlightOutcome: 'none' }
    },
  }
}

export type HttpNativeProviderBridgeConfig = {
  provider: string
  endpoint: string
  bearerToken?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

/**
 * Authenticated HTTP bridge for native provider runners (Codex app-server, AGY CLI with native OAuth PVC,
 * AnyPi runner pods, or custom provider executors) executing step-level managed turns on the privileged
 * provider boundary while preserving native credentials and session state.
 */
export const createHttpNativeProviderBridge = (config: HttpNativeProviderBridgeConfig): ManagedProviderAdapter => {
  const fetchImpl = config.fetch ?? fetch
  const timeoutMs = config.timeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS
  const baseUrl = config.endpoint.replace(/\/+$/, '')

  const post = async <TRes>(
    path: string,
    payload: unknown,
    fenceHeaders: {
      operationId?: string
      workspaceUid: string
      attemptGeneration: number
      inputDigest?: string
    },
    signal?: AbortSignal,
  ): Promise<TRes> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-agent-run-workspace-uid': fenceHeaders.workspaceUid,
        'x-agent-run-attempt-generation': String(fenceHeaders.attemptGeneration),
        ...(fenceHeaders.operationId ? { 'x-agent-run-operation-id': fenceHeaders.operationId } : {}),
        ...(fenceHeaders.inputDigest ? { 'x-agent-run-input-digest': fenceHeaders.inputDigest } : {}),
        ...(config.bearerToken ? { authorization: `Bearer ${config.bearerToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: combined,
    })
    if (response.status === 409 && fenceHeaders.operationId) {
      throw new ProviderOperationInProgressError(fenceHeaders.operationId)
    }
    if (!response.ok) {
      throw new Error(`Native provider bridge ${config.provider} ${path} returned HTTP ${response.status}`)
    }
    return (await response.json()) as TRes
  }

  return {
    provider: config.provider,

    executeModelStep: (input, signal) =>
      post<ProviderModelStepOutput>(
        '/v1/managed/model-step',
        input,
        {
          operationId: input.operationId,
          workspaceUid: input.fence.workspaceUid,
          attemptGeneration: input.fence.attemptGeneration,
          inputDigest: input.inputDigest,
        },
        signal,
      ),

    executeToolStep: async (input, signal) => {
      try {
        return await post<ProviderToolStepOutput>(
          '/v1/managed/tool-step',
          input,
          {
            operationId: input.operationId,
            workspaceUid: input.fence.workspaceUid,
            attemptGeneration: input.fence.attemptGeneration,
            inputDigest: input.inputDigest,
          },
          signal,
        )
      } catch (error) {
        if (error instanceof ProviderOperationInProgressError || error instanceof ProviderAmbiguousOutcomeError) {
          throw error
        }
        if (input.effectClass !== 'read_only') {
          throw new ProviderAmbiguousOutcomeError(
            `Native provider bridge tool "${input.toolName}" outcome unknown: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
        throw error
      }
    },

    reconcileOperation: (input, signal) =>
      post<ProviderReconcileResult>(
        '/v1/managed/reconcile',
        input,
        {
          operationId: input.operationId,
          workspaceUid: input.fence.workspaceUid,
          attemptGeneration: input.fence.attemptGeneration,
          inputDigest: input.inputDigest,
        },
        signal,
      ),

    interruptRun: (input: ProviderInterruptInput, signal) =>
      post<ProviderInterruptReceipt>(
        '/v1/managed/interrupt',
        input,
        {
          operationId: input.inFlightOperationId,
          workspaceUid: input.fence.workspaceUid,
          attemptGeneration: input.fence.attemptGeneration,
        },
        signal,
      ),
  }
}

const readSecretValueFromKube = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  secretName: string,
  key: string,
): Promise<string | undefined> => {
  const secret = await kube.get('secret', secretName, namespace)
  const data = asRecord(secret?.data)
  const encoded = asString(data?.[key])
  if (!encoded) return undefined
  return Buffer.from(encoded, 'base64').toString('utf8').trim() || undefined
}

const resolveProviderSecretMap = async (
  kube: Pick<KubernetesClient, 'get'>,
  namespace: string,
  providerSpec: Record<string, unknown>,
): Promise<Map<string, string>> => {
  const values = new Map<string, string>()
  const secretEnv = readNested(providerSpec, ['secretEnv'])
  if (!Array.isArray(secretEnv)) return values
  for (const raw of secretEnv) {
    const entry = asRecord(raw)
    const name = asString(entry?.name)?.trim()
    const secretName = asString(entry?.secretName)?.trim()
    const key = asString(entry?.key)?.trim()
    if (!name || !secretName || !key) continue
    const decoded = await readSecretValueFromKube(kube, namespace, secretName, key)
    if (decoded) values.set(name, decoded)
  }
  return values
}

/**
 * Dynamic Kubernetes-backed ManagedProviderRegistry that resolves native provider adapters
 * from AgentProvider specs + namespace Secrets on the privileged controller boundary.
 * Explicit registered adapters take precedence; otherwise resolves configured native bridge
 * endpoints (`AGENTS_MANAGED_PROVIDER_ENDPOINT`) or OpenAI-compatible/AnyPi endpoints from
 * the AgentProvider spec without exposing any credentials to Restate.
 */
export const createKubernetesManagedProviderRegistry = ({
  kube,
  namespaces,
  staticAdapters = [],
  tools = [],
  fetch: fetchImpl = fetch,
}: {
  kube: Pick<KubernetesClient, 'get'>
  namespaces: readonly string[]
  staticAdapters?: readonly ManagedProviderAdapter[]
  tools?: readonly NativeManagedToolDefinition[]
  fetch?: typeof fetch
}): ManagedProviderRegistry => {
  const explicit = new Map<string, ManagedProviderAdapter>(staticAdapters.map((adapter) => [adapter.provider, adapter]))

  const resolveForNamespace = async (providerName: string, namespace: string): Promise<ManagedProviderAdapter> => {
    const providerResource = await kube.get(RESOURCE_MAP.AgentProvider, providerName, namespace)
    if (!providerResource) {
      throw new Error(`Managed AgentProvider "${providerName}" not found in namespace "${namespace}"`)
    }
    const spec = asRecord(providerResource.spec) ?? {}
    const envTemplate = asRecord(spec.envTemplate) ?? {}
    const secrets = await resolveProviderSecretMap(kube, namespace, spec)

    const managedEndpoint =
      asString(readNested(spec, ['adapter', 'managed', 'endpoint'])) ??
      asString(envTemplate.AGENTS_MANAGED_PROVIDER_ENDPOINT)
    if (managedEndpoint) {
      const bearerToken =
        secrets.get('AGENTS_MANAGED_PROVIDER_TOKEN') ?? secrets.get('OPENAI_API_KEY') ?? secrets.get('ANYPI_API_KEY')
      return createHttpNativeProviderBridge({
        provider: providerName,
        endpoint: managedEndpoint,
        bearerToken,
        fetch: fetchImpl,
      })
    }

    const openAiBaseUrl =
      asString(envTemplate.OPENAI_BASE_URL) ??
      asString(envTemplate.ANYPI_BASE_URL) ??
      asString(envTemplate.LLM_BASE_URL)
    const openAiModel =
      asString(envTemplate.OPENAI_MODEL) ??
      asString(envTemplate.ANYPI_MODEL) ??
      asString(readNested(spec, ['adapter', 'codex', 'model'])) ??
      asString(readNested(spec, ['adapter', 'agy', 'model']))
    if (openAiBaseUrl && openAiModel) {
      const apiKey =
        secrets.get('OPENAI_API_KEY') ??
        secrets.get('ANYPI_API_KEY') ??
        secrets.get('LLM_API_KEY') ??
        asString(envTemplate.OPENAI_API_KEY) ??
        asString(envTemplate.ANYPI_API_KEY) ??
        asString(envTemplate.LLM_API_KEY) ??
        undefined
      return createOpenAiCompatibleManagedAdapter({
        provider: providerName,
        baseUrl: openAiBaseUrl,
        model: openAiModel,
        apiKey,
        tools,
        fetch: fetchImpl,
      })
    }

    throw new Error(
      `AgentProvider "${providerName}" is not configured for managed step-level execution (requires adapter.managed.endpoint or OpenAI-compatible base URL/model)`,
    )
  }

  return {
    resolve: (providerName: string): ManagedProviderAdapter => {
      const direct = explicit.get(providerName)
      if (direct) return direct

      const delegate = async <T>(
        namespace: string,
        op: (adapter: ManagedProviderAdapter) => Promise<T>,
      ): Promise<T> => {
        if (!namespaces.includes(namespace)) {
          throw new Error(`Namespace "${namespace}" is outside managed provider registry scope`)
        }
        const resolved = await resolveForNamespace(providerName, namespace)
        return op(resolved)
      }

      return {
        provider: providerName,
        executeModelStep: (input, signal) => delegate(input.fence.namespace, (a) => a.executeModelStep(input, signal)),
        executeToolStep: (input, signal) => delegate(input.fence.namespace, (a) => a.executeToolStep(input, signal)),
        reconcileOperation: (input, signal) =>
          delegate(input.fence.namespace, (a) => a.reconcileOperation(input, signal)),
        interruptRun: (input, signal) => delegate(input.fence.namespace, (a) => a.interruptRun(input, signal)),
      }
    },
  }
}
