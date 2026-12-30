import { structuredChanges, unifiedChanges, type FileChange } from './workspace-change-model'
import { appPreviewResult, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import { parseAgentRunView } from '@/lib/tengri/agent-runs'
import { isCodexDiagnosticLogWarning } from '@/lib/tengri/codex-diagnostics'
import { codexToolText } from './codex-tool-text'
import {
  codexMessageAttachments,
  codexGeneratedImageState,
  type CodexImageGeneration,
  type TengriCodexImage,
} from '@/lib/tengri/codex-images'
import type { TengriCodexEvent, TengriCodexEventKind } from '@/lib/tengri/types'
import { codexAsyncQuestionRequest, codexEventAsyncQuestionRequest } from './codex-async-questions'
import type { QuestionRequest } from './codex-question-model'

const MAX_CODEX_EVENTS = 500
const MAX_EVENT_TEXT_BYTES = 512 << 10
const TRUNCATION_MARKER = '\n… output truncated …'
const DEFAULT_CODEX_APPROVAL_DECISIONS = ['approve-once', 'approve-session', 'deny'] as const
const CODEX_APPROVAL_DECISION_ORDER = [
  'approve-once',
  'approve-session',
  'approve-exec-policy-amendment',
  'approve-network-policy-amendment',
  'deny',
] as const
const CODEX_EVENT_KINDS = new Set<TengriCodexEventKind>([
  'approval',
  'assistant-text',
  'error',
  'file-diff',
  'plan',
  'reasoning-summary',
  'thread-state',
  'tool-call',
  'tool-output',
  'usage',
  'user-message',
  'warning',
  'unknown',
])
const CODEX_ITEM_LIFECYCLE_METHODS = new Set(['item/started', 'item/completed'])

export type CodexTranscriptItem = {
  id: string
  kind: Extract<
    TengriCodexEventKind,
    'assistant-text' | 'file-diff' | 'plan' | 'reasoning-summary' | 'tool-call' | 'tool-output' | 'user-message'
  >
  text: string
  eventSequence?: number
  activityTitle?: string
  questionRequest?: QuestionRequest
  imageGeneration?: CodexImageGeneration
  subagent?: SubagentActivity
  appPreview?: AppPreviewTarget
  fileChanges?: FileChange[]
  previewCommand?: true
}

export type CodexApprovalDecision = (typeof CODEX_APPROVAL_DECISION_ORDER)[number]

type CodexTextSegment = {
  sequence: number
  text: string
  replacement: boolean
  bytes: number
  previous?: CodexTextSegment
}
export type CodexBufferedEvent = TengriCodexEvent & { textSegments?: CodexTextSegment; asyncQuestionResolved?: true }

export function codexEventWithThread(event: CodexBufferedEvent, threadId: string): CodexBufferedEvent {
  if (event.threadId || codexEventIsRuntimeError(event) || isCodexDiagnosticLogWarning(event)) return event
  return { ...event, threadId }
}

export function retireCodexAsyncQuestions(
  current: CodexBufferedEvent[],
  threadId: string,
  answered: ReadonlySet<string>,
) {
  let changed = false
  const next = current.map((event) => {
    if (event.threadId !== threadId || event.asyncQuestionResolved) return event
    const request = codexEventAsyncQuestionRequest(event)
    if (!request || !request.fields.every((field) => answered.has(field.key))) return event
    changed = true
    return { ...event, asyncQuestionResolved: true as const }
  })
  return changed ? next : current
}

export type SubmittedPrompt = {
  images?: readonly TengriCodexImage[]
  id: string
  threadId: string
  text: string
  previousItemIds: ReadonlySet<string>
}

export function reconcileSubmittedPrompts(
  items: readonly { id: string; kind: TengriCodexEventKind; text: string }[],
  submitted: readonly SubmittedPrompt[],
) {
  const acknowledged = new Set<string>()
  const matchedItems = new Set<string>()
  const matches = new Map<string, (typeof items)[number]>()
  const pending: { prompt: SubmittedPrompt; beforeItemId: string | undefined }[] = []
  const normalize = (text: string) => text.replace(/\[Local image: [^\]]*\]/g, '[Image]').trim()
  for (const prompt of submitted) {
    const match = items.find(
      (item) =>
        item.kind === 'user-message' &&
        !prompt.previousItemIds.has(item.id) &&
        !matchedItems.has(item.id) &&
        normalize(item.text) === normalize(prompt.text),
    )
    if (match) {
      acknowledged.add(prompt.id)
      matchedItems.add(match.id)
      matches.set(prompt.id, match)
    } else {
      pending.push({ prompt, beforeItemId: items.find((item) => !prompt.previousItemIds.has(item.id))?.id })
    }
  }
  return { acknowledged, matchedItemIds: matchedItems, pending, matches }
}

export function retainSubmittedPromptImages(prompt: SubmittedPrompt, canonical?: { text: string }): SubmittedPrompt {
  if (
    !prompt.images?.length ||
    !canonical ||
    codexMessageAttachments(canonical.text).paths.length !== prompt.images.length
  )
    return prompt
  return { ...prompt, text: canonical.text, images: undefined }
}

