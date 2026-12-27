import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  AgentRunOperationError,
  MAX_RELAY_RESPONSE_BYTES,
  deriveRelayOperationUuid,
  relayEffectPolicy,
  relayReceiptRefSchema,
  type AgentRunAuthority,
  type ExecutionFence,
  type OperationEffectPolicy,
  type RelayExecuteInput,
  type RelayReceiptRef,
  type RelayRecordedOutcome,
} from './contracts'

const BASE64_SHA256_RE = /^[A-Za-z0-9+/]{43}=$/
const NON_NIL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const MAX_EXECUTION_BODY_BYTES = 65_536

const isNonNilUuid = (value: unknown): value is string =>
  typeof value === 'string' && NON_NIL_UUID_RE.test(value) && value !== NIL_UUID

export type RelayPlatformBinding = {
  service: string
  id: string
  generation: string
}

export type RegisteredRelayAction = {
  actionId: string
  connectorId: string
  operation: string
  ofzAction: string
  readOnly: boolean
  inputSchema: z.ZodType<Record<string, unknown>>
}

export type RelayExecuteRequest = {
  operationId: string
  clientService: string
  connectorId: string
  operation: string
  ofzAction: string
  arguments: Record<string, unknown>
  binding: RelayPlatformBinding
  executionBody: Uint8Array
  requestHashBase64: string
}

export type RelayExecuteResponse = {
  operationId: string
  resultBytes: Uint8Array
  contentType: string
  authorizationReceiptId: string
  executionReceiptId: string
  upstreamStatus?: number
}

export type RelayLookupRequest = {
  operationId: string
  binding: RelayPlatformBinding
  executionBody: Uint8Array
  executionRequestHashBase64: string
  lookupBody: Uint8Array
}

export type RelayExecutionSnapshot = {
  operationId: string
  outcome: Exclude<RelayRecordedOutcome, 'unknown'>
  authorizationReceiptId: string
  executionReceiptId: string
  upstreamStatus: number
  resultHashBase64: string
  requestHashBase64: string
  updatedAtUnixMs: number
  resultReference?: string
  resultAvailable?: boolean
}

export type RelayLookupResponse = {
  execution: RelayExecutionSnapshot
  lookupReceiptId: string
}

export type RelayResultLookupRequest = {
  operationId: string
  resultReference: string
  binding: RelayPlatformBinding
  executionBody: Uint8Array
  executionRequestHashBase64: string
  lookupResultBody: Uint8Array
}

export type RelayResultLookupResponse = {
  operationId: string
  resultReference: string
  resultBytes: Uint8Array
  contentType: string
  lookupReceiptId: string
}

export type RelayBoundaryClient = {
  execute: (request: RelayExecuteRequest, signal?: AbortSignal) => Promise<RelayExecuteResponse>
  getExecution: (request: RelayLookupRequest, signal?: AbortSignal) => Promise<RelayLookupResponse>
  getExecutionResult?: (request: RelayResultLookupRequest, signal?: AbortSignal) => Promise<RelayResultLookupResponse>
}

export type RelayDispatchOutcome =
  | {
      kind: 'succeeded'
      resultBytes: Uint8Array
      contentType: string
      relayReceipt: RelayReceiptRef
    }
  | {
      kind: 'failed'
      errorCode: string
      message: string
      relayReceipt: RelayReceiptRef
    }
  | {
      kind: 'indeterminate'
      reason: string
      message: string
      relayReceipt: RelayReceiptRef
    }

export type RelayPreparedExecution = {
  action: RegisteredRelayAction
  effectPolicy: OperationEffectPolicy
  normalizedArguments: Record<string, unknown>
  executeRequest: RelayExecuteRequest
  lookupRequest: RelayLookupRequest
  buildResultLookupRequest: (resultReference: string) => RelayResultLookupRequest
}

export type RelayActionRegistry = {
  get: (actionId: string) => RegisteredRelayAction | undefined
  list: () => readonly RegisteredRelayAction[]
}

