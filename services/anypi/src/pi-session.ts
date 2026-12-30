import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

import { createCommandRecorder, normalizeCommand } from '@proompteng/agent-contracts/src/command-history'
import type { AnypiConfig } from './config'
import { writeModelsFile } from './config'
import { connectAutoOntology } from './auto-ontology'
import { connectMcpGateway } from './mcp-gateway'
import { buildSystemPrompt } from './prompt'
import { ANYPI_OPERATION_MARKER_TYPE, type ToolCallIdentity } from './session-recovery'
import { mapPiToolKind, type AnypiSteeringController, type AnypiTelemetry } from './steering'

export type PiRunResult = {
  text: string
  tools: string[]
  sessionId?: string
  sessionFile?: string
  interrupted?: boolean
  toolCalls?: readonly ToolCallIdentity[]
}

export type PiRunOptions = {
  sessionLabel?: string
  resumeSessionFile?: string
  operationMarker?: {
    readonly operationId: string
    readonly inputDigest: string
    readonly turnId: string
    readonly correlationId: string
  }
  systemPrompt?: string
  steering?: AnypiSteeringController
  telemetry?: AnypiTelemetry
  turnId?: string
  onTurnStart?: () => void
  onSessionReady?: (info: { readonly sessionId: string; readonly sessionFile?: string }) => void | Promise<void>
  onToolEvent?: (tool: ToolCallIdentity) => void
  abortSignal?: AbortSignal
}

export const isBenignAssistantContinuationError = (error: unknown) =>
  error instanceof Error && error.message.includes('Cannot continue from message role: assistant')

export const resolveAttemptSessionDir = (sessionDir: string, sessionLabel = 'attempt') => {
  const safeLabel = sessionLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return join(sessionDir, `${safeLabel || 'attempt'}-${randomUUID().slice(0, 8)}`)
}

const MAX_TOOL_LOG_VALUE_LENGTH = 240

const SENSITIVE_KEY_PATTERN =
  /(auth|credential|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)/i

const redactSensitiveText = (value: string) =>
  value
    .replace(
      /\b([A-Z0-9_]*(?:AUTH|CREDENTIAL|PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s]+)/gi,
      '$1=<redacted>',
    )
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, '<redacted-github-token>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '<redacted-github-token>')
    .replace(/\bhf_[A-Za-z0-9_]{20,}\b/g, '<redacted-huggingface-token>')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '<redacted-api-key>')

const truncateToolLogValue = (value: string) =>
  value.length > MAX_TOOL_LOG_VALUE_LENGTH ? `${value.slice(0, MAX_TOOL_LOG_VALUE_LENGTH - 3)}...` : value

const stringifyToolValue = (value: unknown, key?: string): string | undefined => {
  if (value === undefined || value === null) return undefined
  if (key && SENSITIVE_KEY_PATTERN.test(key)) return '<redacted>'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'string') return JSON.stringify(truncateToolLogValue(redactSensitiveText(value)))
  if (Array.isArray(value)) return `array(${value.length})`
  return `object(${Object.keys(value as Record<string, unknown>).length})`
}

const toolArg = (args: unknown, name: string): unknown =>
  args && typeof args === 'object' ? (args as Record<string, unknown>)[name] : undefined

const joinToolParts = (parts: (string | undefined)[]) => parts.filter(Boolean).join(' ')

const formatKeyValue = (args: unknown, key: string) => {
  const value = stringifyToolValue(toolArg(args, key), key)
  return value ? `${key}=${value}` : undefined
}

