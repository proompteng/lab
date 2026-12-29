import type { DownloadPart } from './artifact-transfer'
import { isDownloadPath } from './artifact-path'
import { PlatformRequestError } from '@/lib/platform/http'
import 'server-only'

import {
  codexImageMatchesMediaType,
  isCodexAttachmentPath,
  isWorkspaceImagePath,
  parseCodexGeneratedImagePath,
  MAX_CODEX_IMAGE_BYTES,
  type CodexImageItem,
  type TengriCodexImage,
} from './codex-images'

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { z } from 'zod'
import type {
  AgentArchitecture,
  AgentPhase,
  TengriAction,
  TengriAgent,
  TengriCodexAccount,
  TengriCodexEvent,
  TengriCodexEventKind,
  TengriCodexLogin,
  TengriCodexThread,
  TengriCodexTurn,
  TengriCondition,
  TengriErrorCode,
  TengriFileEntry,
  TengriFileEvent,
  TengriFileEventKind,
  TengriFileSearchResult,
  AppPublication,
  AppPublications,
  TengriPreviewSession,
  TengriTerminalSession,
  TengriTerminalTicket,
} from '@/lib/tengri/types'
import { signTengriMetadata } from './internal-auth'
import type { PlatformIdentity } from '../platform/auth'
import { humanContext } from './authorization'
import {
  lifecycleCommand,
  lifecycleId,
  recoverLifecycleCommand,
  workspaceRemovalComplete,
  type LifecycleIntent,
} from './lifecycle-command'
import type { CommandReceipt } from './generated/proompteng/authz/v1/authz_pb'
import { readTengriBffSecret } from './runtime-secrets'
import { OfzError } from '../platform/ofz'
import { parseCodexModelPage, type TengriCodexOptions } from './codex-models'
import { SpiffeSource, parseSpiffeId, verifySpiffePeer } from './spiffe'
import { tengriPowerSettingsSchema, type TengriPowerSettings } from './schemas'
import { codexHistoryResponse } from './codex-history-stream'
import { codexRunSchema, type TengriCodexRun } from './codex-run'
import { parseCodexThreadPage } from './codex-threads'
import { readCodexHistory, MAX_HISTORY_PAGES, type CodexHistoryPage } from './codex-history'
import { generatedImageContent } from './generated-image-content'
import { CODEX_LOGIN_READ_TIMEOUT_MS, TENGRI_UNARY_TIMEOUT_MS } from './limits'
import { readWorkspaceVersions } from './workspace-versions'

const LIFECYCLE_GRPC_DEADLINE_MS = 310_000
const MAX_GRPC_MESSAGE_BYTES = 16 * 1024 * 1024
const PROTO_RELATIVE_PATH = 'proompteng/runtime/v1/microvm.proto'
const NO_PRESERVED_SCALAR_DEFAULTS = new Set<string>()
const WATCH_FILES_PRESERVED_SCALAR_DEFAULTS = new Set(['afterSequence'])
const POWER_SETTINGS_PRESERVED_SCALAR_DEFAULTS = new Set(['idleTimeoutMinutes'])
const CODEX_PRESERVED_SCALAR_DEFAULTS = new Set(['fastMode'])

type RawRecord = Record<string, unknown>
type RawAgent = RawRecord & {
  versions?: RawRecord | null
  id?: string
  uid?: string
  runtimeEpoch?: string
  policyVersion?: string | number
  displayName?: string
  phase?: string
  architecture?: string
  cpuMillis?: number
  memoryMib?: number
  workspaceGib?: number
  idleTimeoutMinutes?: number
  nodeName?: string
  message?: string
  createdAt?: string
  readyAt?: string
  lastActivityAt?: string
  idleDeadline?: string
  conditions?: RawRecord[]
}

type UnaryMethod = (
  request: RawRecord,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response: unknown) => void,
) => grpc.ClientUnaryCall

type StreamMethod = (
  request: RawRecord,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
) => grpc.ClientReadableStream<RawRecord>

type TengriGrpcClient = grpc.Client & Record<string, UnaryMethod | StreamMethod>
type RuntimeMethodDefinition = {
  path: string
  originalName?: string
  requestSerialize: (request: RawRecord) => Buffer
}
type RuntimeServiceDefinition = Record<string, RuntimeMethodDefinition>
type RuntimeDescriptor = {
  proompteng: {
    runtime: {
      v1: {
        MicroVMControlPlane: grpc.ServiceClientConstructor & { service: RuntimeServiceDefinition }
      }
    }
  }
}

export class TengriUnavailableError extends PlatformRequestError {
  readonly status: number
  readonly code?: TengriErrorCode

  constructor(message: string, status = 503, code?: TengriErrorCode) {
    super(message, status, code)
    this.name = 'TengriUnavailableError'
    this.status = status
    this.code = code
  }
}

export function isTengriControlPlaneConfigured() {
  return Boolean(
    process.env.TENGRI_GRPC_ENDPOINT?.trim() &&
    signingKey() &&
    process.env.SPIFFE_ENDPOINT_SOCKET?.trim() &&
    process.env.SPIFFE_ID?.trim() &&
    process.env.TENGRI_SPIFFE_ID?.trim(),
  )
}

export async function listAgents(identity: PlatformIdentity): Promise<TengriAgent[]> {
  const response = await unary<{ agents?: RawAgent[] }>('listAgents', {}, identity)
  return (response.agents ?? []).map(normalizeAgent)
}

export async function createAgent(
  identity: PlatformIdentity,
  displayName: string,
  operationId: string,
  signal?: AbortSignal,
) {
  const deadline = Date.now() + LIFECYCLE_GRPC_DEADLINE_MS
  if (signal?.aborted) throw abortedRequestError()
  const intent: LifecycleIntent = { operationId, action: 'create', displayName }
  try {
    await lifecycleCommand(identity, intent, 'reserve', {
      case: 'reserveWorkspace',
      value: { reservationId: operationId, homeBytes: BigInt(34359738368) },
    })
  } catch (error) {
    if (error instanceof OfzError && error.status === 429) {
      throw new TengriUnavailableError(
        'Workspace capacity is full for this account or the platform. Delete an unused workspace or ask an administrator to adjust your quota, then retry.',
        429,
        'capacity_full',
      )
    }
    throw error
  }
  if (signal?.aborted) throw abortedRequestError()
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new TengriUnavailableError(
      'The workspace transition is still pending. Retry to recover its current state.',
      504,
    )
  }
  const agent = normalizeAgent(
    await unary<RawAgent>(
      'createAgent',
      { displayName, reservationId: operationId },
      identity,
      Math.min(TENGRI_UNARY_TIMEOUT_MS, remaining),
      signal,
    ),
  )
  return setRuntime(identity, agent.id, agent.uid, intent, true, signal, deadline)
}

export async function connectorAgent(
  identity: PlatformIdentity,
  agentId: string,
  action: 'identity' | 'configure' | 'remove',
  configuration: Record<string, unknown> = {},
) {
  const response = await unary<{ rawJson: string }>(
    'connectorAgent',
    { agentId, action, rawJson: JSON.stringify(configuration) },
    identity,
  )
  return JSON.parse(response.rawJson) as unknown
}