export const createRelayActionRegistry = (actions: readonly RegisteredRelayAction[]): RelayActionRegistry => {
  const byId = new Map<string, RegisteredRelayAction>()
  for (const action of actions) {
    if (byId.has(action.actionId)) {
      throw new Error(`Duplicate registered Relay action: ${action.actionId}`)
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(action.actionId)) {
      throw new Error(`Invalid registered Relay actionId: ${action.actionId}`)
    }
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(action.connectorId) || !/^[A-Za-z0-9_.-]{1,128}$/.test(action.operation)) {
      throw new Error(`Invalid Relay connector or operation name for ${action.actionId}`)
    }
    byId.set(action.actionId, action)
  }
  return {
    get: (actionId) => byId.get(actionId),
    list: () => [...byId.values()],
  }
}

export type RelayBoundary = {
  listAuthorizedActions: (authority: AgentRunAuthority) => readonly RegisteredRelayAction[]
  prepare: (
    fence: ExecutionFence,
    authority: AgentRunAuthority,
    logicalOperationId: string,
    input: RelayExecuteInput,
  ) => RelayPreparedExecution
  execute: (prepared: RelayPreparedExecution, signal?: AbortSignal) => Promise<RelayDispatchOutcome>
  reconcile: (prepared: RelayPreparedExecution, signal?: AbortSignal) => Promise<RelayDispatchOutcome>
}

const sha256Base64 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64')

const validateExecuteResponse = (request: RelayExecuteRequest, response: RelayExecuteResponse): RelayReceiptRef => {
  if (
    response.operationId !== request.operationId ||
    !isNonNilUuid(response.authorizationReceiptId) ||
    !isNonNilUuid(response.executionReceiptId) ||
    response.resultBytes.byteLength > MAX_RELAY_RESPONSE_BYTES ||
    !response.contentType.trim()
  ) {
    throw new Error('Relay returned an invalid execution receipt')
  }
  const upstreamStatus = response.upstreamStatus ?? 200
  if (!Number.isInteger(upstreamStatus) || upstreamStatus < 0 || upstreamStatus > 599) {
    throw new Error('Relay returned an invalid upstream status')
  }
  return relayReceiptRefSchema.parse({
    relayOperationId: request.operationId,
    connectorId: request.connectorId,
    connectorOperation: request.operation,
    action: request.ofzAction,
    authorizationReceiptId: response.authorizationReceiptId,
    executionReceiptId: response.executionReceiptId,
    lookupReceiptId: null,
    upstreamStatus,
    resultHashBase64: sha256Base64(response.resultBytes),
    recordedOutcome: 'succeeded',
  })
}

const validateLookupResponse = (request: RelayLookupRequest, response: RelayLookupResponse): RelayExecutionSnapshot => {
  const execution = response.execution
  if (
    !execution ||
    execution.operationId !== request.operationId ||
    execution.requestHashBase64 !== request.executionRequestHashBase64 ||
    !['started', 'succeeded', 'failed', 'withheld'].includes(execution.outcome) ||
    !isNonNilUuid(execution.authorizationReceiptId) ||
    !isNonNilUuid(execution.executionReceiptId) ||
    !isNonNilUuid(response.lookupReceiptId) ||
    !Number.isInteger(execution.upstreamStatus) ||
    execution.upstreamStatus < 0 ||
    execution.upstreamStatus > 599 ||
    !Number.isSafeInteger(execution.updatedAtUnixMs) ||
    execution.updatedAtUnixMs <= 0 ||
    (execution.resultHashBase64 !== '' && !BASE64_SHA256_RE.test(execution.resultHashBase64)) ||
    ((execution.outcome === 'succeeded' || execution.outcome === 'withheld') &&
      !BASE64_SHA256_RE.test(execution.resultHashBase64)) ||
    (execution.resultReference !== undefined &&
      (typeof execution.resultReference !== 'string' ||
        execution.resultReference.length === 0 ||
        execution.resultReference.length > 512))
  ) {
    throw new Error('Relay returned an invalid execution lookup snapshot')
  }
  return execution
}