export const formatToolExecutionSummary = (toolName: string, args: unknown) => {
  if (
    toolName.startsWith('auto_ontology_') ||
    toolName.startsWith('agents_memory_') ||
    toolName.startsWith('deployment_')
  )
    return ''
  if (!args || typeof args !== 'object') return ''

  if (toolName === 'bash') {
    return joinToolParts([formatKeyValue(args, 'command'), formatKeyValue(args, 'timeout')])
  }
  if (toolName === 'read') {
    return joinToolParts([formatKeyValue(args, 'path'), formatKeyValue(args, 'offset'), formatKeyValue(args, 'limit')])
  }
  if (toolName === 'write') {
    const content = toolArg(args, 'content')
    const contentSummary = typeof content === 'string' ? `contentChars=${content.length}` : undefined
    return joinToolParts([formatKeyValue(args, 'path'), contentSummary])
  }
  if (toolName === 'edit') {
    const edits = toolArg(args, 'edits')
    const editSummary = Array.isArray(edits) ? `edits=${edits.length}` : undefined
    return joinToolParts([formatKeyValue(args, 'path'), editSummary])
  }
  if (toolName === 'grep') {
    return joinToolParts([
      formatKeyValue(args, 'pattern'),
      formatKeyValue(args, 'path'),
      formatKeyValue(args, 'glob'),
      formatKeyValue(args, 'limit'),
    ])
  }
  if (toolName === 'find') {
    return joinToolParts([formatKeyValue(args, 'pattern'), formatKeyValue(args, 'path'), formatKeyValue(args, 'limit')])
  }
  if (toolName === 'ls') {
    return joinToolParts([formatKeyValue(args, 'path'), formatKeyValue(args, 'limit')])
  }

  return Object.keys(args as Record<string, unknown>)
    .slice(0, 6)
    .map((key) => formatKeyValue(args, key))
    .filter(Boolean)
    .join(' ')
}

const collectAgentsFiles = async (worktree: string) => {
  const rootAgents = join(worktree, 'AGENTS.md')
  if (!existsSync(rootAgents)) return []
  return [{ path: rootAgents, content: await readFile(rootAgents, 'utf8') }]
}

export const resolveEffectiveSystemPrompt = (config: Pick<AnypiConfig, 'promptVariant'>, inlineSystemPrompt?: string) =>
  inlineSystemPrompt?.trim() || buildSystemPrompt(config.promptVariant)

const createResourceLoader = async (worktree: string, systemPrompt: string): Promise<ResourceLoader> => {
  const agentsFiles = await collectAgentsFiles(worktree)
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  }
}

