import { parentPort } from 'node:worker_threads'
import { NodeRuntime } from '@effect/platform-node'
import { Cause, Effect, Layer, Logger, Match, Queue, Result, Schema } from 'effect'

import { attachVerifiedFrozenCanonicalBytes, canonicalJsonEqualV1, sha256 } from './hash'
import { retainCompactOwnedWorkerEntryTarget, retainOwnedWorkerEntryTarget } from './jev/decision'
import type { JevExitTarget } from './jev/exit'
import { decodeAndInternFrozenOrders } from './reconciliation/broker-model'
import {
  ExecutionMarketDataBindingSchema,
  retainCompactOwnedWorkerExitTarget,
  type ExecutionMarketDataBinding,
} from './shadow-decision-contract'
import {
  ExecutionMarketDataBindingBase,
  markOwnedExecutionMarketDataBinding,
} from './shadow-decision-contract/market-data-binding'
import { strictParseOptions } from './schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from './shadow-decision'
import { sampleRuntimeMemory } from './telemetry-memory'
import type {
  DecisionConstructionJob,
  DecisionConstructionReply,
  DecisionConstructionRequest,
  DecisionConstructionResponse,
  OwnedWorkerPayloadDigest,
} from './decision-construction'

const decodeExecutionMarketDataBinding = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingSchema,
  strictParseOptions,
)
const decodeCompactExecutionMarketDataBinding = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingBase,
  strictParseOptions,
)

export const constructDecision = (request: DecisionConstructionRequest) =>
  Match.value(request).pipe(
    Match.tagsExhaustive({
      Observe: ({ input }) =>
        constructObserveShadowDecision(input).pipe(
          Effect.map((document): DecisionConstructionResponse => ({ _tag: 'Observed', document })),
        ),
      Execution: ({ input }) =>
        constructExecutionDecision(input).pipe(
          Effect.map((document): DecisionConstructionResponse => ({ _tag: 'Executed', document })),
        ),
    }),
    Effect.catchCause((cause) => {
      const failure = Cause.findError(cause)
      return Effect.succeed<DecisionConstructionResponse>(
        Result.isSuccess(failure) && !Cause.hasDies(cause)
          ? {
              _tag: 'Failure',
              failure: failure.success.failure,
              message: failure.success.message,
              cause: Cause.pretty(cause),
            }
          : { _tag: 'Defect', cause: Cause.squash(cause) },
      )
    }),
  )

const retainCompactOwnedDecisionMarketData = (
  input: unknown,
  transport: OwnedWorkerPayloadDigest,
  strippedEqualManifest: boolean | undefined,
): ExecutionMarketDataBinding | undefined => {
  if (!(transport.canonicalBytes instanceof Uint8Array) || typeof transport.hash !== 'string') return undefined
  if (sha256(transport.canonicalBytes) !== transport.hash) return undefined
  const decoded =
    strippedEqualManifest === true
      ? decodeCompactExecutionMarketDataBinding(input)
      : decodeExecutionMarketDataBinding(input)
  if (Result.isFailure(decoded)) return undefined
  const owned = markOwnedExecutionMarketDataBinding(decoded.success as ExecutionMarketDataBinding)
  if (!attachVerifiedFrozenCanonicalBytes(owned, transport.canonicalBytes, transport.hash)) return undefined
  return owned
}

const withOwnedWorkerEntryTarget = (
  request: DecisionConstructionRequest,
  ownedTargetTransport: OwnedWorkerPayloadDigest | undefined,
): {
  readonly request: DecisionConstructionRequest
  readonly ownedTarget?: ReturnType<typeof retainOwnedWorkerEntryTarget>
  readonly invalidTransport?: true
} => {
  if (ownedTargetTransport !== undefined) {
    const target = retainCompactOwnedWorkerEntryTarget(
      request.input.compiledDecision,
      ownedTargetTransport.canonicalBytes,
      ownedTargetTransport.hash,
    )
    if (target === undefined) return { request, invalidTransport: true }
    return {
      request:
        request._tag === 'Observe'
          ? { _tag: 'Observe', input: { ...request.input, compiledDecision: target } }
          : { _tag: 'Execution', input: { ...request.input, compiledDecision: target } },
      ownedTarget: target,
    }
  }
  const target = retainOwnedWorkerEntryTarget(request.input.compiledDecision)
  if (target === undefined) return { request }
  return {
    request:
      request._tag === 'Observe'
        ? { _tag: 'Observe', input: { ...request.input, compiledDecision: target } }
        : { _tag: 'Execution', input: { ...request.input, compiledDecision: target } },
    ownedTarget: target,
  }
}