const validateProtectedResultResponse = (
  request: RelayResultLookupRequest,
  expectedResultHashBase64: string,
  response: RelayResultLookupResponse,
): RelayResultLookupResponse => {
  if (
    response.operationId !== request.operationId ||
    response.resultReference !== request.resultReference ||
    !isNonNilUuid(response.lookupReceiptId) ||
    !response.contentType.trim() ||
    response.resultBytes.byteLength > MAX_RELAY_RESPONSE_BYTES ||
    sha256Base64(response.resultBytes) !== expectedResultHashBase64
  ) {
    throw new Error('Relay protected result failed integrity or binding verification')
  }
  return response
}

export const createRelayBoundary = (options: {
  clientService: string
  registry: RelayActionRegistry
  client: RelayBoundaryClient
  bindingService?: string
}): RelayBoundary => {
  const clientService = options.clientService.trim()
  if (!clientService || clientService === 'tengri-web') {
    throw new Error('RelayBoundary requires an explicit AgentRun workload clientService')
  }
  const bindingService = options.bindingService ?? 'agents'

  const isActionAuthorized = (authority: AgentRunAuthority, action: RegisteredRelayAction) =>
    authority.allowedRelayActions.includes(action.actionId) || authority.allowedRelayActions.includes(action.ofzAction)

  const buildUnknownReceipt = (prepared: RelayPreparedExecution): RelayReceiptRef =>
    relayReceiptRefSchema.parse({
      relayOperationId: prepared.executeRequest.operationId,
      connectorId: prepared.action.connectorId,
      connectorOperation: prepared.action.operation,
      action: prepared.action.ofzAction,
      authorizationReceiptId: null,
      executionReceiptId: null,
      lookupReceiptId: null,
      upstreamStatus: null,
      resultHashBase64: null,
      recordedOutcome: 'unknown',
    })

  // One fresh read-only GetExecution lookup; never re-dispatches Execute.
  const reconcile = async (prepared: RelayPreparedExecution, signal?: AbortSignal): Promise<RelayDispatchOutcome> => {
    try {
      const lookup = await options.client.getExecution(prepared.lookupRequest, signal)
      const snapshot = validateLookupResponse(prepared.lookupRequest, lookup)
      const relayReceipt = relayReceiptRefSchema.parse({
        relayOperationId: snapshot.operationId,
        connectorId: prepared.action.connectorId,
        connectorOperation: prepared.action.operation,
        action: prepared.action.ofzAction,
        authorizationReceiptId: snapshot.authorizationReceiptId,
        executionReceiptId: snapshot.executionReceiptId,
        lookupReceiptId: lookup.lookupReceiptId,
        upstreamStatus: snapshot.upstreamStatus,
        resultHashBase64: snapshot.resultHashBase64 || null,
        recordedOutcome: snapshot.outcome,
      })

      if (snapshot.outcome === 'failed') {
        return {
          kind: 'failed',
          errorCode: 'relay_unavailable',
          message: `Relay confirmed operation ${snapshot.operationId} failed (HTTP ${snapshot.upstreamStatus}).`,
          relayReceipt,
        }
      }
      if (snapshot.outcome === 'succeeded') {
        if (snapshot.resultAvailable === true && snapshot.resultReference && options.client.getExecutionResult) {
          try {
            const resultRequest = prepared.buildResultLookupRequest(snapshot.resultReference)
            const rawProtected = await options.client.getExecutionResult(resultRequest, signal)
            const verified = validateProtectedResultResponse(resultRequest, snapshot.resultHashBase64, rawProtected)
            return {
              kind: 'succeeded',
              resultBytes: verified.resultBytes,
              contentType: verified.contentType,
              relayReceipt: {
                ...relayReceipt,
                lookupReceiptId: verified.lookupReceiptId,
              },
            }
          } catch {
            // Fall through fail-closed: unverified or unavailable protected bodies never restore execution results.
          }
        }
        return {
          kind: 'indeterminate',
          reason: 'relay_succeeded_body_unavailable',
          message: `Relay confirmed operation ${snapshot.operationId} succeeded, but the original response body is unavailable and cannot be restored from the receipt alone.`,
          relayReceipt,
        }
      }
      if (snapshot.outcome === 'withheld') {
        return {
          kind: 'indeterminate',
          reason: 'relay_response_withheld',
          message: `Relay withheld the response for operation ${snapshot.operationId} after authority recheck.`,
          relayReceipt,
        }
      }
      return {
        kind: 'indeterminate',
        reason: 'relay_outcome_started_unconfirmed',
        message: `Relay recorded operation ${snapshot.operationId} as started; outcome is unconfirmed and Execute was not resent.`,
        relayReceipt,
      }
    } catch {
      return {
        kind: 'indeterminate',
        reason: 'relay_lookup_failed',
        message: `Relay outcome for operation ${prepared.executeRequest.operationId} could not be confirmed; Execute was not resent.`,
        relayReceipt: buildUnknownReceipt(prepared),
      }
    }
  }

  return {
    listAuthorizedActions: (authority) =>
      options.registry.list().filter((action) => isActionAuthorized(authority, action)),

    prepare: (fence, authority, logicalOperationId, input) => {
      const action = options.registry.get(input.actionId)
      if (!action) {
        throw new AgentRunOperationError(
          403,
          'relay_action_not_registered',
          `External action "${input.actionId}" is not registered in the Relay boundary`,
        )
      }
      if (!isActionAuthorized(authority, action)) {
        throw new AgentRunOperationError(
          403,
          'authority_denied',
          `AgentRun is not authorized to invoke Relay action "${action.actionId}"`,
        )
      }
      const parsedArgs = action.inputSchema.safeParse(input.arguments)
      if (!parsedArgs.success) {
        throw new AgentRunOperationError(
          400,
          'invalid_arguments',
          parsedArgs.error.issues[0]?.message ?? 'Invalid Relay action arguments',
        )
      }
      const relayOperationId = deriveRelayOperationUuid(fence.agentRunUid, logicalOperationId)
      const binding: RelayPlatformBinding = {
        service: bindingService,
        id: fence.agentRunUid,
        generation: `${fence.workspaceUid}:${fence.attemptGeneration}`,
      }
      const executionBodyString = JSON.stringify({
        operationId: relayOperationId,
        clientService,
        connectorId: action.connectorId,
        operation: action.operation,
        arguments: parsedArgs.data,
        binding,
      })
      const executionBody = Buffer.from(executionBodyString, 'utf8')
      if (executionBody.byteLength > MAX_EXECUTION_BODY_BYTES) {
        throw new AgentRunOperationError(413, 'invalid_arguments', 'Relay execution body exceeds 64 KiB budget')
      }
      const requestHashBase64 = sha256Base64(executionBody)
      const lookupBody = Buffer.from(
        JSON.stringify({
          executionBody: executionBodyString,
          binding,
        }),
        'utf8',
      )

      return {
        action,
        effectPolicy: relayEffectPolicy(action.readOnly),
        normalizedArguments: parsedArgs.data,
        executeRequest: {
          operationId: relayOperationId,
          clientService,
          connectorId: action.connectorId,
          operation: action.operation,
          ofzAction: action.ofzAction,
          arguments: parsedArgs.data,
          binding,
          executionBody,
          requestHashBase64,
        },
        lookupRequest: {
          operationId: relayOperationId,
          binding,
          executionBody,
          executionRequestHashBase64: requestHashBase64,
          lookupBody,
        },
        buildResultLookupRequest: (resultReference: string) => ({
          operationId: relayOperationId,
          resultReference,
          binding,
          executionBody,
          executionRequestHashBase64: requestHashBase64,
          lookupResultBody: Buffer.from(
            JSON.stringify({
              executionBody: executionBodyString,
              binding,
              resultReference,
            }),
            'utf8',
          ),
        }),
      }
    },

    execute: async (prepared, signal) => {
      try {
        const response = await options.client.execute(prepared.executeRequest, signal)
        const relayReceipt = validateExecuteResponse(prepared.executeRequest, response)
        return {
          kind: 'succeeded',
          resultBytes: response.resultBytes,
          contentType: response.contentType,
          relayReceipt,
        }
      } catch {
        return reconcile(prepared, signal)
      }
    },

    reconcile,
  }
}