export async function getAgent(
  identity: PlatformIdentity,
  id: string,
  signal?: AbortSignal,
  deadlineMs = TENGRI_UNARY_TIMEOUT_MS,
) {
  return normalizeAgent(await unary<RawAgent>('getAgent', { id }, identity, deadlineMs, signal))
}

export async function getWorkspaceVersions(identity: PlatformIdentity, id: string, uid: string, signal: AbortSignal) {
  const agent = await unary<RawAgent>('getAgent', { id }, identity, 5000, signal)
  if (agent.id !== id || agent.uid !== uid) throw new TengriUnavailableError('The workspace has changed.', 409)
  return readWorkspaceVersions(process.env.APP_SOURCE_REVISION, agent.versions, agent.runtimeEpoch)
}

export async function sleepAgent(
  identity: PlatformIdentity,
  id: string,
  workspaceUid: string,
  operationId: string,
  signal?: AbortSignal,
) {
  return setRuntime(
    identity,
    id,
    workspaceUid,
    { operationId, action: 'sleep', agentId: id, workspaceUid },
    false,
    signal,
  )
}

export async function resumeAgent(
  identity: PlatformIdentity,
  id: string,
  workspaceUid: string,
  operationId: string,
  signal?: AbortSignal,
) {
  return setRuntime(
    identity,
    id,
    workspaceUid,
    { operationId, action: 'resume', agentId: id, workspaceUid },
    true,
    signal,
  )
}

async function setRuntime(
  identity: PlatformIdentity,
  id: string,
  workspaceUid: string,
  intent: LifecycleIntent,
  running: boolean,
  signal?: AbortSignal,
  deadline = Date.now() + LIFECYCLE_GRPC_DEADLINE_MS,
) {
  if (signal?.aborted) throw abortedRequestError()
  const phase = running ? 'resume' : 'sleep'
  let receipt = await recoverLifecycleCommand(identity, intent, phase, workspaceUid)
  if (!receipt) {
    if (signal?.aborted) throw abortedRequestError()
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new TengriUnavailableError(
        'The workspace transition is still pending. Retry to recover its current state.',
        504,
      )
    }
    const agent = await getAgent(identity, id, signal, Math.min(TENGRI_UNARY_TIMEOUT_MS, remaining))
    if (agent.uid !== workspaceUid)
      throw new TengriUnavailableError('The workspace was replaced. Refresh before continuing.', 409)
    const epoch = running
      ? agent.phase === 'ready' && agent.runtimeEpoch
        ? agent.runtimeEpoch
        : lifecycleId(identity, intent.operationId, 'running-epoch')
      : agent.runtimeEpoch || lifecycleId(identity, intent.operationId, 'never-started')
    receipt = await lifecycleCommand(
      identity,
      intent,
      phase,
      {
        case: 'setWorkspaceRuntime',
        value: { workspaceUid, running, runtimeEpoch: epoch },
      },
      workspaceUid,
      agent.runtimeEpoch,
    )
  }
  if (
    !receipt.runtimeIntent ||
    receipt.runtimeIntent.workspaceUid !== workspaceUid ||
    receipt.runtimeIntent.running !== running ||
    !z.uuid().safeParse(receipt.runtimeIntent.runtimeEpoch).success
  ) {
    throw new TengriUnavailableError('Ofz returned an invalid workspace transition receipt.', 503)
  }
  return waitForAgent(identity, id, receipt, deadline, signal)
}

async function waitForAgent(
  identity: PlatformIdentity,
  id: string,
  receipt: CommandReceipt,
  deadline: number,
  signal?: AbortSignal,
) {
  do {
    if (signal?.aborted) throw abortedRequestError()
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const agent = await getAgent(identity, id, signal, Math.min(TENGRI_UNARY_TIMEOUT_MS, remaining))
    const intent = receipt.runtimeIntent!
    if (agent.uid !== intent.workspaceUid)
      throw new TengriUnavailableError('The workspace was replaced. Refresh before continuing.', 409)
    const version = BigInt(agent.policyVersion)
    if (agent.phase === 'failed' && version >= receipt.version)
      throw new TengriUnavailableError('The workspace lifecycle failed. Retry to recover its current state.', 503)
    if (version >= receipt.version && (agent.phase === 'ready' || agent.phase === 'sleeping')) {
      if (agent.runtimeEpoch === intent.runtimeEpoch && agent.phase === (intent.running ? 'ready' : 'sleeping'))
        return agent
      if (version > receipt.version)
        throw new TengriUnavailableError(
          'A newer workspace transition replaced this request. Refresh before continuing.',
          409,
          'lifecycle_superseded',
        )
    }
    const sleepMs = Math.min(250, Math.max(0, deadline - Date.now()))
    if (sleepMs <= 0) break
    await abortableDelay(sleepMs, signal)
  } while (Date.now() < deadline)
  throw new TengriUnavailableError(
    'The workspace transition is still pending. Retry to recover its current state.',
    504,
  )
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortedRequestError())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortedRequestError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function updatePowerSettings(identity: PlatformIdentity, id: string, power: TengriPowerSettings) {
  return normalizeAgent(
    await unary<RawAgent>(
      'updatePowerSettings',
      {
        id,
        idleTimeoutMinutes: power.idleTimeoutMinutes,
      },
      identity,
      TENGRI_UNARY_TIMEOUT_MS,
      undefined,
      POWER_SETTINGS_PRESERVED_SCALAR_DEFAULTS,
    ),
  )
}

export async function deleteAgent(identity: PlatformIdentity, id: string, workspaceUid: string, operationId: string) {
  const intent: LifecycleIntent = { operationId, action: 'delete', agentId: id, workspaceUid }
  const command = { case: 'removeWorkspace' as const, value: { workspaceUid } }
  if (!(await recoverLifecycleCommand(identity, intent, 'remove', workspaceUid))) {
    const agent = await setRuntime(identity, id, workspaceUid, intent, false)
    if (agent.phase !== 'sleeping')
      throw new TengriUnavailableError('Another request resumed the workspace. Refresh before deleting.', 409)
    await lifecycleCommand(identity, intent, 'remove', command, workspaceUid, agent.runtimeEpoch)
  }
  const deadline = Date.now() + LIFECYCLE_GRPC_DEADLINE_MS
  do {
    if (await workspaceRemovalComplete(identity, intent)) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  } while (Date.now() < deadline)
  throw new TengriUnavailableError('Workspace cleanup is still pending. Retry to recover its current state.', 504)
}

export async function statFile(identity: PlatformIdentity, agentId: string, filePath: string, signal?: AbortSignal) {
  return normalizeFileEntry(
    await unary<RawRecord>('statFile', { agentId, path: filePath }, identity, TENGRI_UNARY_TIMEOUT_MS, signal),
  )
}

export async function listFiles(identity: PlatformIdentity, agentId: string, filePath: string) {
  const response = await unary<{ path?: string; entries?: RawRecord[] }>(
    'listFiles',
    { agentId, path: filePath },
    identity,
  )
  return { path: stringValue(response.path, '/'), entries: (response.entries ?? []).map(normalizeFileEntry) }
}

