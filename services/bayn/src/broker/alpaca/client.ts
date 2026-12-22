import { Cause, Clock, Context, Data, Effect, Redacted, Result, Schema } from 'effect'
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { canonicalHashV1Result, renderCanonicalJsonFailure } from '../../hash'
import { withObservedStage } from '../../telemetry'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import type { BrokerConnection } from '../connection'
import { contractFailure, safeCause } from './failures'
import {
  OrderClass,
  OrderType,
  ResponseHeadersSchema,
  decodeOrder,
  decodeOrderId,
  redactedHeaders,
  responseParseOptions,
  type Order,
  type RateLimitEvidence,
  type ReadEvidence,
} from './model'
import { normalizeOrderResult } from './normalizers'
import { brokerReadBackoffUntil } from './poll-budget'
import {
  StopReplaceHttpRecoveryAction,
  buildAtomicStopReplaceRequest,
  classifyStopReplaceHttpFailure,
  replaceOrderUrl,
  verifyReplacedStopLineage,
  type AtomicStopReplaceRequest,
  type StopLegReplaceRequestInput,
  type StopReplaceHttpFailureClassification,
  type StopReplaceLineageErrorReason,
  type VerifiedReplacedStopLineage,
} from './replace-order'
import { nestedOrderByIdUrl, orderByIdUrl, responseEvidenceResult } from './requests'
import { withBrokerTransportDiagnostics } from './transport-diagnostics'

const decodeResponseHeaders = HttpClientResponse.schemaHeaders(ResponseHeadersSchema, responseParseOptions)
const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))

export enum ReplaceOrderErrorKind {
  InvalidRequest = 'INVALID_REQUEST',
  RetraceOrUnreplaceable = 'RETRACE_OR_UNREPLACEABLE',
  RetryableTransport = 'RETRYABLE_TRANSPORT',
  Timeout = 'TIMEOUT',
  FatalContract = 'FATAL_CONTRACT',
  InvalidResponse = 'INVALID_RESPONSE',
  ReadbackFailed = 'READBACK_FAILED',
  LineageVerificationFailed = 'LINEAGE_VERIFICATION_FAILED',
}

export class ReplaceOrderError extends Data.TaggedError('ReplaceOrderError')<{
  readonly kind: ReplaceOrderErrorKind
  readonly recoveryAction: StopReplaceHttpRecoveryAction
  readonly message: string
  readonly retryable: boolean
  readonly sentToBroker: boolean
  readonly brokerOrderId?: string
  readonly clientOrderId?: string
  readonly requestHash?: string
  readonly status?: number
  readonly requestId?: string
  readonly contentHash?: string
  readonly observedAt?: string
  readonly rateLimit?: RateLimitEvidence
  readonly retryNotBefore?: string
  readonly httpFailure?: StopReplaceHttpFailureClassification
  readonly lineageReason?: StopReplaceLineageErrorReason
  readonly cause?: Readonly<Record<string, string>>
}> {}

export interface ReplaceStopOrderInput {
  readonly request: StopLegReplaceRequestInput
  readonly expectedQuantityAtoms?: string
  /** Parent bracket or OCO brokerOrderId when replacing a stop leg inside an OCO/bracket group. */
  readonly parentBrokerOrderId?: string
  /** Prior observed take-profit leg used to prove OCO/bracket immutability on readback. */
  readonly priorTakeProfitLeg?: Order
  readonly timeoutMs?: number
}

export interface ReplaceOrderReceipt {
  readonly request: AtomicStopReplaceRequest
  readonly priorStop: Order
  readonly replacementStop: Order
  readonly takeProfitLeg?: Order
  readonly lineage: VerifiedReplacedStopLineage
  readonly patchEvidence: ReadEvidence
  readonly priorReadbackEvidence: ReadEvidence
  readonly parentReadbackEvidence?: ReadEvidence
}

export interface AlpacaOrderReplaceClientShape {
  readonly replaceOrder: (input: ReplaceStopOrderInput) => Effect.Effect<ReplaceOrderReceipt, ReplaceOrderError>
}