const withOwnedWorkerExitTarget = (
  request: DecisionConstructionRequest,
  ownedTargetTransport: OwnedWorkerPayloadDigest | undefined,
): {
  readonly request: DecisionConstructionRequest
  readonly ownedTarget?: JevExitTarget
  readonly invalidTransport?: true
} => {
  if (ownedTargetTransport === undefined) return { request, invalidTransport: true }
  const target = retainCompactOwnedWorkerExitTarget(
    request.input.compiledDecision,
    ownedTargetTransport.canonicalBytes,
    ownedTargetTransport.hash,
  )
  if (target === undefined) return { request, invalidTransport: true }
  return {
    request:
      request._tag === 'Observe'
        ? { _tag: 'Observe', input: { ...request.input, compiledDecision: target } }
        : { _tag: 'Execution', input: { ...request.input, compiledDecision: target } },
    ownedTarget: target,
  }
}

const preInternWorkerOrders = (
  request: DecisionConstructionRequest,
  sharedExitPortfolioOrders: boolean | undefined,
): DecisionConstructionRequest => {
  let nextInput = request.input
  const plannerInput = nextInput.plannerInput
  const rawPlannerOrders = plannerInput?.brokerState?.orders
  if (Array.isArray(rawPlannerOrders) && rawPlannerOrders.length > 0) {
    const interned = decodeAndInternFrozenOrders(rawPlannerOrders)
    if (Result.isSuccess(interned) && interned.success !== rawPlannerOrders) {
      nextInput = {
        ...nextInput,
        plannerInput: {
          ...plannerInput,
          brokerState: {
            ...plannerInput.brokerState,
            orders: interned.success,
          },
        },
      }
    }
  }
  if (sharedExitPortfolioOrders !== true) {
    const compiled: unknown = nextInput.compiledDecision
    if (
      typeof compiled === 'object' &&
      compiled !== null &&
      'schemaVersion' in compiled &&
      compiled.schemaVersion === 'bayn.jev-exit-target.v5' &&
      'evidence' in compiled &&
      typeof compiled.evidence === 'object' &&
      compiled.evidence !== null &&
      'portfolio' in compiled.evidence &&
      typeof compiled.evidence.portfolio === 'object' &&
      compiled.evidence.portfolio !== null &&
      'brokerState' in compiled.evidence.portfolio &&
      typeof compiled.evidence.portfolio.brokerState === 'object' &&
      compiled.evidence.portfolio.brokerState !== null
    ) {
      const portfolio = compiled.evidence.portfolio as Record<string, unknown>
      const brokerState = portfolio['brokerState'] as Record<string, unknown>
      const rawExitOrders = brokerState['orders']
      if (Array.isArray(rawExitOrders) && rawExitOrders.length > 0) {
        const internedExit = decodeAndInternFrozenOrders(rawExitOrders)
        if (Result.isSuccess(internedExit) && internedExit.success !== rawExitOrders) {
          nextInput = {
            ...nextInput,
            compiledDecision: {
              ...compiled,
              evidence: {
                ...compiled.evidence,
                portfolio: {
                  ...portfolio,
                  brokerState: {
                    ...brokerState,
                    orders: internedExit.success,
                  },
                },
              },
            } as unknown as typeof nextInput.compiledDecision,
          }
        }
      }
    }
  }
  if (nextInput === request.input) return request
  return request._tag === 'Observe'
    ? { _tag: 'Observe', input: nextInput as typeof request.input }
    : { _tag: 'Execution', input: nextInput as typeof request.input }
}