export function appendCodexEvent(
  current: CodexBufferedEvent[],
  event: CodexBufferedEvent,
  restoredPrefix = '',
): CodexBufferedEvent[] {
  if (codexEventIsRuntimeError(event)) {
    if (current.some((candidate) => codexEventIsRuntimeError(candidate) && candidate.sequence >= event.sequence))
      return current
    current = current.filter((candidate) => !codexEventIsRuntimeError(candidate))
  } else if (codexEventConfirmsRuntimeReady(event)) {
    current = current.filter((candidate) => !codexEventIsRuntimeError(candidate) || candidate.sequence > event.sequence)
  }
  const resolvedApprovalId = codexResolvedApprovalId(event)
  if (resolvedApprovalId) {
    const next = current.filter((candidate) => candidate.approvalId !== resolvedApprovalId)
    return next.length === current.length ? current : next
  }
  if (event.method === 'turn/completed' && event.turnId) {
    current = current.filter(
      (candidate) =>
        candidate.kind !== 'approval' || candidate.threadId !== event.threadId || candidate.turnId !== event.turnId,
    )
  }
  if (isRawReasoningDelta(event)) return current
  if (event.kind === 'approval' && event.approvalId) {
    const index = current.findIndex(
      (candidate) =>
        candidate.kind === 'approval' &&
        candidate.approvalId === event.approvalId &&
        candidate.threadId === event.threadId,
    )
    if (index >= 0) {
      if (current[index]!.sequence >= event.sequence) return current
      const next = [...current]
      next[index] = { ...event, text: truncateEventText(event.text) }
      return next
    }
  }
  const key = codexEventKey(event)
  if (current.some((candidate) => codexEventKey(candidate) === key)) return current
  const eventText = commandOutputDeltaText(event)

  const usageSnapshotKey = authoritativeUsageSnapshotKey(event)
  const usageSnapshotIndex = usageSnapshotKey
    ? current.findIndex((candidate) => authoritativeUsageSnapshotKey(candidate) === usageSnapshotKey)
    : -1

  if (usageSnapshotIndex >= 0) {
    if (current[usageSnapshotIndex]!.sequence >= event.sequence) return current
    const next = [...current]
    next[usageSnapshotIndex] = mergeAuthoritativeUsageSnapshot(current[usageSnapshotIndex]!, event, eventText)
    return next
  }

  const snapshotMethod = authoritativeTurnSnapshotMethod(event)
  const snapshotIndex = snapshotMethod
    ? current.findIndex(
        (candidate) =>
          authoritativeTurnSnapshotMethod(candidate) === snapshotMethod &&
          candidate.threadId === event.threadId &&
          candidate.turnId === event.turnId,
      )
    : -1

  if (snapshotIndex >= 0) {
    const next = [...current]
    next[snapshotIndex] = { ...event, text: truncateEventText(eventText) }
    return next
  }

  const imageGeneration = CODEX_ITEM_LIFECYCLE_METHODS.has(event.method.toLowerCase())
    ? codexEventImageGeneration(event)
    : undefined
  const preview = codexEventAppPreview(event)
  const subagent = codexEventSubagent(event)
  const itemIndex = event.itemId
    ? current.findIndex((candidate) => {
        if (
          candidate.threadId !== event.threadId ||
          candidate.turnId !== event.turnId ||
          candidate.itemId !== event.itemId
        )
          return false
        // Collaboration calls change kind on completion. Keep one row per call.
        if (subagent && codexEventSubagent(candidate)) return true
        // A single native tool call owns one preview link, including when
        // completion arrives again after stream recovery.
        if (preview && CODEX_ITEM_LIFECYCLE_METHODS.has(candidate.method.toLowerCase())) return true
        if (
          imageGeneration &&
          CODEX_ITEM_LIFECYCLE_METHODS.has(candidate.method.toLowerCase()) &&
          codexEventImageGeneration(candidate)
        )
          return true
        return (
          candidate.kind === event.kind &&
          (isDeltaEvent(candidate) || isDeltaEvent(event) || isItemLifecycleTransition(candidate, event))
        )
      })
    : -1

  if (itemIndex >= 0) {
    const previous = current[itemIndex]!
    if (event.sequence <= previous.sequence) return current
    if (subagent && previous.method.toLowerCase() === 'item/completed' && event.method.toLowerCase() === 'item/started')
      return current
    if (imageGeneration?.status === 'generating' && previous.method.toLowerCase() === 'item/completed') return current
    const next = [...current]
    next[itemIndex] = isDeltaEvent(event)
      ? appendTextSegment(previous, event, eventText)
      : {
          ...event,
          ...(previous.asyncQuestionResolved ? { asyncQuestionResolved: true } : {}),
          text: truncateEventText(eventText || previous.text),
        }
    return next
  }

  return [
    ...current.filter(
      (candidate, index) =>
        index >= current.length - MAX_CODEX_EVENTS + 1 ||
        candidate.kind === 'approval' ||
        (!candidate.asyncQuestionResolved && Boolean(codexEventAsyncQuestionRequest(candidate))),
    ),
    isDeltaEvent(event)
      ? {
          ...event,
          text: appendBoundedText(restoredPrefix, eventText),
          textSegments: textSegment(undefined, event.sequence, eventText, false),
        }
      : { ...event, text: truncateEventText(eventText) },
  ]
}

function textSegment(
  previous: CodexTextSegment | undefined,
  sequence: number,
  text: string,
  replacement: boolean,
): CodexTextSegment | undefined {
  if (!text || previous?.text.endsWith(TRUNCATION_MARKER)) return previous
  const bytes = new TextEncoder().encode(text)
  const remaining = MAX_EVENT_TEXT_BYTES - (previous?.bytes ?? 0)
  let bounded = text
  if (bytes.length > remaining) {
    const markerBytes = new TextEncoder().encode(TRUNCATION_MARKER).length
    let end = Math.max(0, remaining - markerBytes)
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
    bounded = new TextDecoder().decode(bytes.subarray(0, end)) + TRUNCATION_MARKER
  }
  return {
    sequence,
    text: bounded,
    replacement,
    previous,
    bytes: (previous?.bytes ?? 0) + new TextEncoder().encode(bounded).length,
  }
}

function appendTextSegment(previous: CodexBufferedEvent, event: CodexBufferedEvent, text: string): CodexBufferedEvent {
  const segments =
    previous.textSegments ?? textSegment(undefined, previous.sequence, previous.text, !isDeltaEvent(previous))
  return {
    ...event,
    text: appendBoundedText(previous.text, text),
    textSegments: previous.text.endsWith(TRUNCATION_MARKER)
      ? segments
      : textSegment(segments, event.sequence, text, false),
  }
}

export function parseCodexEvent(data: string): TengriCodexEvent | null {
  try {
    const value = record(JSON.parse(data))
    const sequence = value.sequence
    const kind = value.kind
    const method = value.method
    if (
      !Number.isSafeInteger(sequence) ||
      Number(sequence) < 0 ||
      typeof kind !== 'string' ||
      !CODEX_EVENT_KINDS.has(kind as TengriCodexEventKind) ||
      typeof method !== 'string' ||
      !method ||
      method.length > 256
    ) {
      return null
    }

    return {
      sequence: Number(sequence),
      kind: kind as TengriCodexEventKind,
      method,
      threadId: boundedIdentifier(value.threadId, 256),
      turnId: boundedIdentifier(value.turnId, 256),
      itemId: boundedIdentifier(value.itemId, 256),
      text: truncateEventText(string(value.text)),
      approvalId: boundedIdentifier(value.approvalId, 256),
      rawJson: boundedRawJson(value.rawJson),
    }
  } catch {
    return null
  }
}

export type SubagentActivity = {
  action: string
  status: string
  prompt: string
  model: string
  agents: { id: string; path: string; status: string; message: string }[]
}

function subagentActivity(item: Record<string, unknown>): SubagentActivity | undefined {
  if (item.type !== 'subAgentActivity' && item.type !== 'collabAgentToolCall') return
  const model = [string(item.model), string(item.reasoningEffort)].filter(Boolean).join(' · ')
  if (item.type === 'subAgentActivity') {
    const path = string(item.agentPath)
    const id = string(item.agentThreadId) || path
    if (!id) return
    const status = string(item.kind)
    return { action: '', status, model, prompt: '', agents: [{ id, path, status, message: '' }] }
  }
  const states = new Map(Object.entries(record(item.agentsStates)))
  const ids = new Set([...stringArray(item.receiverThreadIds), ...states.keys()])
  return {
    action: string(item.tool),
    status: string(item.status),
    prompt: truncateEventText(codexToolText(string(item.prompt))),
    model,
    agents: Array.from(ids, (id) => {
      const state = record(states.get(id))
      return {
        id,
        path: '',
        status: string(state.status),
        message: truncateEventText(codexToolText(string(state.message))),
      }
    }),
  }
}

export function codexEventSubagent(event: TengriCodexEvent) {
  if (
    (event.kind !== 'tool-call' && event.kind !== 'tool-output') ||
    !CODEX_ITEM_LIFECYCLE_METHODS.has(event.method.toLowerCase())
  )
    return
  return subagentActivity(record(record(parseRawEvent(event.rawJson).params).item))
}