export async function readFile(identity: PlatformIdentity, agentId: string, filePath: string) {
  const { content, ...response } = await readFileBytes(identity, agentId, filePath)
  return { ...response, content: decodeUtf8File(content) }
}

export async function readCodexAttachment(identity: PlatformIdentity, agentId: string, filePath: string) {
  if (!isCodexAttachmentPath(filePath)) throw new TengriUnavailableError('Invalid attachment path', 400)
  return readWorkspaceImage(identity, agentId, filePath)
}

export async function readWorkspaceImage(identity: PlatformIdentity, agentId: string, filePath: string) {
  if (!isWorkspaceImagePath(filePath)) throw new TengriUnavailableError('Invalid image path', 400)
  const result = await readFileBytes(identity, agentId, filePath)
  const lowerPath = filePath.toLowerCase()
  const mediaType = lowerPath.endsWith('.png') ? 'image/png' : lowerPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
  if (result.content.length > MAX_CODEX_IMAGE_BYTES || !codexImageMatchesMediaType(mediaType, result.content)) {
    throw new TengriUnavailableError('Invalid image attachment', 415)
  }
  return { content: result.content, mediaType }
}

export async function readCodexGeneratedImage(
  identity: PlatformIdentity,
  agentId: string,
  path: string,
  signal: AbortSignal,
  imageItem?: CodexImageItem,
) {
  const image = parseCodexGeneratedImagePath(path)
  if (!image) throw new TengriUnavailableError('Invalid generated image path', 400)
  const seen = new Set<string>()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
  let cursor: string | undefined
  do {
    deadline.throwIfAborted()
    const response = await resumeCodexThread(identity, agentId, image.threadId, deadline, cursor, imageItem)
    const history = await readCodexHistory(
      response,
      image.threadId,
      deadline,
      (record) =>
        new TengriUnavailableError(
          'Generated image history is unavailable',
          record.status === 401 || record.status === 403 ? record.status : 502,
        ),
    )
    try {
      const result = generatedImageContent(history.rawJson, image.path, imageItem)
      if (result) return result
    } catch {
      throw new TengriUnavailableError('Invalid generated image', 415)
    }
    cursor = imageItem ? undefined : history.olderCursor
    if (cursor) {
      if (seen.has(cursor) || seen.size + 1 >= MAX_HISTORY_PAGES)
        throw new TengriUnavailableError('Generated image history is unavailable', 502)
      seen.add(cursor)
    }
  } while (cursor)
  throw new TengriUnavailableError('Generated image could not be found', 404)
}

async function readFileBytes(identity: PlatformIdentity, agentId: string, filePath: string) {
  const response = await unary<{ path?: string; content?: Uint8Array; contentType?: string; revision?: string }>(
    'readFile',
    { agentId, path: filePath },
    identity,
  )
  const content = response.content ?? new Uint8Array()
  const revision = stringValue(response.revision)
  if (revision && revision !== createHash('sha256').update(content).digest('hex')) {
    throw new TengriUnavailableError('The file revision could not be verified. Reopen the file before editing.')
  }
  return {
    path: stringValue(response.path, filePath),
    content,
    contentType: stringValue(response.contentType, 'application/octet-stream'),
    revision,
  }
}