const withOwnedWorkerDecisionMarketData = (
  request: DecisionConstructionRequest,
  transport: OwnedWorkerPayloadDigest | undefined,
  strippedEqualManifest: boolean | undefined,
): {
  readonly request: DecisionConstructionRequest
  readonly ownedDecisionMarketData?: ExecutionMarketDataBinding
  readonly invalidTransport?: true
} => {
  if (transport === undefined) return { request }
  const binding = retainCompactOwnedDecisionMarketData(
    request.input.decisionMarketData,
    transport,
    strippedEqualManifest,
  )
  if (binding === undefined) return { request, invalidTransport: true }
  return {
    request:
      request._tag === 'Observe'
        ? { _tag: 'Observe', input: { ...request.input, decisionMarketData: binding } }
        : { _tag: 'Execution', input: { ...request.input, decisionMarketData: binding } },
    ownedDecisionMarketData: binding,
  }
}

const restoreSharedOrderArrays = (
  request: DecisionConstructionRequest,
  sharedOrderRiskIndices: readonly number[] | undefined,
  sharedObservationOrders: boolean | undefined,
  sharedExitPortfolioOrders: boolean | undefined,
): DecisionConstructionRequest => {
  const plannerOrders = request.input.plannerInput?.brokerState?.orders
  if (!Array.isArray(plannerOrders)) return request
  let nextInput = request.input
  if (
    sharedOrderRiskIndices !== undefined &&
    sharedOrderRiskIndices.length > 0 &&
    Array.isArray(nextInput.riskInputs)
  ) {
    const restored = [...nextInput.riskInputs]
    for (const index of sharedOrderRiskIndices) {
      const riskInput = restored[index]
      if (riskInput === undefined || riskInput.state === undefined) continue
      restored[index] = { ...riskInput, state: { ...riskInput.state, orders: plannerOrders } }
    }
    nextInput = { ...nextInput, riskInputs: restored }
  }
  if (sharedObservationOrders === true) {
    const compiled: unknown = nextInput.compiledDecision
    if (
      typeof compiled === 'object' &&
      compiled !== null &&
      'evidence' in compiled &&
      typeof compiled.evidence === 'object' &&
      compiled.evidence !== null &&
      'observation' in compiled.evidence &&
      typeof compiled.evidence.observation === 'object' &&
      compiled.evidence.observation !== null &&
      'portfolio' in compiled.evidence.observation &&
      typeof compiled.evidence.observation.portfolio === 'object' &&
      compiled.evidence.observation.portfolio !== null &&
      'brokerState' in compiled.evidence.observation.portfolio &&
      typeof compiled.evidence.observation.portfolio.brokerState === 'object' &&
      compiled.evidence.observation.portfolio.brokerState !== null
    ) {
      const obs = compiled.evidence.observation as Record<string, unknown>
      const portfolio = obs['portfolio'] as Record<string, unknown>
      const brokerState = portfolio['brokerState'] as Record<string, unknown>
      nextInput = {
        ...nextInput,
        compiledDecision: {
          ...compiled,
          evidence: {
            ...compiled.evidence,
            observation: {
              ...obs,
              portfolio: {
                ...portfolio,
                brokerState: {
                  ...brokerState,
                  orders: plannerOrders,
                },
              },
            },
          },
        } as unknown as typeof nextInput.compiledDecision,
      }
    }
  }
  if (sharedExitPortfolioOrders === true) {
    const compiled: unknown = nextInput.compiledDecision
    if (
      typeof compiled === 'object' &&
      compiled !== null &&
      'schemaVersion' in compiled &&
      compiled.schemaVersion === 'bayn.jev-exit-target.v5' &&
      'evidence' in compiled &&
      typeof compiled.evidence === 'object' &&
      compiled.evidence !== null &&
      'portfolio' in compiled.evidence &&
      typeof compiled.evidence.portfolio === 'object' &&
      compiled.evidence.portfolio !== null &&
      'brokerState' in compiled.evidence.portfolio &&
      typeof compiled.evidence.portfolio.brokerState === 'object' &&
      compiled.evidence.portfolio.brokerState !== null
    ) {
      const portfolio = compiled.evidence.portfolio as Record<string, unknown>
      const brokerState = portfolio['brokerState'] as Record<string, unknown>
      nextInput = {
        ...nextInput,
        compiledDecision: {
          ...compiled,
          evidence: {
            ...compiled.evidence,
            portfolio: {
              ...portfolio,
              brokerState: {
                ...brokerState,
                orders: plannerOrders,
              },
            },
          },
        } as unknown as typeof nextInput.compiledDecision,
      }
    }
  }
  if (nextInput === request.input) return request
  return request._tag === 'Observe'
    ? { _tag: 'Observe', input: nextInput as typeof request.input }
    : { _tag: 'Execution', input: nextInput as typeof request.input }
}