export class AlpacaOrderReplaceClient extends Context.Service<
  AlpacaOrderReplaceClient,
  AlpacaOrderReplaceClientShape
>()('@proompteng/bayn/broker/alpaca/client/AlpacaOrderReplaceClient') {}

interface EvidenceSummary {
  readonly status?: number | undefined
  readonly requestId?: string | undefined
  readonly contentHash?: string | undefined
  readonly observedAt?: string | undefined
  readonly rateLimit?: RateLimitEvidence | undefined
}

const evidenceFields = (evidence: EvidenceSummary | undefined) => ({
  ...(evidence?.status === undefined ? {} : { status: evidence.status }),
  ...(evidence?.requestId === undefined ? {} : { requestId: evidence.requestId }),
  ...(evidence?.contentHash === undefined ? {} : { contentHash: evidence.contentHash }),
  ...(evidence?.observedAt === undefined ? {} : { observedAt: evidence.observedAt }),
  ...(evidence?.rateLimit === undefined ? {} : { rateLimit: evidence.rateLimit }),
})

const hashRawBody = (
  bodyText: string,
  parsedJson: Result.Result<unknown, Schema.SchemaError>,
): Result.Result<string, ReturnType<typeof contractFailure>> => {
  const hashTarget: unknown = Result.isSuccess(parsedJson) ? parsedJson.success : bodyText
  return Result.mapError(canonicalHashV1Result(hashTarget), (failure) =>
    contractFailure({
      reason: 'CANONICAL_HASH',
      message: `Alpaca replace-order response cannot be canonically hashed: ${renderCanonicalJsonFailure(failure)}`,
      facts: { field: 'response.body', actual: failure.path },
    }),
  )
}

const resolveParentBrokerOrderId = (input: ReplaceStopOrderInput): string | undefined => {
  if (input.parentBrokerOrderId !== undefined) return input.parentBrokerOrderId
  if (input.priorTakeProfitLeg === undefined) return undefined
  if (input.priorTakeProfitLeg.parentBrokerOrderId !== undefined) return input.priorTakeProfitLeg.parentBrokerOrderId
  return input.priorTakeProfitLeg.orderClass === OrderClass.OneCancelsOther
    ? input.priorTakeProfitLeg.brokerOrderId
    : undefined
}

const nestedLegMatchesPatchResponse = (patchOrder: Order, nestedOrder: Order): boolean =>
  nestedOrder.accountId === patchOrder.accountId &&
  nestedOrder.brokerOrderId === patchOrder.brokerOrderId &&
  nestedOrder.clientOrderId === patchOrder.clientOrderId &&
  nestedOrder.assetId === patchOrder.assetId &&
  nestedOrder.assetClass === patchOrder.assetClass &&
  nestedOrder.symbol === patchOrder.symbol &&
  nestedOrder.side === patchOrder.side &&
  nestedOrder.orderType === patchOrder.orderType &&
  nestedOrder.timeInForce === patchOrder.timeInForce &&
  nestedOrder.extendedHours === patchOrder.extendedHours &&
  nestedOrder.quantityAtoms === patchOrder.quantityAtoms &&
  nestedOrder.notionalMicros === patchOrder.notionalMicros &&
  nestedOrder.stopPriceMicros === patchOrder.stopPriceMicros &&
  nestedOrder.limitPriceMicros === patchOrder.limitPriceMicros &&
  nestedOrder.replaces === patchOrder.replaces

type StopReplaceTransactionEvent =
  | { readonly type: 'REQUEST_VALID' }
  | { readonly type: 'PATCH_ACCEPTED' }
  | { readonly type: 'READBACK_COMPLETED' }
  | { readonly type: 'LINEAGE_VERIFIED' }
  | { readonly type: 'FAILED' }