export async function readDownload(
  identity: PlatformIdentity,
  agentId: string,
  filePath: string,
  part: DownloadPart,
  signal: AbortSignal,
) {
  if (!isDownloadPath(filePath)) throw new TengriUnavailableError('Choose a file in Downloads.', 400)
  const response = await unary<{
    path?: string
    content?: Uint8Array
    revision?: string
    download?: { offset?: number; size?: number; version?: string }
  }>(
    'readFile',
    { agentId, path: filePath, download: canonicalizeProto3Request({ ...part }) },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  const content = response.content ?? new Uint8Array()
  const info = response.download
  if (!info) throw new TengriUnavailableError('Resume the workspace with the latest guest to download files.', 409)
  const size = Number(info.size ?? 0)
  const version = info.version ?? ''
  if (
    response.path !== filePath ||
    Number(info.offset ?? 0) !== part.offset ||
    !Number.isSafeInteger(size) ||
    size < part.offset ||
    !/^[0-9a-f]{64}$/.test(version) ||
    (part.version && part.version !== version) ||
    content.length !== Math.min(part.length, size - part.offset) ||
    response.revision !== createHash('sha256').update(content).digest('hex')
  ) {
    throw new TengriUnavailableError('The download could not be verified. Try again.', 409)
  }
  return { content, version, size }
}

export async function writeFile(
  identity: PlatformIdentity,
  agentId: string,
  filePath: string,
  content: string,
  expectedRevision: string,
  signal?: AbortSignal,
) {
  if (!/^(?:[a-f0-9]{64}|missing)$/.test(expectedRevision)) {
    throw new TengriUnavailableError('A base file revision is required before saving', 400)
  }
  const bytes = Buffer.from(content)
  const response = await unary<{ path?: string; size?: number; revision?: string }>(
    'writeFile',
    { agentId, path: filePath, content: bytes, expectedRevision },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  if (response.revision !== createHash('sha256').update(bytes).digest('hex')) {
    throw new TengriUnavailableError('The save could not be confirmed. Reopen the file to check its contents.')
  }
  return { path: stringValue(response.path, filePath), size: numberValue(response.size), revision: response.revision }
}

export async function createDirectory(identity: PlatformIdentity, agentId: string, filePath: string) {
  return normalizeFileEntry(await unary<RawRecord>('createDirectory', { agentId, path: filePath }, identity))
}

export async function moveFile(
  identity: PlatformIdentity,
  agentId: string,
  sourcePath: string,
  destinationPath: string,
) {
  return normalizeFileEntry(await unary<RawRecord>('moveFile', { agentId, sourcePath, destinationPath }, identity))
}

export async function deleteFile(identity: PlatformIdentity, agentId: string, filePath: string, recursive: boolean) {
  await unary('deleteFile', { agentId, path: filePath, recursive }, identity)
}

export async function searchFiles(identity: PlatformIdentity, agentId: string, filePath: string, query: string) {
  const response = await unary<{ entries?: RawRecord[]; truncated?: boolean }>(
    'searchFiles',
    { agentId, path: filePath, query, limit: 100 },
    identity,
  )
  return {
    entries: (response.entries ?? []).map(normalizeFileEntry),
    truncated: response.truncated === true,
  } satisfies TengriFileSearchResult
}

export async function watchFiles(
  identity: PlatformIdentity,
  agentId: string,
  filePath: string,
  afterSequence?: number,
) {
  const request: RawRecord = { agentId, path: filePath }
  if (afterSequence !== undefined) request.afterSequence = afterSequence
  return stream('watchFiles', request, identity, WATCH_FILES_PRESERVED_SCALAR_DEFAULTS)
}

export function normalizeFileEvent(event: RawRecord): TengriFileEvent {
  const entry = event.entry && typeof event.entry === 'object' ? normalizeFileEntry(event.entry as RawRecord) : null
  return {
    sequence: numberValue(event.sequence),
    kind: normalizeFileEventKind(stringValue(event.kind)),
    path: stringValue(event.path),
    previousPath: stringValue(event.previousPath),
    entry,
  }
}

export async function listTerminals(identity: PlatformIdentity, agentId: string) {
  const response = await unary<{ sessions?: RawRecord[] }>('listTerminals', { agentId }, identity)
  return (response.sessions ?? []).map(normalizeTerminal)
}

export async function createTerminal(
  identity: PlatformIdentity,
  agentId: string,
  creationId: string,
  cwd: string,
  columns: number,
  rows: number,
  signal?: AbortSignal,
) {
  return normalizeTerminal(
    await unary<RawRecord>(
      'createTerminal',
      { agentId, creationId, cwd, columns, rows },
      identity,
      TENGRI_UNARY_TIMEOUT_MS,
      signal,
    ),
  )
}

export async function terminateTerminal(
  identity: PlatformIdentity,
  agentId: string,
  terminalId: string,
  signal?: AbortSignal,
) {
  await unary('terminateTerminal', { agentId, terminalId }, identity, TENGRI_UNARY_TIMEOUT_MS, signal)
}

export async function issueTerminalTicket(
  identity: PlatformIdentity,
  agentId: string,
  terminalId: string,
  signal?: AbortSignal,
): Promise<TengriTerminalTicket> {
  const response = await unary<RawRecord>(
    'issueTerminalTicket',
    { agentId, terminalId },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  return {
    websocketUrl: stringValue(response.websocketUrl),
    ticket: stringValue(response.ticket),
    expiresAt: stringValue(response.expiresAt),
  }
}

export async function getCodexAccount(
  identity: PlatformIdentity,
  agentId: string,
  signal?: AbortSignal,
): Promise<TengriCodexAccount> {
  const response = await unary<RawRecord>('getCodexAccount', { agentId }, identity, CODEX_LOGIN_READ_TIMEOUT_MS, signal)
  return {
    authenticated: Boolean(response.authenticated),
    email: stringValue(response.email),
    plan: stringValue(response.plan),
  }
}

export async function getCodexLogin(
  identity: PlatformIdentity,
  agentId: string,
  signal?: AbortSignal,
): Promise<TengriCodexLogin | null> {
  try {
    const response = await unary<RawRecord>('getCodexLogin', { agentId }, identity, CODEX_LOGIN_READ_TIMEOUT_MS, signal)
    return normalizeCodexLogin(response)
  } catch (error) {
    if (error instanceof TengriUnavailableError && error.status === 404) return null
    throw error
  }
}

export async function startCodexLogin(identity: PlatformIdentity, agentId: string): Promise<TengriCodexLogin> {
  const response = await unary<RawRecord>('startCodexLogin', { agentId }, identity)
  return normalizeCodexLogin(response)
}

function normalizeCodexLogin(response: RawRecord): TengriCodexLogin {
  return {
    loginId: stringValue(response.loginId),
    verificationUrl: stringValue(response.verificationUrl),
    userCode: stringValue(response.userCode),
    expiresAt: stringValue(response.expiresAt),
  }
}

export async function listCodexModels(
  identity: PlatformIdentity,
  agentId: string,
  cursor?: string,
  signal?: AbortSignal,
) {
  const response = await unary<RawRecord>(
    'listCodexModels',
    { agentId, cursor },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  try {
    return parseCodexModelPage(stringValue(response.rawJson))
  } catch {
    throw new TengriUnavailableError('The guest returned an invalid Codex model catalog', 502, 'model_catalog_invalid')
  }
}

export async function listCodexThreads(
  identity: PlatformIdentity,
  agentId: string,
  archived: boolean,
  cursor?: string,
  signal?: AbortSignal,
) {
  const response = await unary<RawRecord>(
    'listCodexThreads',
    { agentId, archived, cursor },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  try {
    return parseCodexThreadPage(stringValue(response.rawJson))
  } catch {
    throw new TengriUnavailableError('The agent returned an invalid chat index', 502, 'chat_index_invalid')
  }
}

export async function setCodexThreadArchived(
  identity: PlatformIdentity,
  agentId: string,
  threadId: string,
  archived: boolean,
) {
  await unary('setCodexThreadArchived', { agentId, threadId, archived }, identity)
}

export async function createCodexThread(
  identity: PlatformIdentity,
  agentId: string,
  options: TengriCodexOptions = {},
): Promise<TengriCodexThread> {
  const response = await unary<RawRecord>(
    'createCodexThread',
    { agentId, ...options },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    undefined,
    CODEX_PRESERVED_SCALAR_DEFAULTS,
  )
  return normalizeCodexThread(response)
}

export async function resumeCodexThread(
  identity: PlatformIdentity,
  agentId: string,
  threadId: string,
  signal: AbortSignal = new AbortController().signal,
  cursor?: string,
  imageItem?: CodexImageItem,
) {
  const source = await stream(
    'resumeCodexThread',
    { agentId, threadId, cursor, imageItem },
    identity,
    NO_PRESERVED_SCALAR_DEFAULTS,
    TENGRI_UNARY_TIMEOUT_MS,
  )
  return codexHistoryResponse(source, signal, normalizeCodexHistoryPage, (error) => {
    if (error instanceof TengriUnavailableError)
      return new TengriUnavailableError(error.message, 502, 'conversation_history_invalid')
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number') {
      return mapGrpcError(error as grpc.ServiceError, 'resumeCodexThread')
    }
    return new TengriUnavailableError(
      'Codex conversation recovery returned invalid history',
      502,
      'conversation_history_invalid',
    )
  })
}

function normalizeCodexHistoryPage(response: RawRecord): CodexHistoryPage {
  let part: CodexHistoryPage['part']
  switch (response.part) {
    case 'CODEX_HISTORY_PART_THREAD':
      part = 'thread'
      break
    case 'CODEX_HISTORY_PART_ITEMS':
      part = 'items'
      break
    case 'CODEX_HISTORY_PART_TURNS':
      part = 'turns'
      break
    default:
      throw new TengriUnavailableError('Codex conversation recovery returned invalid history')
  }
  if (typeof response.rawJson !== 'string' || !response.rawJson) {
    throw new TengriUnavailableError('Codex conversation recovery returned invalid history')
  }
  return { type: 'page', part, rawJson: response.rawJson, eventSequence: sequenceValue(response.eventSequence) }
}

function normalizeCodexThread(response: RawRecord): TengriCodexThread {
  const eventSequence = sequenceValue(response.eventSequence)
  const itemCursors: Array<[string, number]> = []
  if (response.itemEventSequences !== undefined && response.itemEventSequences !== null) {
    if (typeof response.itemEventSequences !== 'object' || Array.isArray(response.itemEventSequences)) {
      throw new TengriUnavailableError('Tengri control plane returned invalid Codex item cursors')
    }
    for (const [id, value] of Object.entries(response.itemEventSequences)) {
      const sequence = sequenceValue(value)
      if (sequence < eventSequence) {
        throw new TengriUnavailableError('Tengri control plane returned an outdated Codex item cursor')
      }
      itemCursors.push([id, sequence])
    }
  }
  return {
    id: stringValue(response.id),
    rawJson: stringValue(response.rawJson),
    eventSequence,
    itemEventSequences: Object.fromEntries(itemCursors),
  }
}

export async function sendCodexTurn(
  identity: PlatformIdentity,
  agentId: string,
  threadId: string,
  operationId: string,
  text: string,
  options: TengriCodexOptions = {},
  images: readonly TengriCodexImage[] = [],
) {
  return normalizeRun(
    await unary<RawRecord>(
      'sendCodexInput',
      {
        agentId,
        threadId,
        operationId,
        text,
        ...options,
        images: images.map((image) => ({ mediaType: image.mediaType, content: Buffer.from(image.data, 'base64') })),
      },
      identity,
      TENGRI_UNARY_TIMEOUT_MS,
      undefined,
      CODEX_PRESERVED_SCALAR_DEFAULTS,
    ),
  )
}

export async function getActiveCodexRuns(
  identity: PlatformIdentity,
  agentId: string,
  threadId?: string,
  signal?: AbortSignal,
) {
  const result = await unary<RawRecord>(
    'getActiveCodexRuns',
    { id: agentId, threadId },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  if (!Array.isArray(result.runs)) throw new TengriUnavailableError('Invalid active run list')
  const runs = result.runs.map(normalizeRun)
  if (runs.some((run) => run.agentId !== agentId || (threadId !== undefined && run.threadId !== threadId)))
    throw new TengriUnavailableError('Invalid active run scope')
  return runs
}

export async function getCodexRun(identity: PlatformIdentity, agentId: string, runId: string, signal?: AbortSignal) {
  return normalizeRun(
    await unary<RawRecord>('getCodexRun', { agentId, runId }, identity, TENGRI_UNARY_TIMEOUT_MS, signal),
  )
}

function normalizeRun(value: RawRecord): TengriCodexRun {
  if (typeof value.stateJson !== 'string') throw new TengriUnavailableError('Invalid durable run state')
  let state: unknown
  try {
    state = JSON.parse(value.stateJson)
  } catch {
    throw new TengriUnavailableError('Invalid durable run state')
  }
  const parsed = codexRunSchema.safeParse({
    runId: value.runId,
    agentId: value.agentId,
    threadId: value.threadId,
    state,
  })
  if (!parsed.success) throw new TengriUnavailableError('Invalid durable run state')
  return parsed.data
}

export async function steerCodexTurn(
  identity: PlatformIdentity,
  agentId: string,
  threadId: string,
  turnId: string,
  operationId: string,
  runId: string,
  text: string,
  images: readonly TengriCodexImage[] = [],
) {
  return normalizeTurn(
    await unary<RawRecord>(
      'steerCodexInput',
      {
        runId,
        agentId,
        threadId,
        turnId,
        operationId,
        text,
        images: images.map((image) => ({ mediaType: image.mediaType, content: Buffer.from(image.data, 'base64') })),
      },
      identity,
    ),
  )
}

export async function recoverCodexRun(identity: PlatformIdentity, agentId: string, runId: string, operationId: string) {
  await unary('recoverCodexRun', { agentId, runId, operationId }, identity)
}

export async function interruptCodexTurn(
  identity: PlatformIdentity,
  agentId: string,
  runId: string,
  operationId: string,
) {
  await unary('interruptCodexTurn', { agentId, runId, operationId }, identity)
}

export async function answerCodexQuestions(
  identity: PlatformIdentity,
  agentId: string,
  approvalId: string,
  runId: string,
  operationId: string,
  response: import('./codex-input').TengriCodexInputResponse,
) {
  const { codexInputResponseSchema } = await import('./codex-input')
  const validated = codexInputResponseSchema.parse(response)
  await unary<RawRecord>(
    'resolveCodexApproval',
    { agentId, approvalId, runId, operationId, responseJson: Buffer.from(JSON.stringify(validated)) },
    identity,
    130_000,
  )
}

export async function resolveCodexApproval(
  identity: PlatformIdentity,
  agentId: string,
  approvalId: string,
  runId: string,
  operationId: string,
  decision:
    | 'approve-once'
    | 'approve-session'
    | 'approve-exec-policy-amendment'
    | 'approve-network-policy-amendment'
    | 'deny',
) {
  const wireDecision = {
    'approve-once': 'CODEX_APPROVAL_DECISION_APPROVE_ONCE',
    'approve-session': 'CODEX_APPROVAL_DECISION_APPROVE_SESSION',
    'approve-exec-policy-amendment': 'CODEX_APPROVAL_DECISION_APPROVE_EXEC_POLICY_AMENDMENT',
    'approve-network-policy-amendment': 'CODEX_APPROVAL_DECISION_APPROVE_NETWORK_POLICY_AMENDMENT',
    deny: 'CODEX_APPROVAL_DECISION_DENY',
  }[decision]
  await unary('resolveCodexApproval', { agentId, approvalId, runId, operationId, decision: wireDecision }, identity)
}

export async function getAppPublications(
  identity: PlatformIdentity,
  { agentId, preview, saved }: Extract<TengriAction, { action: 'get-app-publications' }>,
  signal: AbortSignal,
): Promise<AppPublications> {
  const result = await unary<AppPublications>(
    'getAppPublications',
    { agentId, ...preview, saved },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  return { prepared: result.prepared ?? null, published: result.published ?? [], saved: result.saved ?? undefined }
}

export async function publishApp(
  identity: PlatformIdentity,
  { agentId, registrationId, port, revision, expectedVersion }: Extract<TengriAction, { action: 'publish-app' }>,
  signal: AbortSignal,
) {
  return unary<AppPublication>(
    'publishApp',
    { agentId, registrationId, port, revision, expectedVersion },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
}

export async function unpublishApp(
  identity: PlatformIdentity,
  { agentId, appKey, expectedVersion }: Extract<TengriAction, { action: 'unpublish-app' }>,
  signal: AbortSignal,
) {
  await unary('unpublishApp', { agentId, appKey, expectedVersion }, identity, TENGRI_UNARY_TIMEOUT_MS, signal)
}

export async function findPreviewApps(
  identity: PlatformIdentity,
  { agentId, registrationId, includeDevServers }: Extract<TengriAction, { action: 'find-preview-apps' }>,
  signal: AbortSignal,
) {
  const result = await unary<{ ports: number[]; snapshot: string; path: string; registrationId: string }>(
    'findPreviewApps',
    { agentId, registrationId, includeDevServers },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  return {
    ports: result.ports ?? [],
    snapshot: result.snapshot ?? '',
    path: result.path || '/',
    registrationId: result.registrationId || '',
  }
}

export async function issuePreviewSession(
  identity: PlatformIdentity,
  { agentId, port, path, fragment, windowId, renewal }: Extract<TengriAction, { action: 'preview-session' }>,
  signal: AbortSignal,
): Promise<TengriPreviewSession> {
  const response = await unary<RawRecord>(
    'issuePreviewSession',
    { agentId, port, path, fragment, windowId, renewal },
    identity,
    TENGRI_UNARY_TIMEOUT_MS,
    signal,
  )
  return {
    id: stringValue(response.id),
    launchUrl: stringValue(response.launchUrl),
    expiresAt: stringValue(response.expiresAt),
    previewOrigin: stringValue(response.previewOrigin),
  }
}

export async function issueEditorSession(
  identity: PlatformIdentity,
  agentId: string,
  windowId: string,
  renewal: boolean,
  signal: AbortSignal,
): Promise<TengriPreviewSession> {
  const response = await unary<RawRecord>(
    'issueEditorSession',
    { agentId, windowId, renewal },
    identity,
    400_000,
    signal,
  )
  return {
    id: stringValue(response.id),
    launchUrl: stringValue(response.launchUrl),
    expiresAt: stringValue(response.expiresAt),
    previewOrigin: stringValue(response.previewOrigin),
  }
}

export async function revokeDesktopPreviews(identity: PlatformIdentity) {
  await unary('revokeEditorSessions', {}, identity)
}

export async function issueBrowserSession(
  identity: PlatformIdentity,
  agentId: string,
  windowId: string,
  renewal: boolean,
  signal: AbortSignal,
): Promise<TengriPreviewSession> {
  const response = await unary<RawRecord>(
    'issueBrowserSession',
    { agentId, windowId, renewal },
    identity,
    400_000,
    signal,
  )
  return {
    id: stringValue(response.id),
    launchUrl: stringValue(response.launchUrl),
    expiresAt: stringValue(response.expiresAt),
    previewOrigin: stringValue(response.previewOrigin),
  }
}

export async function revokePreviewSession(
  identity: PlatformIdentity,
  agentId: string,
  sessionId: string,
  revocationToken: string,
) {
  await unary('revokePreviewSession', { agentId, sessionId, revocationToken }, identity)
}

export async function watchCodexEvents(identity: PlatformIdentity, agentId: string, afterSequence: number) {
  return stream('watchCodexEvents', { agentId, afterSequence }, identity)
}

export function normalizeCodexEvent(event: RawRecord): TengriCodexEvent {
  return {
    sequence: numberValue(event.sequence),
    kind: normalizeCodexEventKind(stringValue(event.kind)),
    method: stringValue(event.method),
    threadId: stringValue(event.threadId),
    turnId: stringValue(event.turnId),
    itemId: stringValue(event.itemId),
    text: stringValue(event.text),
    approvalId: stringValue(event.approvalId),
    rawJson: stringValue(event.rawJson),
  }
}

async function unary<Response = RawRecord>(
  methodName: string,
  request: RawRecord,
  identity: PlatformIdentity,
  deadlineMs = TENGRI_UNARY_TIMEOUT_MS,
  signal?: AbortSignal,
  preservedScalarDefaults: ReadonlySet<string> = NO_PRESERVED_SCALAR_DEFAULTS,
): Promise<Response> {
  const client = await getClient()
  const method = client[methodName] as UnaryMethod
  if (typeof method !== 'function') throw new TengriUnavailableError(`Tengri method ${methodName} is unavailable`)
  const canonicalRequest = canonicalizeProto3Request(request, preservedScalarDefaults)
  const signedMetadata = await metadata(client, identity, methodName, canonicalRequest, signal)
  return invokeUnary<Response>(client, methodName, canonicalRequest, signedMetadata, deadlineMs, signal)
}

function invokeUnary<Response>(
  client: TengriGrpcClient,
  methodName: string,
  request: RawRecord,
  metadata: grpc.Metadata,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const method = client[methodName] as UnaryMethod
  if (typeof method !== 'function') throw new TengriUnavailableError(`Tengri method ${methodName} is unavailable`)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedRequestError())
      return
    }
    let settled = false
    let call: grpc.ClientUnaryCall | null = null
    const onAbort = () => {
      if (settled) return
      settled = true
      call?.cancel()
      reject(abortedRequestError())
    }
    call = method.call(client, request, metadata, callOptions(deadlineMs), (error, response) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(mapGrpcError(error, methodName))
      else resolve(response as Response)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

function abortedRequestError() {
  const error = new Error('Tengri request was canceled')
  error.name = 'AbortError'
  return error
}

async function stream(
  methodName: string,
  request: RawRecord,
  identity: PlatformIdentity,
  preservedScalarDefaults: ReadonlySet<string> = NO_PRESERVED_SCALAR_DEFAULTS,
  deadlineMs = 0,
) {
  const client = await getClient()
  const method = client[methodName] as StreamMethod
  if (typeof method !== 'function') throw new TengriUnavailableError(`Tengri method ${methodName} is unavailable`)
  const canonicalRequest = canonicalizeProto3Request(request, preservedScalarDefaults)
  return method.call(
    client,
    canonicalRequest,
    await metadata(client, identity, methodName, canonicalRequest),
    callOptions(deadlineMs),
  )
}

function canonicalizeProto3Request(
  request: RawRecord,
  preservedScalarDefaults: ReadonlySet<string> = NO_PRESERVED_SCALAR_DEFAULTS,
) {
  return Object.fromEntries(
    Object.entries(request).filter(([key, value]) => preservedScalarDefaults.has(key) || !isProto3ScalarDefault(value)),
  )
}

function isProto3ScalarDefault(value: unknown) {
  return (
    value === undefined ||
    value === null ||
    value === '' ||
    value === false ||
    value === 0 ||
    (Array.isArray(value) && value.length === 0) ||
    (ArrayBuffer.isView(value) && value.byteLength === 0)
  )
}

async function getClient(): Promise<TengriGrpcClient> {
  const globalState = globalThis as typeof globalThis & {
    tengriGrpcClient?: TengriGrpcClient
    tengriGrpcService?: RuntimeServiceDefinition
    tengriSpiffeSource?: SpiffeSource
    tengriSpiffeConfiguration?: string
    tengriSpiffeFingerprint?: string
  }
  const target = process.env.TENGRI_GRPC_ENDPOINT?.trim()
  const endpoint = process.env.SPIFFE_ENDPOINT_SOCKET?.trim()
  const ownId = process.env.SPIFFE_ID?.trim()
  const peerId = process.env.TENGRI_SPIFFE_ID?.trim()
  if (!target || !endpoint || !ownId || !peerId || !signingKey()) {
    throw new TengriUnavailableError('Tengri workload identity is not configured')
  }
  parseSpiffeId(ownId)
  parseSpiffeId(peerId)
  const configuration = JSON.stringify([target, endpoint, ownId, peerId])
  if (!globalState.tengriSpiffeSource || globalState.tengriSpiffeConfiguration !== configuration) {
    globalState.tengriGrpcClient?.close()
    globalState.tengriGrpcClient = undefined
    globalState.tengriSpiffeSource?.close()
    globalState.tengriSpiffeSource = new SpiffeSource({
      endpoint,
      spiffeId: ownId,
      protoPath:
        process.env.SPIFFE_WORKLOAD_API_PROTO_PATH?.trim() ??
        path.resolve(path.dirname(resolveProtoPath()), '../../../spiffe/workloadapi.proto'),
    })
    globalState.tengriSpiffeConfiguration = configuration
  }
  let material
  try {
    material = await globalState.tengriSpiffeSource.material()
  } catch {
    throw new TengriUnavailableError('Tengri workload identity is unavailable')
  }
  if (globalState.tengriGrpcClient && globalState.tengriSpiffeFingerprint === material.fingerprint) {
    return globalState.tengriGrpcClient
  }
  const definition = protoLoader.loadSync(resolveProtoPath(), {
    defaults: true,
    enums: String,
    keepCase: false,
    longs: String,
    oneofs: true,
  })
  const descriptor = grpc.loadPackageDefinition(definition) as unknown as RuntimeDescriptor
  const Constructor = descriptor.proompteng.runtime.v1.MicroVMControlPlane
  const credentials = grpc.credentials.createSsl(material.bundle, material.privateKey, material.certificate, {
    checkServerIdentity: (_hostname, certificate) => verifySpiffePeer(peerId, certificate),
  })
  const client = new Constructor(target, credentials, {
    'grpc.max_receive_message_length': MAX_GRPC_MESSAGE_BYTES,
    'grpc.max_send_message_length': MAX_GRPC_MESSAGE_BYTES,
  }) as TengriGrpcClient
  const expiration = setTimeout(() => client.close(), Math.max(0, material.expiresAt - Date.now()))
  expiration.unref()
  globalState.tengriGrpcClient = client
  globalState.tengriGrpcService = Constructor.service
  globalState.tengriSpiffeFingerprint = material.fingerprint
  return client
}

function resolveProtoPath() {
  const candidates = [
    process.env.TENGRI_PROTO_PATH?.trim(),
    path.resolve(process.cwd(), 'proto', PROTO_RELATIVE_PATH),
    path.resolve(process.cwd(), '..', '..', 'services', 'tengri', 'proto', PROTO_RELATIVE_PATH),
  ].filter((candidate): candidate is string => Boolean(candidate))
  const existing = candidates.find(existsSync)
  if (!existing) throw new TengriUnavailableError('Tengri protocol definition is missing')
  return existing
}

async function metadata(
  client: TengriGrpcClient,
  identity: PlatformIdentity,
  methodName: string,
  request: RawRecord,
  signal?: AbortSignal,
) {
  const key = signingKey()
  if (!key) throw new TengriUnavailableError('Tengri signing key is not configured')
  const workspaceName =
    typeof request.agentId === 'string' ? request.agentId : typeof request.id === 'string' ? request.id : ''
  const workspace = workspaceName && methodName !== 'getAgent' ? await getAgent(identity, workspaceName) : undefined
  const value = new grpc.Metadata()
  const { injectTrace } = await import('@/lib/observability/server')
  injectTrace((key, header) => value.set(key, header))
  const binding = await invokeUnary<RawRecord>(client, 'getRequestAudience', {}, value, 2000, signal)
  if (binding.guestApiProtocolVersion !== 10) {
    throw new TengriUnavailableError('Tengri controller does not support the required guest API version')
  }
  if (typeof binding.audience !== 'string') throw new TengriUnavailableError('Tengri request audience is missing')
  const context = humanContext(identity, workspace?.uid, workspace?.runtimeEpoch)
  context.deadlineUnixMs = BigInt(Date.now() + 4000)
  const method = grpcMethod(methodName)
  let signed: ReturnType<typeof signTengriMetadata>
  try {
    signed = signTengriMetadata(context, identity.session.recoveryGeneration, key, {
      rpcPath: method.path,
      body: method.requestSerialize(request),
      audience: binding.audience,
    })
  } catch (cause) {
    throw new TengriUnavailableError(cause instanceof Error ? cause.message : 'Tengri signing failed', 503)
  }
  value.set('x-tengri-context-bin', Buffer.from(signed.context))
  value.set('x-tengri-audience', signed.audience)
  value.set('x-tengri-recovery-generation', signed.recoveryGeneration)
  value.set('x-tengri-nonce', signed.nonce)
  value.set('x-tengri-signature', signed.signature)
  return value
}

function grpcMethod(methodName: string) {
  const globalState = globalThis as typeof globalThis & { tengriGrpcService?: RuntimeServiceDefinition }
  const method = Object.values(globalState.tengriGrpcService ?? {}).find(
    (candidate) => candidate.originalName === methodName,
  )
  if (!method) throw new TengriUnavailableError(`Tengri method ${methodName} has no protocol definition`)
  return method
}

function signingKey() {
  const key = readTengriBffSecret('TENGRI_INTERNAL_HMAC_SECRET').trimEnd()
  return /^[a-f0-9]{64}$/.test(key) ? key : null
}

function callOptions(deadlineMs: number): grpc.CallOptions {
  return deadlineMs > 0 ? { deadline: Date.now() + deadlineMs } : {}
}

function mapGrpcError(error: grpc.ServiceError, methodName: string) {
  if (
    (methodName === 'getCodexAccount' || methodName === 'getCodexLogin') &&
    error.code === grpc.status.DEADLINE_EXCEEDED
  ) {
    return new TengriUnavailableError('The Codex login check timed out.', 504)
  }
  if (methodName === 'publishApp') {
    if (error.code === grpc.status.DEADLINE_EXCEEDED && error.details === 'Publication file transfer cancelled') {
      return new TengriUnavailableError('Saving the app files timed out. Refresh and try publishing again.', 504)
    }
    if (error.code === grpc.status.UNAVAILABLE || error.code === grpc.status.DEADLINE_EXCEEDED) {
      return new TengriUnavailableError(
        'Couldn’t confirm publication. Refresh to check the live version before trying again.',
        error.code === grpc.status.UNAVAILABLE ? 503 : 504,
      )
    }
  }
  switch (error.code) {
    case grpc.status.UNIMPLEMENTED:
      return new TengriUnavailableError('Tengri control plane is unavailable', 503)
    case grpc.status.INVALID_ARGUMENT:
      return new TengriUnavailableError('Tengri request is invalid', 400)
    case grpc.status.UNAUTHENTICATED:
      return new TengriUnavailableError('Tengri control-plane authentication is unavailable', 503)
    case grpc.status.PERMISSION_DENIED:
      return new TengriUnavailableError('Tengri request is not permitted', 403)
    case grpc.status.NOT_FOUND:
      if (methodName === 'resumeCodexThread' && error.details === 'Codex conversation could not be found') {
        return new TengriUnavailableError('Codex conversation could not be found', 404, 'conversation_not_found')
      }
      return new TengriUnavailableError('Tengri resource was not found', 404)
    case grpc.status.ALREADY_EXISTS:
      if (methodName === 'resumeCodexThread') {
        // Reopening history can be retried without submitting another turn.
        return new TengriUnavailableError('The conversation changed while loading. Reconnecting…', 503)
      }
      if (methodName === 'writeFile') {
        return new TengriUnavailableError(
          'File changed since it was opened. Review the changes before saving.',
          409,
          'file_conflict',
        )
      }
      return new TengriUnavailableError('Tengri resource already exists', 409)
    case grpc.status.FAILED_PRECONDITION:
      if (methodName === 'updatePowerSettings' && error.details === 'automatic sleep already committed') {
        return new TengriUnavailableError('The agent has started sleeping. Resume it, then change this setting.', 409)
      }
      if (error.metadata.get('x-tengri-error-code')[0] === 'runtime_upgrade_required') {
        return new TengriUnavailableError(
          'This workspace needs a runtime upgrade before it can reconnect.',
          412,
          'runtime_upgrade_required',
        )
      }
      if (
        ['steerCodexInput', 'resolveCodexApproval'].includes(methodName) &&
        error.details === 'Codex control was not dispatched'
      ) {
        return new TengriUnavailableError(
          'The turn changed before this control was delivered. Try again.',
          409,
          'control_not_dispatched',
        )
      }
      if (
        methodName === 'createAgent' &&
        ['workspace reservation expired', 'workspace reservation released'].includes(error.details)
      ) {
        return new TengriUnavailableError(
          'Workspace creation is no longer current. Retry to reserve capacity again.',
          409,
          'lifecycle_superseded',
        )
      }
      if (methodName === 'writeFile') {
        return new TengriUnavailableError(
          'This guest needs an update before saving. Sleep and resume the agent, then reopen the file.',
          412,
        )
      }
      return new TengriUnavailableError('Tengri request cannot be completed in the current state', 412)
    case grpc.status.RESOURCE_EXHAUSTED:
      if (methodName === 'resumeCodexThread' && error.details === 'Conversation history exceeded its byte limit') {
        return new TengriUnavailableError(
          'This conversation page is too large to load.',
          502,
          'conversation_history_invalid',
        )
      }
      if (methodName === 'createAgent') {
        return new TengriUnavailableError(
          'All six workspace slots are occupied. Existing workspaces are retained until their owners delete them. Try again when a slot becomes available.',
          429,
          'capacity_full',
        )
      }
      return new TengriUnavailableError('Tengri capacity is exhausted', 429)
    case grpc.status.DEADLINE_EXCEEDED:
      return new TengriUnavailableError('Tengri request timed out', 504)
    default:
      return new TengriUnavailableError('Tengri control plane is unavailable', 503)
  }
}

function decodeUtf8File(content: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
  } catch {
    throw new TengriUnavailableError('This file is not valid UTF-8 text', 415)
  }
}

function normalizeAgent(agent: RawAgent): TengriAgent {
  if (agent.conditions?.some((condition) => condition.type === 'Ready' && condition.status === 'Unknown')) {
    throw new TengriUnavailableError('Runtime status cannot be confirmed. Retrying.', 503)
  }
  const power = tengriPowerSettingsSchema.safeParse({
    idleTimeoutMinutes: agent.idleTimeoutMinutes,
  })
  if (!power.success)
    throw new TengriUnavailableError('The runtime returned invalid power settings. Update Tengri and refresh.')
  return {
    id: stringValue(agent.id),
    uid: z.uuid().parse(agent.uid),
    runtimeEpoch: z.union([z.literal(''), z.uuid()]).parse(agent.runtimeEpoch),
    policyVersion: z
      .string()
      .regex(/^(0|[1-9][0-9]*)$/)
      .parse(agent.policyVersion),
    displayName: stringValue(agent.displayName, 'Unnamed agent'),
    phase: normalizePhase(stringValue(agent.phase)),
    architecture: normalizeArchitecture(stringValue(agent.architecture)),
    cpuMillis: numberValue(agent.cpuMillis),
    memoryMib: numberValue(agent.memoryMib),
    workspaceGib: numberValue(agent.workspaceGib),
    power: power.data,
    nodeName: stringValue(agent.nodeName),
    message: stringValue(agent.message),
    createdAt: stringValue(agent.createdAt),
    readyAt: stringValue(agent.readyAt),
    lastActivityAt: stringValue(agent.lastActivityAt),
    idleDeadline: stringValue(agent.idleDeadline),
    conditions: (agent.conditions ?? []).map(normalizeCondition),
  }
}

function normalizeCondition(condition: RawRecord): TengriCondition {
  return {
    type: stringValue(condition.type),
    status: stringValue(condition.status),
    reason: stringValue(condition.reason),
    message: stringValue(condition.message),
    lastTransitionAt: stringValue(condition.lastTransitionAt),
  }
}

function normalizeFileEntry(entry: RawRecord): TengriFileEntry {
  return {
    name: stringValue(entry.name),
    path: stringValue(entry.path),
    directory: Boolean(entry.directory),
    size: numberValue(entry.size),
    modifiedAt: stringValue(entry.modifiedAt),
  }
}

function normalizeFileEventKind(value: string): TengriFileEventKind {
  return (
    ({
      FILE_EVENT_KIND_CREATED: 'created',
      FILE_EVENT_KIND_CHANGED: 'changed',
      FILE_EVENT_KIND_REMOVED: 'removed',
      FILE_EVENT_KIND_RENAMED: 'renamed',
      FILE_EVENT_KIND_RESET: 'reset',
    }[value] as TengriFileEventKind | undefined) ?? 'unknown'
  )
}

function normalizeTerminal(session: RawRecord): TengriTerminalSession {
  return {
    id: stringValue(session.id),
    creationId: stringValue(session.creationId),
    cwd: stringValue(session.cwd),
    createdAt: stringValue(session.createdAt),
    lastActivityAt: stringValue(session.lastActivityAt),
    attached: Boolean(session.attached),
  }
}

function normalizeTurn(turn: RawRecord): TengriCodexTurn {
  return { id: stringValue(turn.id), threadId: stringValue(turn.threadId) }
}

function normalizePhase(value: string): AgentPhase {
  return (
    ({
      AGENT_PHASE_PENDING: 'pending',
      AGENT_PHASE_BOOTING: 'booting',
      AGENT_PHASE_READY: 'ready',
      AGENT_PHASE_SLEEPING: 'sleeping',
      AGENT_PHASE_FAILED: 'failed',
      AGENT_PHASE_TERMINATING: 'terminating',
    }[value] as AgentPhase | undefined) ?? 'unknown'
  )
}

function normalizeArchitecture(value: string): AgentArchitecture {
  return (
    ({
      ARCHITECTURE_AMD64: 'amd64',
      ARCHITECTURE_ARM64: 'arm64',
    }[value] as AgentArchitecture | undefined) ?? 'unknown'
  )
}

function normalizeCodexEventKind(value: string): TengriCodexEventKind {
  return (
    ({
      CODEX_EVENT_KIND_THREAD_STATE: 'thread-state',
      CODEX_EVENT_KIND_ASSISTANT_TEXT: 'assistant-text',
      CODEX_EVENT_KIND_REASONING_SUMMARY: 'reasoning-summary',
      CODEX_EVENT_KIND_PLAN: 'plan',
      CODEX_EVENT_KIND_TOOL_CALL: 'tool-call',
      CODEX_EVENT_KIND_TOOL_OUTPUT: 'tool-output',
      CODEX_EVENT_KIND_FILE_DIFF: 'file-diff',
      CODEX_EVENT_KIND_APPROVAL: 'approval',
      CODEX_EVENT_KIND_USAGE: 'usage',
      CODEX_EVENT_KIND_USER_MESSAGE: 'user-message',
      CODEX_EVENT_KIND_WARNING: 'warning',
      CODEX_EVENT_KIND_ERROR: 'error',
    }[value] as TengriCodexEventKind | undefined) ?? 'unknown'
  )
}

function stringValue(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function numberValue(value: unknown) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function sequenceValue(value: unknown) {
  const sequence = Number(value)
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new TengriUnavailableError('Tengri control plane returned an invalid Codex event cursor')
  }
  return sequence
}
