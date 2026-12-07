import { Cause, Clock, Effect, Result, identity } from 'effect'
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import type { ExecutionAuthority } from '../../execution/authority'
import type { Intent } from '../../execution/contracts'
import { currentUtcInstant } from '../../time'
import type { BrokerSessionShape } from '../alpaca/session'
import { ResponseHeadersSchema, redactedHeaders, responseParseOptions } from '../alpaca/model'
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

const withDeadline = <A extends { readonly evidence: MutationEvidence }, E>(
  operation: MutationOperation,
  requestHash: string,
  timeoutMs: number,
  effect: (markRequest: Effect.Effect<void>, markResponse: typeof currentUtcInstant) => Effect.Effect<A, E>,
): Effect.Effect<A, BrokerMutationError> =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const startedAt = yield* currentUtcInstant
    let requestDispatchedAt: string | null = null
    const timing: { response?: { observedAt: string; monotonicAt: bigint } } = {}
    const markRequest = currentUtcInstant.pipe(
      Effect.map((at) => {
        requestDispatchedAt = at
      }),
    )
    const markResponse = currentUtcInstant.pipe(
      Effect.tap((observedAt) =>
        Effect.sync(() => {
          timing.response = { observedAt, monotonicAt: clock.monotonicTimeNanosUnsafe() }
        }).pipe(Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void))),
      ),
    )
    const result = yield* effect(markRequest, markResponse).pipe(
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
    const observedResponse = timing.response
    if (observedResponse !== undefined)
      yield* Effect.suspend(() =>
        Effect.annotateCurrentSpan({
          'broker.mutation.response_observed_at': observedResponse.observedAt,
          'broker.mutation.after_response_ms': Math.max(
            0,
            Number(clock.monotonicTimeNanosUnsafe() - observedResponse.monotonicAt) / 1_000_000,
          ),
        }),
      ).pipe(Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void)))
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
    withObservedStage('bayn.alpaca.mutation', {
      dependency: 'alpaca',
      operation,
      attributes: { 'broker.mutation.request_hash': requestHash },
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
          (markRequest, markResponse) =>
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
              const headers = yield* responseHeaders(MutationOperation.Submit, prepared.requestHash, response)
              const body = yield* readSubmitBody(prepared.requestHash, response, headers).pipe(
                withObservedStage('bayn.alpaca.mutation.body', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              const observedAt = yield* markResponse
              return yield* Effect.fromResult(
                classifySubmitResponse({
                  ...prepared,
                  status: response.status,
                  requestId: headers['x-request-id'],
                  body,
                  observedAt,
                }),
              )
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
          (markRequest, markResponse) =>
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
              const headers = yield* responseHeaders(MutationOperation.Cancel, prepared.requestHash, response)
              const body = yield* readCancelBody(prepared.requestHash, response, headers).pipe(
                withObservedStage('bayn.alpaca.mutation.body', {
                  dependency: 'alpaca',
                  operation,
                  diagnosticOnly: true,
                }),
              )
              const observedAt = yield* markResponse
              return yield* Effect.fromResult(
                classifyCancelResponse({
                  ...prepared,
                  status: response.status,
                  requestId: headers['x-request-id'],
                  ...(body === undefined ? {} : { body }),
                  observedAt,
                }),
              )
            }).pipe(withMutation),
        )
      },
      (effect) => effect.pipe(Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders)),
    )

    return {
      submit,
      cancel,
      orderById: session.read.orderById,
      orderByClientId: session.read.orderByClientId,
    }
  })
