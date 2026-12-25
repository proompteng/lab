import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import {
  AGY_CLI_RECOVERY_CAPABILITIES,
  computeSha256Hex,
  DurableSessionRecoveryError,
  verifyArtifactBodyIntegrity,
  type DurableWriterFence,
  type NativeSessionInspection,
  type OpaqueArtifactReference,
  type RunnerSessionRecoveryOptions,
  type SessionCheckpointStore,
  type ToolCallIdentity,
} from './session-recovery'
import { asNumber, asString, isRecord } from './spec'

export const AGY_STATE_ARCHIVE_FORMAT = 'agents.proompteng.ai/agy-session-state/v1' as const
const MAX_AGY_STATE_ARCHIVE_BYTES = 16 * 1024 * 1024
const MAX_AGY_STATE_RAW_BYTES = 64 * 1024 * 1024
const MAX_AGY_STATE_INFLATED_JSON_BYTES = 96 * 1024 * 1024
const SQLITE_HEADER_PREFIX = 'SQLite format 3\0'
const SAFE_AGY_FILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const FORBIDDEN_STATE_FILE_RE = /(?:antigravity-oauth-token|oauth|token|secret|credential|auth|\.key$|\.pem$)/i

export type AgySessionRecoveryOptions = RunnerSessionRecoveryOptions & {
  /** Override native AGY session inspection (for testing or custom inspection backends). */
  readonly inspectNativeSession?: (input: {
    readonly homeDir: string
    readonly conversationId: string
    readonly signal?: AbortSignal
  }) => Promise<NativeSessionInspection>
}

type AgyArchiveEntry = {
  readonly relPath: string
  readonly sha256: string
  readonly bytes: number
  readonly contentBase64: string
}

type AgyStateArchiveEnvelope = {
  readonly format: typeof AGY_STATE_ARCHIVE_FORMAT
  readonly conversationId: string
  readonly files: readonly AgyArchiveEntry[]
}

export const isSafeAgyConversationFileId = (conversationId: string): boolean =>
  SAFE_AGY_FILE_ID_RE.test(conversationId) &&
  !conversationId.includes('..') &&
  !FORBIDDEN_STATE_FILE_RE.test(conversationId)

export const resolveAgyCliHome = (homeDir: string): string => join(resolve(homeDir), '.gemini', 'antigravity-cli')

const allowedAgyStateRelativePaths = (conversationId: string): readonly string[] => {
  if (!isSafeAgyConversationFileId(conversationId)) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Invalid AGY conversation ID for native state boundary: ${conversationId}`,
    )
  }
  return [
    `conversations/${conversationId}.db`,
    `conversations/${conversationId}.db-wal`,
    `conversations/${conversationId}.db-shm`,
    `brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
  ]
}

const assertSafeRelativePath = (cliHome: string, conversationId: string, relPath: string): string => {
  const allowed = allowedAgyStateRelativePaths(conversationId)
  if (!allowed.includes(relPath) || FORBIDDEN_STATE_FILE_RE.test(relPath)) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `Refusing disallowed AGY state path outside credential-free allowlist: ${relPath}`,
    )
  }
  const resolvedHome = resolve(cliHome)
  const fullPath = resolve(resolvedHome, relPath)
  if (!fullPath.startsWith(`${resolvedHome}/`)) {
    throw new DurableSessionRecoveryError(
      'unsafe_checkpoint_payload',
      `AGY state path escapes CLI home boundary: ${relPath}`,
    )
  }
  return fullPath
}

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
      return null
    throw error
  }
}

const mapAgyTranscriptToolKind = (toolName: string): ToolCallIdentity['kind'] => {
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

const isInProgressStatus = (status: string | null): boolean =>
  status === 'RUNNING' || status === 'ACTIVE' || status === 'IN_PROGRESS' || status === 'PENDING'

const isApprovalWaitStatus = (status: string | null): boolean =>
  status === 'WAITING_FOR_APPROVAL' || status === 'WAITING_FOR_USER_INPUT' || status === 'AWAITING_APPROVAL'

const AGY_BACKGROUND_TASK_STARTED_RE = /Tool is running as a background task with task id:\s*([^\s"'<>]+)/
const AGY_BACKGROUND_TASK_FINISHED_RE =
  /Task id "([^"]+)" finished with result:(?:\r?\nDuration:[^\r\n]*)?(?:\r?\nCommand exited with code (\d+)\.)?/
const AGY_BACKGROUND_TASK_TERMINATED_RE = /Task id "([^"]+)" (?:was killed|was cancelled|was canceled|terminated)/i
const AGY_BACKGROUND_TASK_STEP_RE = /(?:^|\/)task-(\d+)$/

