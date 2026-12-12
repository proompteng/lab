import { Cause, Clock, Effect, Result, identity } from 'effect'
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import type { ExecutionAuthority } from '../../execution/authority'
import type { Intent } from '../../execution/contracts'
import { currentUtcInstant } from '../../time'
import type { BrokerSessionShape } from '../alpaca/session'
import { ResponseHeadersSchema, redactedHeaders, responseParseOptions } from '../alpaca/model'
import { replaceOrder, type ReplaceStopOrderInput } from '../alpaca/client'
import { cancelOrderUrl, submitOrderUrl } from '../alpaca/requests'
import { withBrokerTransportDiagnostics } from '../alpaca/transport-diagnostics'
import {
  classifyCancelResponse,
  classifySubmitResponse,
  orderRequestRequiresFractionalTrading,
  prepareCancel,
  prepareSubmit,
  resolveMutationCapability,
} from './decisions'
import {
  BrokerMutationError,
  MutationOperation,
  invalidRequest,
  unknownOutcome,
  type BrokerMutationShape,
  type MutationEvidence,
} from './model'
import { withObservedStage } from '../../telemetry'

import { SubmissionDenialReason } from '../../execution/submission-denial'

const decodeHeaders = HttpClientResponse.schemaHeaders(ResponseHeadersSchema, responseParseOptions)

const credentials = (key: string, secret: string) => ({
  'APCA-API-KEY-ID': key,
  'APCA-API-SECRET-KEY': secret,
})

const elapsed = (start: bigint, end: bigint) => Math.max(0, Number(end - start) / 1_000_000)

interface ObservedMutationResponse {
  status?: number
  requestId?: string
  contentHash?: string
  response?: { readonly observedAt: string; readonly monotonicAt: bigint }
}

interface MutationObservationCallbacks {
  readonly markRequest: Effect.Effect<void>
  readonly markResponse: typeof currentUtcInstant
  readonly noteResponse: (fact: {
    readonly status?: number
    readonly requestId?: string
    readonly contentHash?: string
  }) => void
}

const withDeadline = <A extends { readonly evidence: MutationEvidence }, E>(
  operation: MutationOperation,
  requestHash: string,
  timeoutMs: number,
  effect: (callbacks: MutationObservationCallbacks) => Effect.Effect<A, E>,
): Effect.Effect<A, BrokerMutationError> =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const startedAt = yield* currentUtcInstant
    let requestDispatchedAt: string | null = null
    const observed: ObservedMutationResponse = {}
    const markRequest = currentUtcInstant.pipe(
      Effect.map((at) => {
        requestDispatchedAt = at
      }),
    )
    const noteResponse: MutationObservationCallbacks['noteResponse'] = (fact) => {
      if (fact.status !== undefined) observed.status = fact.status
      if (fact.requestId !== undefined) observed.requestId = fact.requestId
      if (fact.contentHash !== undefined) observed.contentHash = fact.contentHash
    }
    const markResponse = currentUtcInstant.pipe(
      Effect.tap((observedAt) =>
        Effect.sync(() => {
          observed.response = { observedAt, monotonicAt: clock.monotonicTimeNanosUnsafe() }
        }).pipe(Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void))),
      ),
    )
    return yield* Effect.gen(function* () {
      const result = yield* effect({ markRequest, markResponse, noteResponse }).pipe(
        Effect.timeout(`${timeoutMs} millis`),
        Effect.mapError((cause) =>
          cause instanceof BrokerMutationError
            ? cause
            : unknownOutcome({
                operation,
                message: Cause.isTimeoutError(cause)
                  ? `Alpaca ${operation.toLowerCase()} exceeded its ${timeoutMs}ms deadline`
                  : `Alpaca ${operation.toLowerCase()} outcome is unknown because no valid response was available`,
                requestHash,
                cause,
              }),
        ),
        Effect.result,
      )
      const completedAt = yield* currentUtcInstant
      const routing = { startedAt, requestDispatchedAt, completedAt }
      if (Result.isFailure(result)) {
        const error = result.failure
        return yield* new BrokerMutationError({
          operation: error.operation,
          failure: error.failure,
          outcome: error.outcome,
          message: error.message,
          ...(error.requestHash === undefined ? {} : { requestHash: error.requestHash }),
          ...(error.brokerOrderId === undefined ? {} : { brokerOrderId: error.brokerOrderId }),
          ...(error.brokerCode === undefined ? {} : { brokerCode: error.brokerCode }),
          ...(error.denialReason === undefined ? {} : { denialReason: error.denialReason }),
          ...(error.cause === undefined ? {} : { cause: error.cause }),
          evidence: { ...error.evidence, observedAt: completedAt, routing },
        })
      }
      return { ...result.success, evidence: { ...result.success.evidence, observedAt: completedAt, routing } }
    }).pipe(
      Effect.onExit(() =>
        Effect.gen(function* () {
          const attributes: Record<string, string | number> = {
            ...(observed.status === undefined ? {} : { 'broker.status': observed.status }),
            ...(observed.requestId === undefined ? {} : { 'broker.request_id': observed.requestId }),
            ...(observed.contentHash === undefined ? {} : { 'broker.content_hash': observed.contentHash }),
            ...(observed.response === undefined
              ? {}
              : {
                  'broker.mutation.response_observed_at': observed.response.observedAt,
                  'broker.mutation.after_response_ms': elapsed(
                    observed.response.monotonicAt,
                    clock.monotonicTimeNanosUnsafe(),
                  ),
                }),
          }
          if (Object.keys(attributes).length > 0) yield* Effect.annotateCurrentSpan(attributes)
        }).pipe(Effect.ignoreCause),
      ),
    )
  }).pipe(
    withObservedStage('bayn.alpaca.mutation', {
      dependency: 'alpaca',
      operation,
      attributes: {
        'broker.operation': operation,
        'broker.mutation.request_hash': requestHash,
      },
    }),
  )