if (parentPort !== null) {
  const port = parentPort
  const requests = Effect.gen(function* () {
    const queue = yield* Queue.unbounded<DecisionConstructionJob>()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const receive = (job: DecisionConstructionJob) => {
          Queue.offerUnsafe(queue, job)
        }
        port.on('message', receive)
        return receive
      }),
      (receive) =>
        Effect.sync(() => {
          port.off('message', receive)
        }),
    )
    return yield* Effect.forever(
      Queue.take(queue).pipe(
        Effect.flatMap(
          ({
            id,
            request,
            ownedEntryTarget,
            ownedExitTarget,
            omitExitTargetHash,
            ownedTargetTransport,
            sharedObservationOrders,
            sharedExitPortfolioOrders,
            ownedDecisionMarketDataTransport,
            strippedEqualManifest,
            sharedOrderRiskIndices,
          }) => {
            const internedRequest = preInternWorkerOrders(request, sharedExitPortfolioOrders)
            const withOrders = restoreSharedOrderArrays(
              internedRequest,
              sharedOrderRiskIndices,
              sharedObservationOrders,
              sharedExitPortfolioOrders,
            )
            const withTarget =
              ownedEntryTarget === true
                ? withOwnedWorkerEntryTarget(withOrders, ownedTargetTransport)
                : ownedExitTarget === true
                  ? withOwnedWorkerExitTarget(withOrders, ownedTargetTransport)
                  : { request: withOrders, ownedTarget: undefined, invalidTransport: undefined }
            const withMarketData =
              withTarget.invalidTransport === true
                ? { request: withTarget.request, ownedDecisionMarketData: undefined, invalidTransport: true as const }
                : withOwnedWorkerDecisionMarketData(
                    withTarget.request,
                    ownedDecisionMarketDataTransport,
                    strippedEqualManifest,
                  )
            const responseEffect: Effect.Effect<DecisionConstructionResponse> =
              withTarget.invalidTransport === true
                ? Effect.succeed<DecisionConstructionResponse>({
                    _tag: 'Failure',
                    failure: 'contract',
                    message:
                      ownedExitTarget === true
                        ? 'compact owned worker exit target failed integrity verification'
                        : 'compact owned worker entry target failed integrity verification',
                    cause: 'ownedTargetTransport mismatch',
                  })
                : withMarketData.invalidTransport === true
                  ? Effect.succeed<DecisionConstructionResponse>({
                      _tag: 'Failure',
                      failure: 'contract',
                      message: 'compact owned worker decision market data failed integrity verification',
                      cause: 'ownedDecisionMarketDataTransport mismatch',
                    })
                  : constructDecision(withMarketData.request)
            return responseEffect.pipe(
              Effect.flatMap((response) =>
                sampleRuntimeMemory.pipe(
                  Effect.flatMap((memory) =>
                    Effect.sync(() => {
                      let wireResponse: DecisionConstructionResponse = response
                      if (response._tag === 'Executed') {
                        const omitTarget =
                          (withTarget.ownedTarget !== undefined &&
                            response.document.strategyDecision === withTarget.ownedTarget) ||
                          (omitExitTargetHash !== undefined &&
                            response.document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' &&
                            response.document.bindings.strategyDecisionHash === omitExitTargetHash)
                        const omitMarketData =
                          withMarketData.ownedDecisionMarketData !== undefined &&
                          response.document.bindings.decisionMarketData === withMarketData.ownedDecisionMarketData
                        let compactDocument = response.document
                        if (omitTarget) {
                          const { strategyDecision: _omitted, ...rest } = compactDocument
                          compactDocument = rest
                        }
                        if (omitMarketData) {
                          const { decisionMarketData: _omittedMd, ...restBindings } = compactDocument.bindings
                          compactDocument = { ...compactDocument, bindings: restBindings }
                        }
                        const docPlannerOrders = compactDocument.plannerInput?.brokerState?.orders
                        let sharedResponseRiskOrderIndices: number[] | undefined
                        let sharedResponseExitOrders = false
                        if (Array.isArray(docPlannerOrders) && docPlannerOrders.length > 0) {
                          let clonedRisk: (typeof compactDocument.deltaRisk)[number][] | undefined
                          for (let index = 0; index < compactDocument.deltaRisk.length; index++) {
                            const entry = compactDocument.deltaRisk[index]
                            const entryOrders = entry?.facts?.state.orders
                            if (
                              entry === undefined ||
                              entry.facts === undefined ||
                              entryOrders === undefined ||
                              entryOrders.length === 0 ||
                              (entryOrders !== docPlannerOrders && !canonicalJsonEqualV1(entryOrders, docPlannerOrders))
                            )
                              continue
                            sharedResponseRiskOrderIndices ??= []
                            sharedResponseRiskOrderIndices.push(index)
                            clonedRisk ??= [...compactDocument.deltaRisk]
                            clonedRisk[index] = {
                              ...entry,
                              facts: {
                                ...entry.facts,
                                state: {
                                  ...entry.facts.state,
                                  orders: [],
                                },
                              },
                            }
                          }
                          if (clonedRisk !== undefined) {
                            compactDocument = { ...compactDocument, deltaRisk: clonedRisk }
                          }
                          if (
                            !omitTarget &&
                            compactDocument.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5'
                          ) {
                            const exitOrders = compactDocument.strategyDecision.evidence.portfolio.brokerState.orders
                            if (
                              exitOrders.length > 0 &&
                              (exitOrders === docPlannerOrders || canonicalJsonEqualV1(exitOrders, docPlannerOrders))
                            ) {
                              sharedResponseExitOrders = true
                              compactDocument = {
                                ...compactDocument,
                                strategyDecision: {
                                  ...compactDocument.strategyDecision,
                                  evidence: {
                                    ...compactDocument.strategyDecision.evidence,
                                    portfolio: {
                                      ...compactDocument.strategyDecision.evidence.portfolio,
                                      brokerState: {
                                        ...compactDocument.strategyDecision.evidence.portfolio.brokerState,
                                        orders: [],
                                      },
                                    },
                                  },
                                },
                              }
                            }
                          }
                        }
                        if (
                          omitTarget ||
                          omitMarketData ||
                          sharedResponseRiskOrderIndices !== undefined ||
                          sharedResponseExitOrders
                        ) {
                          wireResponse = {
                            _tag: 'Executed',
                            document: compactDocument,
                            ...(omitTarget ? { omittedOwnedStrategyDecision: true as const } : {}),
                            ...(omitMarketData ? { omittedOwnedDecisionMarketData: true as const } : {}),
                            ...(sharedResponseRiskOrderIndices === undefined ? {} : { sharedResponseRiskOrderIndices }),
                            ...(sharedResponseExitOrders ? { sharedResponseExitOrders: true as const } : {}),
                          }
                        }
                      }
                      port.postMessage({ id, response: wireResponse, memory } satisfies DecisionConstructionReply)
                    }),
                  ),
                ),
              ),
            )
          },
        ),
      ),
    )
  })
  NodeRuntime.runMain(Layer.effectDiscard(requests).pipe(Layer.provide(Logger.layer([])), Layer.launch))
}