const resolveBackgroundTaskStepId = (
  taskId: string,
  backgroundTaskSteps: ReadonlyMap<string, string>,
): string | null => {
  const mapped = backgroundTaskSteps.get(taskId)
  if (mapped) return mapped
  const stepMatch = AGY_BACKGROUND_TASK_STEP_RE.exec(taskId)
  return stepMatch?.[1] ? `step-${stepMatch[1]}` : null
}

export const inspectAgyNativeSession = async ({
  homeDir,
  conversationId,
  signal,
}: {
  readonly homeDir: string
  readonly conversationId: string
  readonly signal?: AbortSignal
}): Promise<NativeSessionInspection> => {
  signal?.throwIfAborted()
  if (!isSafeAgyConversationFileId(conversationId)) {
    return {
      provider: 'agy-cli',
      available: true,
      conversationId,
      sessionExists: false,
      corrupted: true,
      corruptionReason: 'invalid_conversation_id',
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const cliHome = resolveAgyCliHome(homeDir)
  const dbPath = assertSafeRelativePath(cliHome, conversationId, `conversations/${conversationId}.db`)
  const transcriptPath = assertSafeRelativePath(
    cliHome,
    conversationId,
    `brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
  )

  const [dbStat, transcriptStat] = await Promise.all([lstatOrNull(dbPath), lstatOrNull(transcriptPath)])

  if (dbStat?.isSymbolicLink() || transcriptStat?.isSymbolicLink()) {
    return {
      provider: 'agy-cli',
      available: true,
      conversationId,
      sessionExists: true,
      corrupted: true,
      corruptionReason: 'symlink_in_native_state',
      threadStatus: 'unknown',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const hasDb = Boolean(dbStat?.isFile())
  const hasTranscript = Boolean(transcriptStat?.isFile())
  if (!hasDb && !hasTranscript) {
    return {
      provider: 'agy-cli',
      available: true,
      conversationId,
      sessionExists: false,
      threadStatus: 'not_loaded',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  if (hasDb) {
    const dbBytes = await readFile(dbPath, { signal })
    if (
      dbBytes.byteLength < SQLITE_HEADER_PREFIX.length ||
      dbBytes.subarray(0, SQLITE_HEADER_PREFIX.length).toString('utf8') !== SQLITE_HEADER_PREFIX
    ) {
      return {
        provider: 'agy-cli',
        available: true,
        conversationId,
        sessionExists: true,
        corrupted: true,
        corruptionReason: 'invalid_conversation_sqlite_header',
        threadStatus: 'unknown',
        waitingOnApproval: false,
        waitingOnUserInput: false,
        unresolvedToolCallIds: [],
        observedOperationCorrelationIds: [],
      }
    }
  }

  if (!hasTranscript) {
    return {
      provider: 'agy-cli',
      available: true,
      conversationId,
      sessionExists: true,
      threadStatus: 'idle',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: [],
    }
  }

  const rawTranscript = await readFile(transcriptPath, { encoding: 'utf8', signal })
  const lines = rawTranscript
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const stepStates = new Map<
    string,
    {
      status: ToolCallIdentity['status']
      toolName: string
      kind: ToolCallIdentity['kind']
    }
  >()
  const approvalWaitingSteps = new Set<string>()
  const userInputWaitingSteps = new Set<string>()
  const backgroundTaskSteps = new Map<string, string>()
  const currentPlannerBackgroundTaskIds = new Set<string>()
  let pendingToolCallsSinceLastPlanner = 0
  let completedToolStepsSinceLastPlanner = 0
  let lastType: string | null = null
  let lastStatus: string | null = null
  let lastPlannerHadToolCalls = false

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[lineIdx]!)
    } catch {
      return {
        provider: 'agy-cli',
        available: true,
        conversationId,
        sessionExists: true,
        corrupted: true,
        corruptionReason: 'malformed_transcript_jsonl',
        threadStatus: 'unknown',
        waitingOnApproval: false,
        waitingOnUserInput: false,
        unresolvedToolCallIds: [],
        observedOperationCorrelationIds: [],
      }
    }
    if (!isRecord(parsed)) {
      return {
        provider: 'agy-cli',
        available: true,
        conversationId,
        sessionExists: true,
        corrupted: true,
        corruptionReason: 'malformed_transcript_entry',
        threadStatus: 'unknown',
        waitingOnApproval: false,
        waitingOnUserInput: false,
        unresolvedToolCallIds: [],
        observedOperationCorrelationIds: [],
      }
    }

    const entryType = asString(parsed.type)
    const entryStatus = asString(parsed.status)
    const stepIndex = asNumber(parsed.step_index)
    const stepId = stepIndex !== null ? `step-${stepIndex}` : `line-${lineIdx}`
    lastType = entryType
    lastStatus = entryStatus

    const isWaitingApproval = isApprovalWaitStatus(entryStatus) || parsed.waiting_on_approval === true
    const isWaitingInput = entryStatus === 'WAITING_FOR_USER_INPUT' || parsed.waiting_on_user_input === true
    if (isWaitingApproval) {
      approvalWaitingSteps.add(stepId)
    } else if (stepIndex !== null) {
      approvalWaitingSteps.delete(stepId)
    }
    if (isWaitingInput) {
      userInputWaitingSteps.add(stepId)
    } else if (stepIndex !== null) {
      userInputWaitingSteps.delete(stepId)
    }

    if (entryType === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls.filter(isRecord) : []
      lastPlannerHadToolCalls = toolCalls.length > 0
      pendingToolCallsSinceLastPlanner = toolCalls.length
      completedToolStepsSinceLastPlanner = 0
      currentPlannerBackgroundTaskIds.clear()
      if (isInProgressStatus(entryStatus)) {
        stepStates.set(stepId, { status: 'in_progress', toolName: 'planner', kind: 'dynamicToolCall' })
      } else {
        stepStates.delete(stepId)
      }
      continue
    }

    if (entryType === 'USER_INPUT') {
      approvalWaitingSteps.clear()
      userInputWaitingSteps.clear()
      lastPlannerHadToolCalls = false
      pendingToolCallsSinceLastPlanner = 0
      completedToolStepsSinceLastPlanner = 0
      currentPlannerBackgroundTaskIds.clear()
      continue
    }

    if (entryType === 'SYSTEM_MESSAGE') {
      const content = asString(parsed.content)
      if (content) {
        const finished = AGY_BACKGROUND_TASK_FINISHED_RE.exec(content)
        if (finished?.[1]) {
          const bgStepId = resolveBackgroundTaskStepId(finished[1], backgroundTaskSteps)
          if (bgStepId) {
            const existing = stepStates.get(bgStepId)
            const exitCode = finished[2] !== undefined ? Number(finished[2]) : 0
            if (existing) {
              stepStates.set(bgStepId, {
                ...existing,
                status: Number.isSafeInteger(exitCode) && exitCode !== 0 ? 'failed' : 'completed',
              })
            }
            backgroundTaskSteps.delete(finished[1])
            if (currentPlannerBackgroundTaskIds.delete(finished[1])) {
              completedToolStepsSinceLastPlanner += 1
            }
          }
        } else {
          const terminated = AGY_BACKGROUND_TASK_TERMINATED_RE.exec(content)
          if (terminated?.[1]) {
            const bgStepId = resolveBackgroundTaskStepId(terminated[1], backgroundTaskSteps)
            if (bgStepId) {
              const existing = stepStates.get(bgStepId)
              if (existing) {
                stepStates.set(bgStepId, { ...existing, status: 'failed' })
              }
              backgroundTaskSteps.delete(terminated[1])
              if (currentPlannerBackgroundTaskIds.delete(terminated[1])) {
                completedToolStepsSinceLastPlanner += 1
              }
            }
          }
        }
      }
      continue
    }

    if (entryType === 'GENERIC' || entryType === 'TOOL' || entryType === 'TOOL_EXECUTION') {
      const toolName = asString(parsed.tool_name) ?? 'tool'
      const kind = mapAgyTranscriptToolKind(toolName)
      if (isInProgressStatus(entryStatus)) {
        stepStates.set(stepId, { status: 'in_progress', toolName, kind })
        const content = asString(parsed.content)
        const bgMatch = content ? AGY_BACKGROUND_TASK_STARTED_RE.exec(content) : null
        if (bgMatch?.[1]) {
          backgroundTaskSteps.set(bgMatch[1], stepId)
          currentPlannerBackgroundTaskIds.add(bgMatch[1])
        }
      } else if (entryStatus === 'FAILED' || entryStatus === 'ERROR') {
        stepStates.set(stepId, { status: 'failed', toolName, kind })
        completedToolStepsSinceLastPlanner += 1
      } else if (entryStatus === 'DONE' || entryStatus === 'COMPLETED') {
        stepStates.set(stepId, { status: 'completed', toolName, kind })
        completedToolStepsSinceLastPlanner += 1
      } else {
        stepStates.set(stepId, { status: 'unknown', toolName, kind })
      }
    }
  }

  const waitingOnApproval = approvalWaitingSteps.size > 0
  const waitingOnUserInput = userInputWaitingSteps.size > 0

  const unresolvedToolCallIds: string[] = []
  const toolCalls: ToolCallIdentity[] = []
  for (const [toolCallId, info] of stepStates.entries()) {
    toolCalls.push({
      toolCallId,
      toolName: info.toolName,
      kind: info.kind,
      status: info.status,
    })
    if (info.status === 'in_progress' || info.status === 'unknown') {
      unresolvedToolCallIds.push(toolCallId)
    }
  }

  if (lastPlannerHadToolCalls && completedToolStepsSinceLastPlanner < pendingToolCallsSinceLastPlanner) {
    unresolvedToolCallIds.push(
      `planner-pending-tools:${pendingToolCallsSinceLastPlanner - completedToolStepsSinceLastPlanner}`,
    )
  }

  const lastTurnStatus: NonNullable<NativeSessionInspection['lastTurn']>['status'] =
    unresolvedToolCallIds.length > 0 || isInProgressStatus(lastStatus) || lastType === 'USER_INPUT'
      ? 'in_progress'
      : lastStatus === 'FAILED' || lastStatus === 'ERROR'
        ? 'failed'
        : lastStatus === 'CANCELED' || lastStatus === 'INTERRUPTED'
          ? 'interrupted'
          : lastType === 'PLANNER_RESPONSE' && !lastPlannerHadToolCalls && lastStatus === 'DONE'
            ? 'completed'
            : 'unknown'

  return {
    provider: 'agy-cli',
    available: true,
    conversationId,
    sessionExists: true,
    threadStatus: waitingOnApproval || waitingOnUserInput || lastTurnStatus === 'in_progress' ? 'active' : 'idle',
    waitingOnApproval,
    waitingOnUserInput,
    lastTurn: {
      status: lastTurnStatus,
      hasAssistantResponse: lastType === 'PLANNER_RESPONSE' && !lastPlannerHadToolCalls && lastStatus === 'DONE',
      toolCalls,
    },
    unresolvedToolCallIds,
    observedOperationCorrelationIds: [],
  }
}

export const exportAgyNativeSessionState = async ({
  homeDir,
  conversationId,
  fence,
  operationId,
  checkpointStore,
  signal,
}: {
  readonly homeDir: string
  readonly conversationId: string
  readonly fence: DurableWriterFence
  readonly operationId: string
  readonly checkpointStore: SessionCheckpointStore
  readonly signal?: AbortSignal
}): Promise<OpaqueArtifactReference | undefined> => {
  if (!checkpointStore.putStateBlob) return undefined
  signal?.throwIfAborted()
  const cliHome = resolveAgyCliHome(homeDir)
  const files: AgyArchiveEntry[] = []
  let totalRawBytes = 0

  for (const relPath of allowedAgyStateRelativePaths(conversationId)) {
    const fullPath = assertSafeRelativePath(cliHome, conversationId, relPath)
    const info = await lstatOrNull(fullPath)
    if (!info) continue
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `AGY native state entry must be a regular non-symlink file: ${relPath}`,
      )
    }
    const content = await readFile(fullPath, { signal })
    totalRawBytes += content.byteLength
    if (totalRawBytes > MAX_AGY_STATE_RAW_BYTES) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `AGY native state exceeds maximum raw checkpoint size of ${MAX_AGY_STATE_RAW_BYTES} bytes`,
      )
    }
    files.push({
      relPath,
      sha256: computeSha256Hex(content),
      bytes: content.byteLength,
      contentBase64: content.toString('base64'),
    })
  }

  if (files.length === 0) return undefined

  const envelope: AgyStateArchiveEnvelope = {
    format: AGY_STATE_ARCHIVE_FORMAT,
    conversationId,
    files,
  }
  const encodedJson = new TextEncoder().encode(JSON.stringify(envelope))
  let body: Uint8Array = encodedJson
  let contentType = 'application/json'
  if (encodedJson.byteLength > MAX_AGY_STATE_ARCHIVE_BYTES) {
    const compressed = gzipSync(encodedJson)
    if (compressed.byteLength > MAX_AGY_STATE_ARCHIVE_BYTES) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `Compressed AGY native state exceeds ${MAX_AGY_STATE_ARCHIVE_BYTES} bytes`,
      )
    }
    body = compressed
    contentType = 'application/gzip'
  }
  return checkpointStore.putStateBlob(
    {
      fence,
      provider: 'agy-cli',
      conversationId,
      operationId,
      body,
      contentType,
    },
    signal,
  )
}

export const restoreAgyNativeSessionState = async ({
  homeDir,
  conversationId,
  fence,
  stateRef,
  checkpointStore,
  signal,
}: {
  readonly homeDir: string
  readonly conversationId: string
  readonly fence: DurableWriterFence
  readonly stateRef: OpaqueArtifactReference
  readonly checkpointStore: SessionCheckpointStore
  readonly signal?: AbortSignal
}): Promise<{ restoredFiles: string[] }> => {
  signal?.throwIfAborted()
  if (!checkpointStore.getStateBlob) {
    throw new DurableSessionRecoveryError(
      'capability_unavailable',
      'Checkpoint store does not implement getStateBlob to materialize AGY native session state',
    )
  }
  const rawBody = await checkpointStore.getStateBlob({ fence, ref: stateRef }, signal)
  const verifiedBody = verifyArtifactBodyIntegrity(rawBody, stateRef, 'state')
  const isGzip =
    (verifiedBody.byteLength >= 2 && verifiedBody[0] === 0x1f && verifiedBody[1] === 0x8b) ||
    stateRef.contentType === 'application/gzip'
  let decodedBytes = verifiedBody
  if (isGzip) {
    try {
      decodedBytes = gunzipSync(verifiedBody, { maxOutputLength: MAX_AGY_STATE_INFLATED_JSON_BYTES })
    } catch (error) {
      throw new DurableSessionRecoveryError(
        'native_state_corrupted',
        'AGY native state gzip archive could not be decompressed safely',
        { cause: error },
      )
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(decodedBytes))
  } catch (error) {
    throw new DurableSessionRecoveryError('native_state_corrupted', 'AGY native state archive is not valid JSON', {
      cause: error,
    })
  }

  if (
    !isRecord(parsed) ||
    parsed.format !== AGY_STATE_ARCHIVE_FORMAT ||
    parsed.conversationId !== conversationId ||
    !Array.isArray(parsed.files)
  ) {
    throw new DurableSessionRecoveryError(
      'native_state_corrupted',
      'AGY native state archive metadata does not match expected conversation identity',
    )
  }

  const cliHome = resolveAgyCliHome(homeDir)
  const restoredFiles: string[] = []
  for (const entry of parsed.files) {
    if (
      !isRecord(entry) ||
      typeof entry.relPath !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.bytes !== 'number' ||
      typeof entry.contentBase64 !== 'string'
    ) {
      throw new DurableSessionRecoveryError('native_state_corrupted', 'AGY native state archive entry is malformed')
    }
    const targetPath = assertSafeRelativePath(cliHome, conversationId, entry.relPath)
    const content = Buffer.from(entry.contentBase64, 'base64')
    if (content.byteLength !== entry.bytes || computeSha256Hex(content) !== entry.sha256) {
      throw new DurableSessionRecoveryError(
        'state_digest_mismatch',
        `AGY native state file digest mismatch for ${entry.relPath}`,
      )
    }
    const existing = await lstatOrNull(targetPath)
    if (existing?.isSymbolicLink()) {
      throw new DurableSessionRecoveryError(
        'unsafe_checkpoint_payload',
        `Refusing to overwrite symlink at AGY state path ${entry.relPath}`,
      )
    }
    await mkdir(dirname(targetPath), { recursive: true })
    const tmpPath = `${targetPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(tmpPath, content, { flag: 'wx', mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, targetPath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    restoredFiles.push(entry.relPath)
  }

  return { restoredFiles }
}

export type AgyObservedOrchestratorModels = {
  readonly observedPlanner?: string
  readonly observedExecutor?: string
  readonly handoffObserved: boolean
}

const EXECUTION_HANDOFF_MARKER = 'Plan mode is off: this turn runs on the execution model'

export const readAgyObservedOrchestratorModels = async ({
  homeDir,
  conversationId,
  signal,
}: {
  readonly homeDir: string
  readonly conversationId: string
  readonly signal?: AbortSignal
}): Promise<AgyObservedOrchestratorModels | null> => {
  signal?.throwIfAborted()
  if (!isSafeAgyConversationFileId(conversationId)) return null

  const cliHome = resolveAgyCliHome(homeDir)
  const transcriptPath = assertSafeRelativePath(
    cliHome,
    conversationId,
    `brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
  )
  const stat = await lstatOrNull(transcriptPath)
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null

  let rawTranscript: string
  try {
    rawTranscript = await readFile(transcriptPath, { encoding: 'utf8', signal })
  } catch {
    return null
  }

  let observedPlanner: string | undefined
  let observedExecutor: string | undefined
  let handoffObserved = false
  let inExecutionPhase = false
  let sawPlanExitInConversation = false

  for (const rawLine of rawTranscript.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const entryType = asString(parsed.type)
    if (entryType === 'USER_INPUT') {
      inExecutionPhase = false
      continue
    }
    if (entryType === 'SYSTEM_MESSAGE') {
      const content = asString(parsed.content) ?? ''
      if (content.includes(EXECUTION_HANDOFF_MARKER)) {
        inExecutionPhase = true
        sawPlanExitInConversation = true
      }
      continue
    }
    if (entryType !== 'PLANNER_RESPONSE') continue

    const model = asString(parsed.model)?.trim() || undefined
    const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls.filter(isRecord) : []
    const toolNames = toolCalls.map((call) => asString(call.name)).filter((name): name is string => Boolean(name))
    const exitedPlanMode = toolNames.includes('exit_plan_mode')
    const enteredPlanMode = toolNames.includes('enter_plan_mode')

    if (!inExecutionPhase) {
      if (
        sawPlanExitInConversation &&
        !exitedPlanMode &&
        !enteredPlanMode &&
        model &&
        observedPlanner &&
        model !== observedPlanner
      ) {
        observedExecutor ??= model
        handoffObserved = true
        inExecutionPhase = true
        continue
      }
      if (model && (exitedPlanMode || !observedPlanner)) {
        observedPlanner = model
      }
      if (exitedPlanMode) {
        inExecutionPhase = true
        sawPlanExitInConversation = true
      }
    } else {
      if (model) {
        observedExecutor ??= model
        handoffObserved = true
      }
      if (enteredPlanMode) {
        inExecutionPhase = false
      }
    }
  }

  if (!observedPlanner && !observedExecutor) return null
  return {
    ...(observedPlanner ? { observedPlanner } : {}),
    ...(observedExecutor ? { observedExecutor } : {}),
    handoffObserved,
  }
}

export const resolveAgyRecoveryCapabilities = (options?: AgySessionRecoveryOptions) => ({
  ...AGY_CLI_RECOVERY_CAPABILITIES,
  ...options?.capabilitiesOverride,
  provider: 'agy-cli' as const,
})