const responseHeaders = (
  operation: MutationOperation,
  requestHash: string,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<{ readonly 'x-request-id': string }, BrokerMutationError> =>
  decodeHeaders(response).pipe(
    Effect.mapError((cause) =>
      unknownOutcome({
        operation,
        message: `Alpaca ${operation.toLowerCase()} response headers are invalid`,
        requestHash,
        evidence: { status: response.status },
        cause,
      }),
    ),
  )

const readSubmitBody = (
  requestHash: string,
  response: HttpClientResponse.HttpClientResponse,
  headers: { readonly 'x-request-id': string },
): Effect.Effect<unknown, BrokerMutationError> =>
  response.json.pipe(
    Effect.mapError((cause) =>
      unknownOutcome({
        operation: MutationOperation.Submit,
        message: 'Alpaca submit response body is not valid JSON',
        requestHash,
        evidence: { status: response.status, requestId: headers['x-request-id'] },
        cause,
      }),
    ),
  )

const readCancelBody = (
  requestHash: string,
  response: HttpClientResponse.HttpClientResponse,
  headers: { readonly 'x-request-id': string },
): Effect.Effect<string | undefined, BrokerMutationError> =>
  response.status === 204
    ? Effect.as(Effect.void, undefined)
    : response.text.pipe(
        Effect.mapError((cause) =>
          unknownOutcome({
            operation: MutationOperation.Cancel,
            message: 'Alpaca cancel response body could not be read',
            requestHash,
            evidence: { status: response.status, requestId: headers['x-request-id'] },
            cause,
          }),
        ),
      )

export const makeMutation = (
  session: BrokerSessionShape,
  authority: ExecutionAuthority,
  client: HttpClient.HttpClient,
): Effect.Effect<BrokerMutationShape, BrokerMutationError> =>
  Effect.gen(function* () {
    const runtime = yield* Effect.fromResult(resolveMutationCapability(session, authority))
    const withMutation = session.read.projection?.withMutation ?? identity

    const submit = Effect.fn('BrokerMutation.submit', {
      attributes: { 'broker.system': 'alpaca', 'broker.operation': MutationOperation.Submit },
    })(
      function* (input: Intent) {
        const prepared = yield* Effect.fromResult(prepareSubmit(input, runtime.expectedAccountId))
        if (!runtime.fractionalTrading && orderRequestRequiresFractionalTrading(prepared.request)) {
          return yield* invalidRequest({
            operation: MutationOperation.Submit,
            message: 'order requires fractional trading but the broker account configuration disables it',
            denialReason: SubmissionDenialReason.FractionalTradingDisabled,
          })
        }
        const request = yield* HttpClientRequest.bodyJson(
          HttpClientRequest.post(submitOrderUrl(runtime.connection), {
            acceptJson: true,
            headers: credentials(runtime.key, runtime.secret),
          }),
          prepared.request,
        ).pipe(
          Effect.mapError((cause) =>
            invalidRequest({
              operation: MutationOperation.Submit,
              message: 'order request cannot be encoded',
              cause,
              denialReason: SubmissionDenialReason.RequestEncoding,
            }),
          ),
        )
        return yield* withDeadline(
          MutationOperation.Submit,
          prepared.requestHash,
          runtime.operationTimeoutMs,
          ({ markRequest, markResponse, noteResponse }) =>
            Effect.gen(function* () {
              yield* markRequest
              const operation = MutationOperation.Submit
              const response = yield* client.execute(request).pipe(
                withBrokerTransportDiagnostics(operation),
                withObservedStage('bayn.alpaca.mutation.headers', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              noteResponse({ status: response.status })
              const headers = yield* responseHeaders(MutationOperation.Submit, prepared.requestHash, response)
              noteResponse({ requestId: headers['x-request-id'] })
              const body = yield* readSubmitBody(prepared.requestHash, response, headers).pipe(
                withObservedStage('bayn.alpaca.mutation.body', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              const observedAt = yield* markResponse
              const classified = classifySubmitResponse({
                ...prepared,
                status: response.status,
                requestId: headers['x-request-id'],
                body,
                observedAt,
              })
              const contentHash = Result.isSuccess(classified)
                ? classified.success.evidence.contentHash
                : classified.failure.evidence?.contentHash
              if (contentHash !== undefined) noteResponse({ contentHash })
              return yield* Effect.fromResult(classified)
            }).pipe(withMutation),
        )
      },
      (effect) => effect.pipe(Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders)),
    )

    const cancel = Effect.fn('BrokerMutation.cancel', {
      attributes: { 'broker.system': 'alpaca', 'broker.operation': MutationOperation.Cancel },
    })(
      function* (input: string) {
        const prepared = yield* Effect.fromResult(prepareCancel(input))
        const request = HttpClientRequest.delete(cancelOrderUrl(runtime.connection, prepared.brokerOrderId), {
          headers: credentials(runtime.key, runtime.secret),
        })
        return yield* withDeadline(
          MutationOperation.Cancel,
          prepared.requestHash,
          runtime.operationTimeoutMs,
          ({ markRequest, markResponse, noteResponse }) =>
            Effect.gen(function* () {
              yield* markRequest
              const operation = MutationOperation.Cancel
              const response = yield* client.execute(request).pipe(
                withBrokerTransportDiagnostics(operation),
                withObservedStage('bayn.alpaca.mutation.headers', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              noteResponse({ status: response.status })
              const headers = yield* responseHeaders(MutationOperation.Cancel, prepared.requestHash, response)
              noteResponse({ requestId: headers['x-request-id'] })
              const body = yield* readCancelBody(prepared.requestHash, response, headers).pipe(
                withObservedStage('bayn.alpaca.mutation.body', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              const observedAt = yield* markResponse
              const classified = classifyCancelResponse({
                ...prepared,
                status: response.status,
                requestId: headers['x-request-id'],
                ...(body === undefined ? {} : { body }),
                observedAt,
              })
              const contentHash = Result.isSuccess(classified)
                ? classified.success.evidence.contentHash
                : classified.failure.evidence?.contentHash
              if (contentHash !== undefined) noteResponse({ contentHash })
              return yield* Effect.fromResult(classified)
            }).pipe(withMutation),
        )
      },
      (effect) => effect.pipe(Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders)),
    )

    const replaceStopOrder = (input: ReplaceStopOrderInput) =>
      replaceOrder(runtime.connection, client, input).pipe(withMutation)

    return {
      submit,
      cancel,
      replaceStopOrder,
      orderById: session.read.orderById,
      orderByClientId: session.read.orderByClientId,
    }
  })