export function codexEventActivityTitle(event: TengriCodexEvent) {
  if (event.kind !== 'tool-call' && event.kind !== 'tool-output') return undefined
  return codexItemActivityTitle(record(record(parseRawEvent(event.rawJson).params).item))
}

// A recognized launch is only a signal to check the fixed development
// ports. Neither arguments nor command output are ever used as an address.
export function codexEventStartsApp(event: TengriCodexEvent) {
  const completed = event.kind === 'tool-output' && event.method === 'item/completed'
  if (
    (!completed && (event.kind !== 'tool-call' || event.method !== 'item/started')) ||
    !event.threadId ||
    !event.itemId
  )
    return false
  const params = record(parseRawEvent(event.rawJson).params)
  const item = record(params.item)
  if (params.threadId !== event.threadId || item.id !== event.itemId || item.type !== 'commandExecution') return false
  if (completed && (item.status !== 'completed' || item.exitCode !== 0)) return false
  const command = commandText(item.command).slice(0, 4096)
  return /(?:^|&&\s*|;\s*| -[lc]*c ['"])(?:[a-zA-Z_][\w]*=[\w./:-]+\s+)*(?:(?:npm|bun|yarn|pnpm)\s+(?:run\s+)?(?:--cwd\s+[\w./-]+\s+)?(?:dev(?::preview)?|preview|start)|(?:(?:npx|bunx)\s+)?(?:vite|next dev|astro dev))(?:\s|$|['"])/.test(
    command,
  )
}

// A successful guest command can request a fresh read of this thread's
// pointer. The command line and its output never supply the destination.
function previewCommand(item: Record<string, unknown>) {
  if (item.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0) return false
  const command = commandText(item.command).trim()
  return (
    command.length <= 8192 &&
    /^(?:(?:\/[\w./-]+\/)?(?:ba|z)?sh -[lc]*c ['"])?(?:\/[\w./-]+\/)?nanoagent preview [^;&|\r\n]+$/.test(command)
  )
}

export function codexEventOpensApp(event: TengriCodexEvent) {
  if (event.kind !== 'tool-output' || event.method !== 'item/completed' || !event.threadId || !event.itemId)
    return false
  const params = record(parseRawEvent(event.rawJson).params)
  const item = record(params.item)
  return params.threadId === event.threadId && item.id === event.itemId && previewCommand(item)
}

export function codexEventAppPreview(event: TengriCodexEvent) {
  if (event.kind !== 'tool-output' || event.method !== 'item/completed' || !event.threadId) return null
  const params = record(parseRawEvent(event.rawJson).params)
  const item = record(params.item)
  if (params.threadId !== event.threadId || !event.itemId || item.id !== event.itemId) return null
  return appPreviewResult(item)
}

export function codexEventFileChanges(event: TengriCodexEvent) {
  if (event.kind !== 'file-diff') return
  const params = record(parseRawEvent(event.rawJson).params)
  const item = record(params.item)
  if (item.type === 'fileChange' && item.id === event.itemId && params.threadId === event.threadId) {
    const changes = structuredChanges(item.changes)
    if (changes.length) return changes
  }
  return unifiedChanges(event.text)
}

export function codexEventImageGeneration(event: TengriCodexEvent) {
  return codexGeneratedImageState(record(record(parseRawEvent(event.rawJson).params).item), event.turnId)
}

function codexItemActivityTitle(item: Record<string, unknown>): string | undefined {
  if (item.type === 'commandExecution') return commandText(item.command) || undefined
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    const name = [string(item.server) || string(item.namespace), string(item.tool)].filter(Boolean).join('/')
    const input = item.arguments ?? item.input
    const args = typeof input === 'string' ? record(parseRawEvent(input)) : record(input)
    const target =
      string(args.branch_name) ||
      string(args.path) ||
      (typeof args.pr_number === 'number' ? `#${args.pr_number}` : '') ||
      string(args.url) ||
      string(args.repository_full_name)
    return name ? [name, target && target.replace(/\s+/g, ' ').slice(0, 160)].filter(Boolean).join(' · ') : undefined
  }
  return undefined
}

export function codexEventDisplayText(event: TengriCodexEvent) {
  if (isRawReasoningDelta(event)) return ''
  const raw = parseRawEvent(event.rawJson)
  const params = record(raw.params)
  const item = record(params.item)

  if (event.kind === 'user-message' && item.type === 'userMessage' && Array.isArray(item.content)) {
    const text = item.content.map(userInputText).filter(Boolean).join('\n')
    if (text) return text
  }

  if (event.kind === 'approval') {
    const text = approvalDisplayText(params, event.text)
    return raw.rawOmitted === true && event.method === 'mcpServer/elicitation/request'
      ? `${text}\nArguments were omitted because the request is too large to display.`
      : text
  }
  if (event.kind === 'file-diff' && !event.text && item.type === 'fileChange') return fileChangesText(item.changes)
  if (event.kind === 'usage') return usageDisplayText(params) || event.text

  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    if (event.kind === 'tool-call') return codexToolText(toolCallText(item) || event.text)
    if (event.kind === 'tool-output')
      return codexToolText(
        toolResultText(item) || event.text || commandStatusText(string(item.status), number(item.exitCode)),
      )
  }

  const eventText =
    event.kind === 'tool-output' && isCommandExecutionEvent(event, item)
      ? decodeMaybeBase64Text(event.text)
      : event.text
  if (eventText) return event.kind === 'tool-output' ? codexToolText(eventText) : eventText
  if (event.kind === 'tool-call') return toolCallText(item)
  if (event.kind === 'tool-output') {
    return toolResultText(item) || commandStatusText(string(item.status), number(item.exitCode))
  }
  return ''
}

export function codexApprovalTitle(event: TengriCodexEvent): string | undefined {
  if (event.kind !== 'approval' || event.method !== 'mcpServer/elicitation/request') return undefined
  const params = record(parseRawEvent(event.rawJson).params)
  const meta = record(params._meta)
  return params.serverName === 'tengri_browser' && meta.codex_approval_kind === 'mcp_tool_call'
    ? 'Allow browser control?'
    : undefined
}

export function codexApprovalDecisions(event: TengriCodexEvent): CodexApprovalDecision[] {
  if (event.kind !== 'approval') return []
  const params = record(parseRawEvent(event.rawJson).params)
  if (event.method === 'item/tool/requestUserInput') return []
  if (event.method === 'mcpServer/elicitation/request') {
    if (params.mode === 'url' || Object.keys(record(record(params.requestedSchema).properties)).length > 0) return []
    const meta = record(params._meta)
    if (meta.codex_approval_kind !== 'mcp_tool_call') return []
    const persist = meta.persist
    return persist === 'session' || (Array.isArray(persist) && persist.includes('session'))
      ? ['approve-once', 'approve-session', 'deny']
      : ['approve-once', 'deny']
  }
  const available = params.availableDecisions
  if (event.method.toLowerCase() !== 'item/commandexecution/requestapproval' || available == null) {
    return [...DEFAULT_CODEX_APPROVAL_DECISIONS]
  }
  if (!Array.isArray(available)) return []

  const decisions = new Set<CodexApprovalDecision>()
  for (const value of available) {
    if (value === 'accept') decisions.add('approve-once')
    if (value === 'acceptForSession') decisions.add('approve-session')
    if (value === 'decline' || value === 'cancel') decisions.add('deny')
    const structured = record(value)
    if ('execpolicy_amendment' in record(structured.acceptWithExecpolicyAmendment)) {
      decisions.add('approve-exec-policy-amendment')
    }
    if ('network_policy_amendment' in record(structured.applyNetworkPolicyAmendment)) {
      decisions.add('approve-network-policy-amendment')
    }
  }
  return CODEX_APPROVAL_DECISION_ORDER.filter((decision) => decisions.has(decision))
}

export function codexEventMatchesThread(event: TengriCodexEvent, threadId: string) {
  // A draft has no agent turn. Keep runtime notices, but never adopt a replayed turn or its tools.
  if (!threadId && event.turnId && !codexEventIsIndependentOfThreadSnapshot(event)) return false
  if (
    event.kind === 'approval' ||
    event.kind === 'tool-call' ||
    event.kind === 'tool-output' ||
    event.kind === 'file-diff'
  )
    return Boolean(threadId) && event.threadId === threadId
  return !event.threadId || event.threadId === threadId
}

// Nanoagent parsed the notification before capping its desktop copy. A protocol
// input overflow has no original method and still needs a visible warning.
export function codexEventIsReplayOmission(event: TengriCodexEvent) {
  if (event.kind !== 'warning' || event.method !== 'tengri/eventOmitted' || event.approvalId) return false
  const params = record(parseRawEvent(event.rawJson).params)
  return Boolean(string(params.originalMethod)) && typeof params.bytes === 'number' && params.bytes > 0
}

export function codexEventIsIndependentOfThreadSnapshot(event: TengriCodexEvent) {
  return event.kind === 'approval' || event.kind === 'warning' || event.kind === 'error' || event.kind === 'usage'
}

export function codexEventIsRuntimeError(event: TengriCodexEvent) {
  return event.kind === 'error' && event.method === 'error' && !event.threadId && !event.turnId && !event.itemId
}

export function codexEventConfirmsRuntimeReady(event: TengriCodexEvent) {
  return (
    event.method === 'tengri/runtimeReady' ||
    (event.method === 'turn/started' && Boolean(event.turnId)) ||
    (event.method === 'thread/started' && Boolean(event.threadId))
  )
}

function codexEventRequiresReplayAfterRestore(event: TengriCodexEvent) {
  return codexEventIsIndependentOfThreadSnapshot(event) || Boolean(codexResolvedApprovalId(event))
}

export function codexEventShouldRender(
  event: TengriCodexEvent,
  threadId: string,
  restoredItemIds: ReadonlySet<string>,
  restoredHistorySequence = Number.POSITIVE_INFINITY,
) {
  if (isCodexDiagnosticLogWarning(event)) return false
  if (!codexEventMatchesThread(event, threadId)) return false
  if (
    event.kind === 'thread-state' ||
    event.kind === 'unknown' ||
    event.kind === 'usage' ||
    event.method.toLowerCase() === 'deprecationnotice'
  )
    return false
  if (codexEventIsIndependentOfThreadSnapshot(event)) return true
  if (restoredHistorySequence > 0 && event.sequence <= restoredHistorySequence) return false
  return !event.itemId || !restoredItemIds.has(event.itemId) || event.sequence > restoredHistorySequence
}

export function codexEventContinuesRestoredItem(
  event: TengriCodexEvent,
  restoredItem: CodexTranscriptItem | undefined,
  restoredHistorySequence: number,
) {
  return Boolean(
    restoredItem &&
    event.itemId === restoredItem.id &&
    event.kind === restoredItem.kind &&
    event.sequence > (restoredItem.eventSequence ?? restoredHistorySequence),
  )
}

export function codexEventSupersedesRestoredItem(
  event: TengriCodexEvent,
  restoredItem: CodexTranscriptItem | undefined,
  restoredHistorySequence: number,
) {
  return Boolean(
    restoredItem &&
    event.itemId === restoredItem.id &&
    !codexEventIsIndependentOfThreadSnapshot(event) &&
    event.sequence > (restoredItem.eventSequence ?? restoredHistorySequence),
  )
}

export function reconcileCodexEventsWithRestoredHistory(
  current: CodexBufferedEvent[],
  restoredHistory: ReadonlyMap<string, CodexTranscriptItem>,
  snapshotSequence: number,
  itemSequences?: ReadonlyMap<string, number>,
) {
  return current.reduce<CodexBufferedEvent[]>((next, event) => {
    if (!event.textSegments) {
      return appendCodexEventAfterRestore(next, event, restoredHistory, snapshotSequence, itemSequences)
    }
    const restoredItem = restoredHistory.get(event.itemId)
    const cursor = itemSequences?.get(event.itemId) ?? restoredItem?.eventSequence ?? snapshotSequence
    const segments: CodexTextSegment[] = []
    for (
      let segment: CodexTextSegment | undefined = event.textSegments;
      segment && segment.sequence > cursor;
      segment = segment.previous
    ) {
      segments.push(segment)
    }
    if (!segments.length) return next
    let text = restoredItem?.kind === event.kind ? restoredItem.text : ''
    let textSegments: CodexTextSegment | undefined
    for (const segment of segments.reverse()) {
      text = segment.replacement ? truncateEventText(segment.text) : appendBoundedText(text, segment.text)
      textSegments = textSegment(textSegments, segment.sequence, segment.text, segment.replacement)
    }
    return [...next, { ...event, text, textSegments }]
  }, [])
}

export function appendCodexEventAfterRestore(
  current: CodexBufferedEvent[],
  event: TengriCodexEvent,
  restoredHistory: ReadonlyMap<string, CodexTranscriptItem>,
  snapshotSequence: number,
  itemSequences?: ReadonlyMap<string, number>,
) {
  if (codexEventIsRuntimeError(event) && event.sequence <= snapshotSequence) return current
  const restoredItem = restoredHistory.get(event.itemId)
  const itemSequence = itemSequences?.get(event.itemId) ?? restoredItem?.eventSequence ?? snapshotSequence
  if (event.sequence <= itemSequence && !codexEventRequiresReplayAfterRestore(event)) {
    return current
  }
  const restoredPrefix =
    restoredItem && codexEventContinuesRestoredItem(event, restoredItem, snapshotSequence) ? restoredItem.text : ''
  return appendCodexEvent(current, event, restoredPrefix)
}

export function codexResumeCommitIsCurrent(
  requestGeneration: number,
  currentGeneration: number,
  requestedThreadId: string,
  currentThreadId: string,
) {
  return requestGeneration === currentGeneration && requestedThreadId === currentThreadId
}

export function codexThreadTurnState(rawJson: string) {
  const state: { activeTurnId: string; completedTurnIds: string[]; clientTurnIds: Map<string, string> } = {
    activeTurnId: '',
    completedTurnIds: [],
    clientTurnIds: new Map(),
  }
  try {
    const response = record(JSON.parse(rawJson))
    const thread = record(response.thread)
    const turns = Array.isArray(thread.turns) ? thread.turns : []
    for (const value of turns) {
      const turn = record(value)
      const id = boundedIdentifier(turn.id, 256)
      if (!id) continue
      for (const [clientId, turnId] of nativeClientTurnIds(id, turn.items)) state.clientTurnIds.set(clientId, turnId)
      const status = string(turn.status)
      if (status === 'inProgress') state.activeTurnId = id
      else if (['completed', 'failed', 'interrupted'].includes(status)) state.completedTurnIds.push(id)
    }
  } catch {
    return { activeTurnId: '', completedTurnIds: [], clientTurnIds: new Map<string, string>() }
  }
  return state
}

export function codexEventClientTurnIds(event: TengriCodexEvent) {
  if (event.kind !== 'user-message' && event.method !== 'turn/started' && event.method !== 'turn/completed') return []
  const params = record(parseRawEvent(event.rawJson).params)
  const turn = record(params.turn)
  return nativeClientTurnIds(event.turnId || boundedIdentifier(turn.id, 256), [
    ...(Array.isArray(turn.items) ? turn.items : []),
    params.item,
  ])
}

function nativeClientTurnIds(turnId: string, items: unknown): Array<[string, string]> {
  if (!turnId || !Array.isArray(items)) return []
  return items.flatMap((value): Array<[string, string]> => {
    const item = record(value)
    const clientId = boundedIdentifier(item.clientId, 160)
    return item.type === 'userMessage' && clientId ? [[clientId, turnId]] : []
  })
}

export function codexReconciledActiveTurnId(activeTurnId: string, completedTurns: ReadonlySet<string>) {
  return activeTurnId && !completedTurns.has(activeTurnId) ? activeTurnId : ''
}

export function codexLoginCompletionMatches(event: TengriCodexEvent, activeLoginId: string) {
  if (event.method.toLowerCase() !== 'account/login/completed' || !activeLoginId) return false
  const params = record(parseRawEvent(event.rawJson).params)
  return boundedIdentifier(params.loginId, 256) === activeLoginId
}

export function codexLoginCompletionIsUncorrelated(event: TengriCodexEvent) {
  if (event.method.toLowerCase() !== 'account/login/completed') return false
  const params = record(parseRawEvent(event.rawJson).params)
  return params.loginId === null
}

export function codexAccountRefreshIsCurrent(
  requestGeneration: number,
  currentGeneration: number,
  expectedLoginId: string,
  activeLoginId: string,
) {
  return requestGeneration === currentGeneration && (!expectedLoginId || expectedLoginId === activeLoginId)
}

export function codexLoginCompletionError(event: TengriCodexEvent) {
  if (event.method.toLowerCase() !== 'account/login/completed') return ''
  const params = record(parseRawEvent(event.rawJson).params)
  if (params.success !== false) return ''
  const error = params.error
  if (typeof error === 'string') return error
  return string(record(error).message) || event.text || 'Codex device login failed. Start a new login.'
}

export function codexTranscriptFromThread(
  rawJson: string,
  itemEventSequences: Readonly<Record<string, number>> = {},
): CodexTranscriptItem[] {
  try {
    const response = record(JSON.parse(rawJson))
    const thread = record(response.thread)
    const turns = Array.isArray(thread.turns) ? thread.turns : []
    const transcript: CodexTranscriptItem[] = []
    const seen = new Set<string>()
    for (const turnValue of turns) {
      const turn = record(turnValue)
      const items = Array.isArray(turn.items) ? turn.items : []
      for (const itemValue of items) {
        const item = record(itemValue)
        const transcriptItem = transcriptItemFromCodex(string(item.id), string(item.type), item)
        if (transcriptItem && !seen.has(transcriptItem.id)) {
          const activityTitle = codexItemActivityTitle(item)
          if (activityTitle) transcriptItem.activityTitle = activityTitle
          const subagent = subagentActivity(item)
          if (subagent) transcriptItem.subagent = subagent
          const appPreview = appPreviewResult(item)
          if (appPreview) transcriptItem.appPreview = appPreview
          if (item.type === 'fileChange') transcriptItem.fileChanges = structuredChanges(item.changes)
          if (previewCommand(item)) transcriptItem.previewCommand = true
          const imageGeneration = codexGeneratedImageState(item, string(turn.id))
          if (imageGeneration) transcriptItem.imageGeneration = imageGeneration
          if (Object.hasOwn(itemEventSequences, transcriptItem.id)) {
            transcriptItem.eventSequence = itemEventSequences[transcriptItem.id]
          }
          seen.add(transcriptItem.id)
          transcript.push(transcriptItem)
          if (transcript.length > MAX_CODEX_EVENTS) transcript.shift()
        }
      }
    }
    return transcript
  } catch {
    return []
  }
}

function transcriptItemFromCodex(id: string, type: string, item: Record<string, unknown>): CodexTranscriptItem | null {
  if (!id) return null
  if (type === 'userMessage') {
    const content = Array.isArray(item.content) ? item.content : []
    return transcript(id, 'user-message', content.map(userInputText).filter(Boolean).join('\n'))
  }
  if (type === 'agentMessage') {
    const questionRequest = codexAsyncQuestionRequest(item)
    return questionRequest
      ? { id, kind: 'assistant-text', text: truncateEventText(string(item.text)), questionRequest }
      : transcript(id, 'assistant-text', string(item.text))
  }
  if (type === 'plan') return transcript(id, 'plan', string(item.text))
  if (type === 'reasoning') {
    const summary = stringArray(item.summary).join('\n')
    const content = stringArray(item.content).join('\n')
    return transcript(id, 'reasoning-summary', summary || content)
  }
  if (type === 'commandExecution') {
    const output = codexToolText(decodeMaybeBase64Text(string(item.aggregatedOutput)))
    if (output) return transcript(id, 'tool-output', output)
    const status = commandStatusText(string(item.status), number(item.exitCode))
    if (status) return transcript(id, 'tool-output', status)
    return transcript(id, 'tool-call', string(item.command))
  }
  if (type === 'fileChange') return transcript(id, 'file-diff', fileChangesText(item.changes))
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const output = toolResultText(item)
    if (output) return transcript(id, 'tool-output', output)
    return transcript(id, 'tool-call', toolCallText(item))
  }
  if (type === 'collabAgentToolCall') {
    const status = string(item.status)
    return transcript(
      id,
      status === 'completed' || status === 'failed' ? 'tool-output' : 'tool-call',
      collaborationText(item),
    )
  }
  if (type === 'subAgentActivity') {
    return transcript(
      id,
      'tool-call',
      ['Sub-agent', string(item.kind), string(item.agentPath) || string(item.agentThreadId)].filter(Boolean).join(': '),
    )
  }
  if (type === 'webSearch') {
    return transcript(id, item.action ? 'tool-output' : 'tool-call', `Web search: ${string(item.query) || 'request'}`)
  }
  if (type === 'imageView') return transcript(id, 'tool-call', `View image: ${string(item.path)}`)
  if (type === 'imageGeneration') {
    const result = string(item.savedPath)
    return transcript(
      id,
      result ? 'tool-output' : 'tool-call',
      result || string(item.revisedPrompt) || 'Generate image',
    )
  }
  return null
}