const runPromptWithTimeout = async (
  session: Awaited<ReturnType<typeof createAgentSession>>['session'],
  prompt: string,
  timeoutSeconds: number,
) => {
  let timedOut = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const promptPromise = session.prompt(prompt).catch((error: unknown) => {
    if (timedOut) return
    throw error
  })
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      timedOut = true
      session.dispose()
      reject(new Error(`Pi prompt exceeded ${timeoutSeconds}s timeout`))
    }, timeoutSeconds * 1000)
  })

  try {
    await Promise.race([promptPromise, timeoutPromise])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export const loadSwarmTools = async (path: string): Promise<ToolDefinition[]> => {
  const bridge = (await import(pathToFileURL(path).href)) as {
    tools: { name: string; description: string; inputSchema: ToolDefinition['parameters'] }[]
    callSwarm: (name: string, params: unknown, signal?: AbortSignal) => ReturnType<ToolDefinition['execute']>
  }
  return bridge.tools.map(({ name, description, inputSchema }) => ({
    name,
    label: name,
    description,
    parameters: inputSchema,
    execute: (_id, params, signal) => bridge.callSwarm(name, params, signal),
  }))
}

export const runPiAgent = async (
  config: AnypiConfig,
  prompt: string,
  log: (message: string) => Promise<void>,
  options: PiRunOptions = {},
): Promise<PiRunResult> => {
  const autoOntology = config.autoOntologyTokenPath
    ? await connectAutoOntology(config.autoOntologyTokenPath)
    : undefined
  let memory: Awaited<ReturnType<typeof connectMcpGateway>> | undefined
  let deployment: Awaited<ReturnType<typeof connectMcpGateway>> | undefined
  try {
    if (config.memoryMcp) {
      try {
        memory = await connectMcpGateway({
          name: 'agents_memory',
          tokenPath: config.memoryMcp.tokenPath,
          url: new URL(config.memoryMcp.url),
        })
      } catch {
        await log('AgentRun memory MCP is unavailable.')
      }
    }
    if (config.deploymentMcp) {
      deployment = await connectMcpGateway({
        name: 'deployment',
        tokenPath: config.deploymentMcp.tokenPath,
        url: new URL(config.deploymentMcp.url),
      })
    }
    const customTools = config.swarmBridge ? await loadSwarmTools(config.swarmBridge) : []
    if (autoOntology) customTools.push(...autoOntology.tools)
    if (memory) customTools.push(...memory.tools)
    if (deployment) customTools.push(...deployment.tools)
    return await runPiSession(config, prompt, log, options, customTools)
  } finally {
    await Promise.all([autoOntology?.close(), memory?.close(), deployment?.close()])
  }
}

const runPiSession = async (
  config: AnypiConfig,
  prompt: string,
  log: (message: string) => Promise<void>,
  options: PiRunOptions,
  customTools: ToolDefinition[],
): Promise<PiRunResult> => {
  await mkdir(config.agentDir, { recursive: true })
  await mkdir(config.sessionDir, { recursive: true })
  await mkdir(dirname(config.authPath), { recursive: true })
  if (!existsSync(config.authPath)) await writeFile(config.authPath, '{}\n', 'utf8')
  await writeModelsFile(config)
  const attemptSessionDir = config.swarmBridge
    ? config.sessionDir
    : resolveAttemptSessionDir(config.sessionDir, options.sessionLabel)
  await mkdir(attemptSessionDir, { recursive: true })

  const modelRuntime = await ModelRuntime.create({
    authPath: config.authPath,
    modelsPath: config.modelsPath,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const model = modelRuntime.getModel(config.provider, config.model)
  if (!model) throw new Error(`Pi model not found: ${config.provider}/${config.model}`)

  const systemPrompt = resolveEffectiveSystemPrompt(config, options.systemPrompt)
  const resourceLoader = await createResourceLoader(config.worktree, systemPrompt)
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    defaultProjectTrust: 'never',
    quietStartup: true,
  })

  const sessionManager = options.resumeSessionFile
    ? SessionManager.open(options.resumeSessionFile, attemptSessionDir, config.worktree)
    : config.swarmBridge
      ? SessionManager.continueRecent(config.worktree, attemptSessionDir)
      : SessionManager.create(config.worktree, attemptSessionDir)

  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: config.worktree,
    agentDir: config.agentDir,
    modelRuntime,
    model,
    thinkingLevel: config.thinkingLevel,
    resourceLoader,
    tools: [...config.tools, ...customTools.map((tool) => tool.name)],
    sessionManager,
    customTools,
    settingsManager,
  })

  if (options.operationMarker) {
    sessionManager.appendCustomEntry(ANYPI_OPERATION_MARKER_TYPE, options.operationMarker)
  }

  if (modelFallbackMessage) await log(`pi model fallback: ${modelFallbackMessage}`)
  await log(`pi session dir: ${attemptSessionDir}`)
  session.setActiveToolsByName(session.getAllTools().map((tool) => tool.name))
  await log(`pi active tools: ${session.getActiveToolNames().join(', ')}`)

  let text = ''
  const recordUsage = () => {
    try {
      options.telemetry?.recordUsage(session.getSessionStats().tokens)
    } catch {
      // Usage reporting is best-effort and must not disrupt the turn.
    }
  }
  const recorder = createCommandRecorder(config.worktree)
  const commands = new Map<string, { command: string; start: number }>()
  const trackedToolCalls = new Map<string, ToolCallIdentity>()
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'message_update') {
      if (event.assistantMessageEvent.type === 'text_delta') {
        const delta = event.assistantMessageEvent.delta
        text += delta
        options.telemetry?.recordActivity()
        void log(delta)
      } else if (event.assistantMessageEvent.type === 'thinking_delta') {
        options.telemetry?.recordReasoning(event.assistantMessageEvent.delta)
      }
    }
    if (event.type === 'tool_execution_start') {
      if (recorder && event.toolName === 'bash') {
        const command = normalizeCommand(event.args?.command)
        if (command) commands.set(event.toolCallId, { command, start: Date.now() })
      }
      const toolRecord: ToolCallIdentity = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        kind: mapPiToolKind(event.toolName),
        status: 'in_progress',
      }
      trackedToolCalls.set(event.toolCallId, toolRecord)
      options.onToolEvent?.(toolRecord)
      const summary = formatToolExecutionSummary(event.toolName, event.args)
      options.telemetry?.toolStarted({ id: event.toolCallId, toolName: event.toolName, summary })
      void log(`tool start: ${event.toolName}${summary ? ` ${summary}` : ''}`)
    }
    if (event.type === 'tool_execution_end') {
      const started = commands.get(event.toolCallId)
      const reported = event.result?.details?.exitCode
      const exitCode = typeof reported === 'number' ? reported : event.isError ? 1 : 0
      if (started) {
        commands.delete(event.toolCallId)
        recorder?.record(
          { command: started.command, exitCode, toolStatus: typeof reported !== 'number' },
          event.toolCallId,
          new Date().toISOString(),
          Date.now() - started.start,
        )
      }
      const toolRecord: ToolCallIdentity = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        kind: mapPiToolKind(event.toolName),
        status: event.isError ? 'failed' : 'completed',
        ...(typeof reported === 'number' ? { exitCode } : {}),
      }
      trackedToolCalls.set(event.toolCallId, toolRecord)
      options.onToolEvent?.(toolRecord)
      options.telemetry?.toolCompleted({ id: event.toolCallId, toolName: event.toolName, isError: event.isError })
      void log(`tool end: ${event.toolName} ${event.isError ? 'error' : 'ok'}`)
    }
    if (event.type === 'turn_end' || event.type === 'message_end') {
      recordUsage()
    }
  })

  await options.onSessionReady?.({ sessionId: session.sessionId, sessionFile: session.sessionFile })
  options.telemetry?.turnStarted(session.sessionId, options.turnId ?? options.sessionLabel ?? 'turn')
  options.onTurnStart?.()
  const binding = options.steering?.bindSession(session)
  const onAbort = () => {
    void session.abort().catch(() => undefined)
  }
  options.abortSignal?.addEventListener('abort', onAbort, { once: true })
  if (options.abortSignal?.aborted) onAbort()

  try {
    try {
      // The bridge manages its own long-poll deadlines and cancellation. An idle
      // swarm member should not hit the execution-only prompt timeout.
      if (config.swarmBridge) await session.prompt(prompt)
      else await runPromptWithTimeout(session, prompt, config.piPromptTimeoutSeconds)
    } catch (error) {
      if (binding?.wasInterrupted() && !options.abortSignal?.aborted) {
        await log('pi turn interrupted by supervisor steering')
      } else if (!text.trim() || !isBenignAssistantContinuationError(error)) {
        throw error
      } else {
        await log(`pi stopped after assistant final response: ${(error as Error).message}`)
      }
    }
    options.abortSignal?.throwIfAborted()
    recordUsage()
    return {
      text,
      tools: session.getActiveToolNames(),
      sessionId: session.sessionId,
      sessionFile: session.sessionFile,
      interrupted: binding?.wasInterrupted() ?? false,
      toolCalls: [...trackedToolCalls.values()],
    }
  } finally {
    options.abortSignal?.removeEventListener('abort', onAbort)
    binding?.unbind()
    recordUsage()
    options.telemetry?.turnCompleted()
    unsubscribe()
    session.dispose()
    await recorder?.flush(options.abortSignal)
  }
}