const readBoundedJson = async (response: Response, maxBytes: number): Promise<unknown> => {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Relay response body missing')
  const chunks: Uint8Array[] = []
  let total = 0
  let ended = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) {
        ended = true
        break
      }
      total += part.value.byteLength
      if (total > maxBytes) {
        throw new Error('Relay response exceeded byte budget')
      }
      chunks.push(part.value)
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
}

// Typed HTTP envelope transport for Relay bridge endpoints; credentials stay behind the injected
// workload header provider and are never derived from runner tokens or operator identities.
export const createHttpRelayBoundaryClient = (options: {
  endpoint: string
  headersForBody: (
    kind: 'execute' | 'lookup' | 'lookup_result',
    body: Uint8Array,
  ) => Promise<Record<string, string>> | Record<string, string>
  fetch?: typeof fetch
  timeoutMs?: number
  allowInsecureHttp?: boolean
}): RelayBoundaryClient => {
  const url = new URL(options.endpoint)
  if (
    (!options.allowInsecureHttp && url.protocol !== 'https:') ||
    (options.allowInsecureHttp && url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Relay endpoint must be a clean HTTPS URL without credentials, query, or fragment')
  }
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 30_000

  const send = async (kind: 'execute' | 'lookup' | 'lookup_result', bytes: Uint8Array, signal?: AbortSignal) => {
    const headers = await options.headersForBody(kind, bytes)
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await fetchImpl(url.toString(), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ kind, body: Buffer.from(bytes).toString('base64') }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Relay returned HTTP ${response.status}`)
    }
    return readBoundedJson(response, MAX_RELAY_RESPONSE_BYTES + 65_536)
  }

  return {
    execute: async (request, signal) => {
      const payload = (await send('execute', request.executionBody, signal)) as Record<string, unknown>
      if (typeof payload?.result !== 'string') throw new Error('Relay execute response missing result')
      return {
        operationId: String(payload.operationId ?? ''),
        resultBytes: Buffer.from(payload.result, 'utf8'),
        contentType: typeof payload.contentType === 'string' ? payload.contentType : 'application/json',
        authorizationReceiptId: String(payload.authorizationReceiptId ?? ''),
        executionReceiptId: String(payload.executionReceiptId ?? ''),
        upstreamStatus: typeof payload.upstreamStatus === 'number' ? payload.upstreamStatus : 200,
      }
    },
    getExecution: async (request, signal) => {
      const payload = (await send('lookup', request.lookupBody, signal)) as Record<string, unknown>
      const execution = payload?.execution as Record<string, unknown> | undefined
      return {
        lookupReceiptId: String(payload?.lookupReceiptId ?? ''),
        execution: {
          operationId: String(execution?.operationId ?? ''),
          outcome: String(execution?.outcome ?? '') as RelayExecutionSnapshot['outcome'],
          authorizationReceiptId: String(execution?.authorizationReceiptId ?? ''),
          executionReceiptId: String(execution?.executionReceiptId ?? ''),
          upstreamStatus: Number(execution?.upstreamStatus ?? -1),
          resultHashBase64: typeof execution?.resultHash === 'string' ? execution.resultHash : '',
          requestHashBase64: typeof execution?.requestHash === 'string' ? execution.requestHash : '',
          updatedAtUnixMs: Number(execution?.updatedAtUnixMs ?? 0),
          ...(typeof execution?.resultReference === 'string' && execution.resultReference
            ? { resultReference: execution.resultReference }
            : {}),
          ...(typeof execution?.resultAvailable === 'boolean' ? { resultAvailable: execution.resultAvailable } : {}),
        },
      }
    },
    getExecutionResult: async (request, signal) => {
      const payload = (await send('lookup_result', request.lookupResultBody, signal)) as Record<string, unknown>
      if (typeof payload?.result !== 'string') throw new Error('Relay lookup_result response missing result')
      return {
        operationId: String(payload.operationId ?? ''),
        resultReference: String(payload.resultReference ?? ''),
        resultBytes: Buffer.from(payload.result, 'utf8'),
        contentType: typeof payload.contentType === 'string' ? payload.contentType : 'application/json',
        lookupReceiptId: String(payload.lookupReceiptId ?? ''),
      }
    },
  }
}