function userInputText(value: unknown) {
  const input = record(value)
  const type = string(input.type)
  if (type === 'text') return string(input.text)
  if (type === 'image') return '[Image]'
  if (type === 'localImage') return `[Local image: ${string(input.path) || 'attached'}]`
  if (type === 'skill') {
    return `[Skill: ${[string(input.name), string(input.path)].filter(Boolean).join(' — ') || 'attached'}]`
  }
  if (type === 'mention') {
    const name = string(input.name)
    const path = string(input.path)
    return `[Mention: ${[name && `@${name}`, path].filter(Boolean).join(' — ') || 'attached'}]`
  }
  return ''
}

function approvalDisplayText(params: Record<string, unknown>, eventText: string) {
  const meta = record(params._meta)
  if (meta.codex_approval_kind === 'mcp_tool_call') {
    const argumentsText = prettyJson(meta.tool_params)
    const persist = meta.persist
    const sessionScope = persist === 'session' || (Array.isArray(persist) && persist.includes('session'))
    return truncateEventText(
      [
        string(params.message) || eventText,
        string(meta.tool_description),
        argumentsText && `Arguments:\n${argumentsText}`,
        sessionScope && 'Session approval applies to this tool for the current session.',
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  const command = commandText(params.command)
  const reason = string(params.reason) || (!command ? eventText : '')
  const cwd = string(params.cwd)
  const grantRoot = string(params.grantRoot)
  const fileChanges = approvalFileChangesText(params.fileChanges)
  const execPolicyAmendment = execPolicyAmendmentText(params.proposedExecpolicyAmendment)
  const networkApproval = networkApprovalText(params.networkApprovalContext, params.proposedNetworkPolicyAmendments)
  const permissions = [
    permissionProfileText('Requested permissions', params.permissions),
    permissionProfileText('Additional permissions', params.additionalPermissions),
  ].filter(Boolean)
  return truncateEventText(
    [
      reason,
      command && `Command: ${command}`,
      cwd && `Working directory: ${cwd}`,
      execPolicyAmendment,
      networkApproval,
      grantRoot && `Requested write root: ${grantRoot}`,
      fileChanges,
      ...permissions,
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

function execPolicyAmendmentText(value: unknown) {
  if (!Array.isArray(value)) return ''
  const amendment = value.map(string).filter(Boolean)
  return amendment.length > 0 ? ['Proposed command policy:', ...amendment.map((rule) => `- ${rule}`)].join('\n') : ''
}

function networkApprovalText(contextValue: unknown, amendmentsValue: unknown) {
  const context = record(contextValue)
  const host = string(context.host)
  const protocol = string(context.protocol)
  const amendments = Array.isArray(amendmentsValue) ? amendmentsValue : []
  const lines: string[] = []

  if (host) lines.push(`Network target: ${host}${protocol ? ` (${protocol})` : ''}`)
  const amendmentLines = amendments
    .map((value) => {
      const amendment = record(value)
      const amendmentHost = string(amendment.host)
      const action = string(amendment.action)
      return amendmentHost ? `- ${action || 'change'} ${amendmentHost}` : ''
    })
    .filter(Boolean)
  if (amendmentLines.length > 0) lines.push('Proposed network policy:', ...amendmentLines)

  return lines.join('\n')
}

function approvalFileChangesText(value: unknown) {
  const changes = record(value)
  const paths = Object.keys(changes).sort()
  if (paths.length === 0) return ''
  return [
    'Files:',
    ...paths.map((path) => {
      const changeType = string(record(changes[path]).type)
      return `- ${path}${changeType ? ` (${changeType})` : ''}`
    }),
  ].join('\n')
}

function permissionProfileText(label: string, value: unknown) {
  const profile = record(value)
  if (Object.keys(profile).length === 0) return ''
  const network = record(profile.network)
  const fileSystem = record(profile.fileSystem)
  const lines: string[] = []
  if (typeof network.enabled === 'boolean') lines.push(`Network: ${network.enabled ? 'enabled' : 'disabled'}`)
  for (const [access, paths] of [
    ['Read', fileSystem.read],
    ['Write', fileSystem.write],
  ] as const) {
    if (!Array.isArray(paths) || paths.length === 0) continue
    lines.push(`${access} access:`, ...paths.map((path) => `- ${string(path)}`).filter((path) => path !== '- '))
  }
  const entries = Array.isArray(fileSystem.entries) ? fileSystem.entries : []
  for (const entryValue of entries) {
    const entry = record(entryValue)
    const path = permissionPath(entry.path)
    if (path) lines.push(`- ${path} (${string(entry.access) || 'requested'})`)
  }
  return lines.length > 0 ? `${label}:\n${lines.join('\n')}` : ''
}

function permissionPath(value: unknown) {
  if (typeof value === 'string') return value
  const path = record(value)
  if (string(path.path)) return string(path.path)
  if (string(path.pattern)) return string(path.pattern)
  if (typeof path.value === 'string') return path.value
  return ''
}

export type ThreadContextUsage = { used: number; capacity: number }

export function threadContextUsage(events: readonly TengriCodexEvent[], threadId: string): ThreadContextUsage | null {
  if (!threadId) return null
  // The buffer retains one authoritative usage snapshot per conversation. "total"
  // sums every turn, including inputs that have been read more than once.
  const event = events.find(
    (item) => item.threadId === threadId && item.kind === 'usage' && item.method === 'thread/tokenUsage/updated',
  )
  if (!event) return null
  const params = record(parseRawEvent(event.rawJson).params)
  if (params.threadId && params.threadId !== threadId) return null
  const usage = record(params.tokenUsage)
  const used = nonNegativeNumber(record(usage.last).totalTokens)
  const capacity = nonNegativeNumber(usage.modelContextWindow)
  if (used === null || !capacity || !Number.isSafeInteger(used) || !Number.isSafeInteger(capacity)) return null
  return { used, capacity }
}

function usageDisplayText(params: Record<string, unknown>) {
  const rateLimits = record(params.rateLimits)
  if (Object.keys(rateLimits).length > 0) {
    const windows = [
      rateLimitWindowText('Primary', rateLimits.primary),
      rateLimitWindowText('Secondary', rateLimits.secondary),
    ].filter(Boolean)
    const credits = record(rateLimits.credits)
    const balance =
      typeof credits.balance === 'string' && credits.balance.trim() ? Number(credits.balance) : credits.balance
    if (typeof balance === 'number' && Number.isFinite(balance) && balance >= 0) {
      windows.push(`Credits: ${Math.ceil(balance).toLocaleString('en-US')}`)
    }
    const reached = string(rateLimits.rateLimitReachedType)
    if (reached) windows.push(`Limit state: ${reached.replaceAll('_', ' ')}`)
    if (windows.length > 0) return windows.join(' · ')
  }

  const tokenUsage = record(params.tokenUsage || params.usage)
  const total = record(tokenUsage.total)
  const usage = Object.keys(total).length > 0 ? total : tokenUsage
  const input = nonNegativeNumber(usage.inputTokens ?? usage.input_tokens)
  const output = nonNegativeNumber(usage.outputTokens ?? usage.output_tokens)
  if (input !== null || output !== null) return `Tokens: ${input ?? 0} input · ${output ?? 0} output`
  return ''
}

function rateLimitWindowText(label: string, value: unknown) {
  const window = record(value)
  const used = nonNegativeNumber(window.usedPercent)
  if (used === null) return ''
  const duration = nonNegativeNumber(window.windowDurationMins)
  const durationLabel =
    duration === 10_080 ? 'Weekly' : duration === null ? label : `${formatDuration(duration)} window`
  return `${durationLabel} ${Math.floor(100 - Math.min(100, used))}% left`
}

function formatDuration(minutes: number) {
  if (minutes >= 1_440 && minutes % 1_440 === 0) return `${minutes / 1_440}d`
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

function toolCallText(item: Record<string, unknown>) {
  const type = string(item.type)
  if (type === 'webSearch') return `Web search: ${string(item.query) || 'request'}`
  if (type === 'subAgentActivity') {
    return ['Sub-agent', string(item.kind), string(item.agentPath) || string(item.agentThreadId)]
      .filter(Boolean)
      .join(': ')
  }
  if (type === 'collabAgentToolCall') return collaborationText(item)
  if (type === 'imageView') return `View image: ${string(item.path)}`
  if (type === 'imageGeneration') return string(item.revisedPrompt) || 'Generate image'
  const server = string(item.server)
  const namespace = string(item.namespace)
  const tool = string(item.tool)
  const name = [server || namespace, tool].filter(Boolean).join('/') || string(item.command)
  return [name, prettyJson(item.arguments ?? item.input)].filter(Boolean).join('\n')
}

function collaborationText(item: Record<string, unknown>) {
  const tool = string(item.tool)
  const status = string(item.status)
  const prompt = string(item.prompt)
  const receivers = stringArray(item.receiverThreadIds)
  const states = Object.entries(record(item.agentsStates))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([threadId, stateValue]) => {
      const state = record(stateValue)
      const agentStatus = string(state.status) || 'unknown'
      const message = string(state.message)
      return `${threadId}: ${agentStatus}${message ? ` — ${message}` : ''}`
    })
  return [
    ['Agent collaboration', tool, status].filter(Boolean).join(': '),
    prompt && `Prompt: ${prompt}`,
    receivers.length > 0 && `Agents: ${receivers.join(', ')}`,
    ...states,
  ]
    .filter(Boolean)
    .join('\n')
}

function fileChangesText(value: unknown) {
  const changes = Array.isArray(value) ? value : []
  return changes
    .map((change) => {
      const item = record(change)
      return string(item.diff) || string(item.path)
    })
    .filter(Boolean)
    .join('\n')
}

function toolResultText(item: Record<string, unknown>) {
  const run = parseAgentRunView(item)
  if (run) return JSON.stringify(run)
  if (item.type === 'imageGeneration' && typeof item.savedPath === 'string') return item.savedPath
  const error = string(record(item.error).message)
  if (error) return error

  const dynamic = contentItemsText(item.contentItems)
  const resultValue = item.result
  const result = record(resultValue)
  const content = contentItemsText(result.content)
  const structured = prettyJson(result.structuredContent ?? result.structured_content)
  const rawResult = typeof resultValue === 'string' ? resultValue : ''
  const output = [dynamic, content, structured, rawResult].filter(Boolean).join('\n')
  if (!output) return ''
  const name = [string(item.server) || string(item.namespace), string(item.tool)].filter(Boolean).join('/')
  return [name, codexToolText(output)].filter(Boolean).join('\n')
}

function contentItemsText(value: unknown) {
  const items = Array.isArray(value) ? value : []
  return items
    .map((partValue) => {
      if (typeof partValue === 'string') return partValue
      const part = record(partValue)
      const text = string(part.text)
      if (text) return text
      const type = string(part.type)
      if (type.toLowerCase().includes('image')) return '[Image output]'
      if (type.toLowerCase().includes('audio')) return '[Audio output]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function commandStatusText(status: string, exitCode: number | null) {
  if (!['completed', 'failed', 'declined'].includes(status)) return ''
  const label =
    status === 'completed' ? 'Command completed' : status === 'failed' ? 'Command failed' : 'Command declined'
  return exitCode === null ? label : `${label} (exit ${exitCode})`
}

function commandText(value: unknown) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map((part) => shellDisplayArgument(string(part)))
    .filter(Boolean)
    .join(' ')
}

function shellDisplayArgument(value: string) {
  if (!value) return "''"
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function decodeMaybeBase64Text(raw: string) {
  if (raw.length < 4 || raw.length % 4 === 1) return raw
  const single = decodeBase64Token(raw)
  if (single !== null) return single
  if (!raw.includes('=')) return raw

  const firstNonBase64 = raw.search(/[^A-Za-z0-9+/=]/)
  const base64Prefix = firstNonBase64 === -1 ? raw : raw.slice(0, firstNonBase64)
  const suffix = firstNonBase64 === -1 ? '' : raw.slice(firstNonBase64)
  const tokens: string[] = []
  let cursor = 0
  for (let index = 0; index < base64Prefix.length; index += 1) {
    if (base64Prefix[index] !== '=') continue
    let end = index
    while (base64Prefix[end] === '=') end += 1
    const token = base64Prefix.slice(cursor, end)
    if (token) tokens.push(token)
    cursor = end
    index = end - 1
  }
  if (tokens.length === 0) return raw

  const decoded: string[] = []
  for (const token of tokens) {
    const value = decodeBase64Token(token, true)
    if (value === null) return raw
    decoded.push(value)
  }
  const remainder = base64Prefix.slice(cursor)
  const decodedRemainder = remainder ? decodeBase64Token(remainder, true) : null
  return `${decoded.join('')}${decodedRemainder ?? remainder}${suffix}`
}

function decodeBase64Token(token: string, allowShort = false) {
  if ((!allowShort && token.length < 8) || token.length < 2) return null
  if (token.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return null
  try {
    const padded = token.length % 4 === 0 ? token : `${token}${'='.repeat(4 - (token.length % 4))}`
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const encoded = btoa(binary).replace(/=+$/g, '')
    if (encoded !== token.replace(/=+$/g, '')) return null
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return mostlyPrintable(decoded) ? decoded : sanitizeTerminalText(decoded)
  } catch {
    return null
  }
}

function mostlyPrintable(value: string) {
  if (!value || value.includes('\uFFFD')) return false
  let printable = 0
  let nonWhitespace = 0
  let total = 0
  for (const character of value) {
    total += 1
    const code = character.codePointAt(0) || 0
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) printable += 1
    if (!/\s/.test(character)) nonWhitespace += 1
  }
  return nonWhitespace > 0 && printable / total >= 0.9
}

function sanitizeTerminalText(value: string) {
  const withoutAnsi: string[] = []
  let index = 0
  while (index < value.length) {
    const code = value.charCodeAt(index)
    if (code !== 27) {
      withoutAnsi.push(value[index]!)
      index += 1
      continue
    }

    const next = value[index + 1]
    if (next === '[') {
      index += 2
      while (index < value.length) {
        const current = value.charCodeAt(index)
        index += 1
        if (current >= 0x40 && current <= 0x7e) break
      }
      continue
    }
    if (next === ']') {
      index += 2
      while (index < value.length) {
        const current = value.charCodeAt(index)
        if (current === 7) {
          index += 1
          break
        }
        if (current === 27 && value[index + 1] === '\\') {
          index += 2
          break
        }
        index += 1
      }
      continue
    }
    index += 1
  }

  const filtered: string[] = []
  let sawNonWhitespace = false
  let sawNonSpinner = false
  for (const character of withoutAnsi) {
    const code = character.charCodeAt(0)
    if (code === 9 || code === 10 || code === 13) {
      filtered.push(character)
      continue
    }
    if (code < 32 || code === 127) continue
    filtered.push(character)
    if (!character.trim()) continue
    sawNonWhitespace = true
    if (code < 0x2800 || code > 0x28ff) sawNonSpinner = true
  }
  return sawNonWhitespace && sawNonSpinner ? filtered.join('') : ''
}

function transcript(id: string, kind: CodexTranscriptItem['kind'], text: string): CodexTranscriptItem | null {
  const bounded = truncateEventText(text)
  return bounded ? { id, kind, text: bounded } : null
}

function parseRawEvent(rawJson: string) {
  try {
    return record(JSON.parse(rawJson))
  } catch {
    return {}
  }
}

function prettyJson(value: unknown) {
  if (value === undefined || value === null) return ''
  try {
    return truncateEventText(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  } catch {
    return ''
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function string(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function stringArray(value: unknown) {
  return Array.isArray(value) ? value.map(string).filter(Boolean) : []
}

function boundedIdentifier(value: unknown, maximumBytes: number) {
  if (typeof value !== 'string' || new TextEncoder().encode(value).byteLength > maximumBytes) return ''
  return value
}

function boundedRawJson(value: unknown) {
  if (typeof value !== 'string' || new TextEncoder().encode(value).byteLength > MAX_EVENT_TEXT_BYTES) return ''
  return value
}

function appendBoundedText(current: string, delta: string) {
  if (current.endsWith(TRUNCATION_MARKER)) return current
  return truncateEventText(`${current}${delta}`)
}

function commandOutputDeltaText(event: TengriCodexEvent) {
  const method = event.method.toLowerCase()
  return event.kind === 'tool-output' && method.includes('commandexecution') && method.endsWith('delta')
    ? decodeMaybeBase64Text(event.text)
    : event.text
}

function isCommandExecutionEvent(event: TengriCodexEvent, item: Record<string, unknown>) {
  return event.method.toLowerCase().includes('commandexecution') || string(item.type) === 'commandExecution'
}

function truncateEventText(value: string) {
  // UTF-8 uses at most three bytes per UTF-16 code unit, including lone surrogates.
  if (value.length * 3 <= MAX_EVENT_TEXT_BYTES) return value
  const encoder = new TextEncoder()
  const encoded = encoder.encode(value)
  if (encoded.byteLength <= MAX_EVENT_TEXT_BYTES) return value
  const marker = encoder.encode(TRUNCATION_MARKER)
  let end = Math.max(0, MAX_EVENT_TEXT_BYTES - marker.byteLength)
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1
  return `${new TextDecoder().decode(encoded.subarray(0, end))}${TRUNCATION_MARKER}`
}

function nonNegativeNumber(value: unknown) {
  if (typeof value !== 'number') return null
  const result = value
  return Number.isFinite(result) && result >= 0 ? result : null
}

function number(value: unknown) {
  if (typeof value !== 'number') return null
  const result = value
  return Number.isFinite(result) ? result : null
}

function isDeltaEvent(event: TengriCodexEvent) {
  return !codexEventIsIndependentOfThreadSnapshot(event) && event.method.toLowerCase().endsWith('delta')
}

function isItemLifecycleTransition(previous: TengriCodexEvent, next: TengriCodexEvent) {
  const previousMethod = previous.method.toLowerCase()
  const nextMethod = next.method.toLowerCase()
  return (
    previousMethod !== nextMethod &&
    CODEX_ITEM_LIFECYCLE_METHODS.has(previousMethod) &&
    CODEX_ITEM_LIFECYCLE_METHODS.has(nextMethod)
  )
}

function authoritativeTurnSnapshotMethod(event: TengriCodexEvent) {
  if (!event.turnId) return ''
  const method = event.method.toLowerCase()
  if (event.kind === 'plan' && method === 'turn/plan/updated') return method
  if (event.kind === 'file-diff' && method === 'turn/diff/updated') return method
  return ''
}

function authoritativeUsageSnapshotKey(event: TengriCodexEvent) {
  if (event.kind !== 'usage') return ''
  const method = event.method.toLowerCase()
  if (method.includes('tokenusage')) return `token-usage:${event.threadId}`
  if (method.includes('ratelimits')) {
    const params = record(parseRawEvent(event.rawJson).params)
    const limitId = string(record(params.rateLimits).limitId) || 'codex'
    return `rate-limits:${limitId}`
  }
  return ''
}

function mergeAuthoritativeUsageSnapshot(previous: TengriCodexEvent, event: TengriCodexEvent, eventText: string) {
  const next = { ...event, text: truncateEventText(eventText) }
  if (!event.method.toLowerCase().includes('ratelimits')) return next

  const previousRaw = parseRawEvent(previous.rawJson)
  const eventRaw = parseRawEvent(event.rawJson)
  const previousParams = record(previousRaw.params)
  const eventParams = record(eventRaw.params)
  const previousRateLimits = record(previousParams.rateLimits)
  const eventRateLimits = record(eventParams.rateLimits)
  if (Object.keys(previousRateLimits).length === 0 || Object.keys(eventRateLimits).length === 0) return next

  const mergedRateLimits = { ...previousRateLimits }
  for (const [key, value] of Object.entries(eventRateLimits)) {
    if (value !== null && value !== undefined) mergedRateLimits[key] = value
  }
  const rawJson = boundedRawJson(
    JSON.stringify({
      ...previousRaw,
      ...eventRaw,
      params: {
        ...previousParams,
        ...eventParams,
        rateLimits: mergedRateLimits,
      },
    }),
  )
  return rawJson ? { ...next, rawJson } : next
}

function isRawReasoningDelta(event: TengriCodexEvent) {
  return event.method.toLowerCase() === 'item/reasoning/textdelta'
}

export function codexEventKey(event: TengriCodexEvent) {
  return `${event.sequence}:${event.method}:${event.threadId}:${event.turnId}:${event.itemId}:${event.approvalId}`
}

export function codexResolvedApprovalId(event: TengriCodexEvent) {
  if (event.method.toLowerCase() !== 'serverrequest/resolved') return ''
  const requestId = record(parseRawEvent(event.rawJson).params).requestId
  if (typeof requestId === 'string') return boundedIdentifier(requestId, 256)
  if (typeof requestId === 'number' && Number.isSafeInteger(requestId)) return String(requestId)
  return ''
}