export const stopReplaceTransactionMachine = setup({
  types: { events: {} as StopReplaceTransactionEvent },
}).createMachine({
  id: 'stopReplaceTransaction',
  initial: 'ValidatingRequest',
  states: {
    ValidatingRequest: {
      on: {
        REQUEST_VALID: 'PatchingStop',
        FAILED: 'Failed',
      },
    },
    PatchingStop: {
      on: {
        PATCH_ACCEPTED: 'ReadingBackLineage',
        FAILED: 'Failed',
      },
    },
    ReadingBackLineage: {
      on: {
        READBACK_COMPLETED: 'VerifyingLineage',
        FAILED: 'Failed',
      },
    },
    VerifyingLineage: {
      on: {
        LINEAGE_VERIFIED: 'Replaced',
        FAILED: 'Failed',
      },
    },
    Replaced: { type: 'final' },
    Failed: { type: 'final' },
  },
})

const readOrderForLineage = (
  connection: BrokerConnection,
  client: HttpClient.HttpClient,
  credentials: { readonly key: string; readonly secret: string },
  sensitiveValues: readonly string[],
  prepared: AtomicStopReplaceRequest,
  targetOrderId: string,
  nested: boolean,
  budgetMs: number,
  totalTimeoutMs: number,
  label: 'prior-stop' | 'parent-group',
): Effect.Effect<{ readonly order: Order; readonly evidence: ReadEvidence }, ReplaceOrderError> =>
  Effect.gen(function* () {
    const validatedId = yield* Effect.fromResult(decodeOrderId(targetOrderId)).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback order ID is invalid`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const url = nested ? nestedOrderByIdUrl(connection, validatedId) : orderByIdUrl(connection, validatedId)
    const httpRequest = HttpClientRequest.get(url, {
      acceptJson: true,
      headers: {
        'APCA-API-KEY-ID': credentials.key,
        'APCA-API-SECRET-KEY': credentials.secret,
      },
    })
    const response = yield* client.execute(httpRequest).pipe(
      withBrokerTransportDiagnostics('order-by-id'),
      withObservedStage('bayn.alpaca.replace.readback.headers', {
        dependency: 'alpaca',
        operation: 'order-by-id',
        diagnosticOnly: true,
      }),
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
            message: `Alpaca replace-order ${label} readback failed before a response was available`,
            retryable: true,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const headers = yield* decodeResponseHeaders(response).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback response headers are invalid`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            status: response.status,
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const bodyText = yield* response.text.pipe(
      withObservedStage('bayn.alpaca.replace.readback.body', {
        dependency: 'alpaca',
        operation: 'order-by-id',
        diagnosticOnly: true,
      }),
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
            message: `Alpaca replace-order ${label} readback response body could not be read`,
            retryable: true,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            status: response.status,
            requestId: headers['x-request-id'],
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const parsedJson = decodeJsonUnknown(bodyText)
    const contentHash = yield* Effect.fromResult(hashRawBody(bodyText, parsedJson)).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback response cannot be canonically hashed`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            status: response.status,
            requestId: headers['x-request-id'],
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const observedAt = yield* currentUtcInstant
    const evidence = yield* Effect.fromResult(
      responseEvidenceResult(headers, response.status, contentHash, observedAt),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback rate-limit metadata is invalid`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            status: response.status,
            requestId: headers['x-request-id'],
            contentHash,
            observedAt,
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )

    if (response.status !== 200) {
      const retryable = response.status === 429 || response.status >= 500
      const retryNotBefore =
        response.status === 429
          ? utcInstantFromEpochMillis(brokerReadBackoffUntil(response, yield* Clock.currentTimeMillis))
          : undefined
      return yield* new ReplaceOrderError({
        kind: ReplaceOrderErrorKind.ReadbackFailed,
        recoveryAction: retryable
          ? StopReplaceHttpRecoveryAction.RetryableTransport
          : StopReplaceHttpRecoveryAction.FatalContract,
        message: `Alpaca replace-order ${label} readback returned HTTP ${response.status}`,
        retryable,
        sentToBroker: true,
        brokerOrderId: prepared.brokerOrderId,
        clientOrderId: prepared.clientOrderId,
        requestHash: prepared.requestHash,
        ...evidenceFields(evidence),
        ...(retryNotBefore === undefined ? {} : { retryNotBefore }),
      })
    }

    if (Result.isFailure(parsedJson)) {
      return yield* new ReplaceOrderError({
        kind: ReplaceOrderErrorKind.ReadbackFailed,
        recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
        message: `Alpaca replace-order ${label} readback response body is not valid JSON`,
        retryable: false,
        sentToBroker: true,
        brokerOrderId: prepared.brokerOrderId,
        clientOrderId: prepared.clientOrderId,
        requestHash: prepared.requestHash,
        ...evidenceFields(evidence),
        cause: safeCause({ cause: parsedJson.failure, sensitiveValues }),
      })
    }

    const decoded = yield* Effect.fromResult(decodeOrder(parsedJson.success)).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback response does not match the order schema`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            ...evidenceFields(evidence),
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    const normalized = yield* Effect.fromResult(
      normalizeOrderResult(decoded, connection.expectedAccountId, observedAt),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `Alpaca replace-order ${label} readback order violates the Bayn order contract`,
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            ...evidenceFields(evidence),
            cause: safeCause({ cause, sensitiveValues }),
          }),
      ),
    )
    return { order: normalized, evidence }
  }).pipe(
    Effect.timeout(budgetMs),
    Effect.mapError((cause) =>
      cause instanceof ReplaceOrderError
        ? cause
        : new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.ReadbackFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
            message: Cause.isTimeoutError(cause)
              ? `Alpaca replace-order ${label} readback exceeded its ${totalTimeoutMs}ms deadline`
              : `Alpaca replace-order ${label} readback failed unexpectedly`,
            retryable: true,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            cause: safeCause({ cause, sensitiveValues }),
          }),
    ),
    Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders),
  )

const errorKindForHttpClassification = (
  classification: StopReplaceHttpFailureClassification,
): ReplaceOrderErrorKind => {
  switch (classification.action) {
    case StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable:
      return ReplaceOrderErrorKind.RetraceOrUnreplaceable
    case StopReplaceHttpRecoveryAction.RetryableTransport:
      return ReplaceOrderErrorKind.RetryableTransport
    case StopReplaceHttpRecoveryAction.FatalContract:
      return ReplaceOrderErrorKind.FatalContract
  }
}

export const replaceOrder = (
  connection: BrokerConnection,
  client: HttpClient.HttpClient,
  input: ReplaceStopOrderInput,
): Effect.Effect<ReplaceOrderReceipt, ReplaceOrderError> =>
  Effect.gen(function* () {
    const key = Redacted.value(connection.key)
    const secret = Redacted.value(connection.secret)
    const sensitiveValues = [key, secret]
    const timeoutMs = input.timeoutMs ?? connection.operationTimeoutMs
    let state = initialTransition(stopReplaceTransactionMachine)[0]
    const transition = (event: StopReplaceTransactionEvent) => {
      state = getNextSnapshot(stopReplaceTransactionMachine, state, event)
    }
    const failTransition = <A>(effect: Effect.Effect<A, ReplaceOrderError>) =>
      effect.pipe(Effect.tapError(() => Effect.sync(() => transition({ type: 'FAILED' }))))

    const prepared = yield* failTransition(
      Effect.fromResult(buildAtomicStopReplaceRequest(input.request)).pipe(
        Effect.mapError(
          (cause) =>
            new ReplaceOrderError({
              kind: ReplaceOrderErrorKind.InvalidRequest,
              recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
              message: cause.message,
              retryable: false,
              sentToBroker: false,
              cause: safeCause({ cause, sensitiveValues }),
            }),
        ),
      ),
    )

    if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0)) {
      transition({ type: 'FAILED' })
      return yield* new ReplaceOrderError({
        kind: ReplaceOrderErrorKind.InvalidRequest,
        recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
        message: 'replaceOrder timeoutMs must be a positive integer',
        retryable: false,
        sentToBroker: false,
        brokerOrderId: prepared.brokerOrderId,
        clientOrderId: prepared.clientOrderId,
        requestHash: prepared.requestHash,
      })
    }

    const parentBrokerOrderId = resolveParentBrokerOrderId(input)
    if (parentBrokerOrderId !== undefined) {
      yield* failTransition(
        Effect.fromResult(decodeOrderId(parentBrokerOrderId)).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidRequest,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'parentBrokerOrderId must be a valid Alpaca order UUID',
                retryable: false,
                sentToBroker: false,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        ),
      )
    }

    const httpRequest = yield* failTransition(
      HttpClientRequest.bodyJson(
        HttpClientRequest.patch(replaceOrderUrl(connection, prepared.brokerOrderId), {
          acceptJson: true,
          headers: {
            'APCA-API-KEY-ID': key,
            'APCA-API-SECRET-KEY': secret,
          },
        }),
        prepared.body,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ReplaceOrderError({
              kind: ReplaceOrderErrorKind.InvalidRequest,
              recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
              message: 'atomic stop-leg replace request body cannot be encoded as JSON',
              retryable: false,
              sentToBroker: false,
              brokerOrderId: prepared.brokerOrderId,
              clientOrderId: prepared.clientOrderId,
              requestHash: prepared.requestHash,
              cause: safeCause({ cause, sensitiveValues }),
            }),
        ),
      ),
    )

    transition({ type: 'REQUEST_VALID' })
    const startedAtMs = yield* Clock.currentTimeMillis
    const deadlineAtMs = startedAtMs + timeoutMs

    const patchResult = yield* failTransition(
      Effect.gen(function* () {
        const response = yield* client.execute(httpRequest).pipe(
          withBrokerTransportDiagnostics('REPLACE'),
          withObservedStage('bayn.alpaca.replace.headers', {
            dependency: 'alpaca',
            operation: 'REPLACE',
            diagnosticOnly: true,
          }),
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.RetryableTransport,
                recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
                message: 'Alpaca atomic stop-leg replace failed before a response was available',
                retryable: true,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        const headers = yield* decodeResponseHeaders(response).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidResponse,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'Alpaca atomic stop-leg replace response headers are invalid',
                retryable: false,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                status: response.status,
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        const bodyText = yield* response.text.pipe(
          withObservedStage('bayn.alpaca.replace.body', {
            dependency: 'alpaca',
            operation: 'REPLACE',
            diagnosticOnly: true,
          }),
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.RetryableTransport,
                recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
                message: 'Alpaca atomic stop-leg replace response body could not be read',
                retryable: true,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                status: response.status,
                requestId: headers['x-request-id'],
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        const parsedJson = decodeJsonUnknown(bodyText)
        const contentHash = yield* Effect.fromResult(hashRawBody(bodyText, parsedJson)).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidResponse,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'Alpaca atomic stop-leg replace response cannot be canonically hashed',
                retryable: false,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                status: response.status,
                requestId: headers['x-request-id'],
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        const observedAt = yield* currentUtcInstant
        const evidence = yield* Effect.fromResult(
          responseEvidenceResult(headers, response.status, contentHash, observedAt),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidResponse,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'Alpaca atomic stop-leg replace rate-limit metadata is invalid',
                retryable: false,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                status: response.status,
                requestId: headers['x-request-id'],
                contentHash,
                observedAt,
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        yield* Effect.annotateCurrentSpan({
          'broker.operation': 'REPLACE',
          'broker.status': evidence.status,
          'broker.request_id': evidence.requestId,
          'broker.content_hash': evidence.contentHash,
          'broker.replace.request_hash': prepared.requestHash,
          ...(evidence.rateLimit?.remaining === undefined
            ? {}
            : { 'broker.ratelimit.remaining': evidence.rateLimit.remaining }),
          ...(evidence.rateLimit?.reset === undefined ? {} : { 'broker.ratelimit.reset': evidence.rateLimit.reset }),
        })

        if (response.status !== 200) {
          const classification = classifyStopReplaceHttpFailure(response.status, bodyText)
          const retryNotBefore =
            response.status === 429
              ? utcInstantFromEpochMillis(brokerReadBackoffUntil(response, yield* Clock.currentTimeMillis))
              : undefined
          return yield* new ReplaceOrderError({
            kind: errorKindForHttpClassification(classification),
            recoveryAction: classification.action,
            message: classification.message,
            retryable: classification.retryable,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            ...evidenceFields(evidence),
            ...(retryNotBefore === undefined ? {} : { retryNotBefore }),
            httpFailure: classification,
          })
        }

        if (Result.isFailure(parsedJson)) {
          return yield* new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.InvalidResponse,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: 'Alpaca atomic stop-leg replace 200 response body is not valid JSON',
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            ...evidenceFields(evidence),
            cause: safeCause({ cause: parsedJson.failure, sensitiveValues }),
          })
        }

        const decodedOrder = yield* Effect.fromResult(decodeOrder(parsedJson.success)).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidResponse,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'Alpaca atomic stop-leg replace response does not match the order schema',
                retryable: false,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                ...evidenceFields(evidence),
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        const replacementOrder = yield* Effect.fromResult(
          normalizeOrderResult(decodedOrder, connection.expectedAccountId, observedAt),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidResponse,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: 'Alpaca atomic stop-leg replace order violates the Bayn order contract',
                retryable: false,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                ...evidenceFields(evidence),
                cause: safeCause({ cause, sensitiveValues }),
              }),
          ),
        )

        return { replacementOrder, patchEvidence: evidence }
      }).pipe(
        Effect.timeout(timeoutMs),
        Effect.mapError((cause) =>
          cause instanceof ReplaceOrderError
            ? cause
            : new ReplaceOrderError({
                kind: Cause.isTimeoutError(cause)
                  ? ReplaceOrderErrorKind.Timeout
                  : ReplaceOrderErrorKind.RetryableTransport,
                recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
                message: Cause.isTimeoutError(cause)
                  ? `Alpaca atomic stop-leg replace exceeded its ${timeoutMs}ms deadline`
                  : 'Alpaca atomic stop-leg replace failed unexpectedly',
                retryable: true,
                sentToBroker: true,
                brokerOrderId: prepared.brokerOrderId,
                clientOrderId: prepared.clientOrderId,
                requestHash: prepared.requestHash,
                cause: safeCause({ cause, sensitiveValues }),
              }),
        ),
      ),
    )

    transition({ type: 'PATCH_ACCEPTED' })
    const readbackBudgetMs = deadlineAtMs - (yield* Clock.currentTimeMillis)
    if (readbackBudgetMs <= 0) {
      transition({ type: 'FAILED' })
      return yield* new ReplaceOrderError({
        kind: ReplaceOrderErrorKind.ReadbackFailed,
        recoveryAction: StopReplaceHttpRecoveryAction.RetryableTransport,
        message: `Alpaca replace-order prior-stop readback exceeded its ${timeoutMs}ms deadline`,
        retryable: true,
        sentToBroker: true,
        brokerOrderId: prepared.brokerOrderId,
        clientOrderId: prepared.clientOrderId,
        requestHash: prepared.requestHash,
        ...evidenceFields(patchResult.patchEvidence),
      })
    }

    const readPriorStop = readOrderForLineage(
      connection,
      client,
      { key, secret },
      sensitiveValues,
      prepared,
      prepared.brokerOrderId,
      false,
      readbackBudgetMs,
      timeoutMs,
      'prior-stop',
    )
    const readbacks: Effect.Effect<
      {
        readonly priorReadback: { readonly order: Order; readonly evidence: ReadEvidence }
        readonly parentReadback: { readonly order: Order; readonly evidence: ReadEvidence } | undefined
      },
      ReplaceOrderError
    > =
      parentBrokerOrderId === undefined
        ? readPriorStop.pipe(Effect.map((priorReadback) => ({ priorReadback, parentReadback: undefined })))
        : Effect.all(
            {
              priorReadback: readPriorStop,
              parentReadback: readOrderForLineage(
                connection,
                client,
                { key, secret },
                sensitiveValues,
                prepared,
                parentBrokerOrderId,
                true,
                readbackBudgetMs,
                timeoutMs,
                'parent-group',
              ),
            },
            { concurrency: 2 },
          )
    const { priorReadback, parentReadback } = yield* failTransition(readbacks)

    transition({ type: 'READBACK_COMPLETED' })
    let priorStop = priorReadback.order
    let replacementStop = patchResult.replacementOrder
    let takeProfitLeg: Order | undefined
    let parentReadbackEvidence: ReadEvidence | undefined

    if (parentReadback !== undefined) {
      parentReadbackEvidence = parentReadback.evidence
      const parentOrder = parentReadback.order
      const childLegs = parentOrder.legs ?? []
      const nestedReplacement = childLegs.find((leg) => leg.brokerOrderId === replacementStop.brokerOrderId)

      if (parentOrder.orderClass === OrderClass.OneCancelsOther) {
        takeProfitLeg = parentOrder
      } else if (parentOrder.orderClass === OrderClass.Bracket) {
        takeProfitLeg =
          input.priorTakeProfitLeg !== undefined
            ? childLegs.find((leg) => leg.brokerOrderId === input.priorTakeProfitLeg?.brokerOrderId)
            : childLegs.find((leg) => leg.orderType === OrderType.Limit)
      }

      if (nestedReplacement !== undefined) {
        if (!nestedLegMatchesPatchResponse(replacementStop, nestedReplacement)) {
          transition({ type: 'FAILED' })
          return yield* new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.LineageVerificationFailed,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: 'nested parent readback replacement leg disagrees with the PATCH response order terms',
            retryable: false,
            sentToBroker: true,
            brokerOrderId: prepared.brokerOrderId,
            clientOrderId: prepared.clientOrderId,
            requestHash: prepared.requestHash,
            ...evidenceFields(patchResult.patchEvidence),
            lineageReason: 'BROKEN_OCO_LINKAGE',
          })
        }
        replacementStop = nestedReplacement
        if (
          priorStop.parentBrokerOrderId === undefined &&
          priorStop.replacedBy === nestedReplacement.brokerOrderId &&
          nestedReplacement.replaces === priorStop.brokerOrderId
        ) {
          priorStop = { ...priorStop, parentBrokerOrderId: parentOrder.brokerOrderId }
        }
      }
    }

    const lineage = yield* failTransition(
      Effect.fromResult(
        verifyReplacedStopLineage({
          request: prepared,
          priorStop,
          replacementStop,
          ...(input.expectedQuantityAtoms === undefined ? {} : { expectedQuantityAtoms: input.expectedQuantityAtoms }),
          ...(takeProfitLeg === undefined ? {} : { takeProfitLeg }),
          ...(input.priorTakeProfitLeg === undefined ? {} : { priorTakeProfitLeg: input.priorTakeProfitLeg }),
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ReplaceOrderError({
              kind: ReplaceOrderErrorKind.LineageVerificationFailed,
              recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
              message: cause.message,
              retryable: false,
              sentToBroker: true,
              brokerOrderId: prepared.brokerOrderId,
              clientOrderId: prepared.clientOrderId,
              requestHash: prepared.requestHash,
              ...evidenceFields(patchResult.patchEvidence),
              lineageReason: cause.reason,
              cause: safeCause({ cause, sensitiveValues }),
            }),
        ),
      ),
    )

    transition({ type: 'LINEAGE_VERIFIED' })
    return {
      request: prepared,
      priorStop,
      replacementStop,
      ...(takeProfitLeg === undefined ? {} : { takeProfitLeg }),
      lineage,
      patchEvidence: patchResult.patchEvidence,
      priorReadbackEvidence: priorReadback.evidence,
      ...(parentReadbackEvidence === undefined ? {} : { parentReadbackEvidence }),
    }
  }).pipe(
    Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders),
    withObservedStage('bayn.alpaca.replace', { dependency: 'alpaca', operation: 'REPLACE' }),
    Effect.annotateLogs({ operation: 'REPLACE' }),
    Effect.withSpan('broker.replace', { attributes: { 'broker.system': 'alpaca', 'broker.operation': 'REPLACE' } }),
  )

export const makeAlpacaOrderReplaceClient = (
  connection: BrokerConnection,
): Effect.Effect<AlpacaOrderReplaceClientShape, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    return {
      replaceOrder: (input: ReplaceStopOrderInput) => replaceOrder(connection, client, input),
    } satisfies AlpacaOrderReplaceClientShape
  })
