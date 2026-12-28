import { parentPort } from 'node:worker_threads'
import { NodeRuntime } from '@effect/platform-node'
import { Cause, Effect, Layer, Logger, Match, Queue, Result } from 'effect'

import { retainOwnedWorkerEntryTarget } from './jev/decision'
import { constructExecutionDecision, constructObserveShadowDecision } from './shadow-decision'
import { sampleRuntimeMemory } from './telemetry-memory'
import type {
  DecisionConstructionJob,
  DecisionConstructionReply,
  DecisionConstructionRequest,
  DecisionConstructionResponse,
} from './decision-construction'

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

const withOwnedWorkerEntryTarget = (
  request: DecisionConstructionRequest,
): {
  readonly request: DecisionConstructionRequest
  readonly ownedTarget?: ReturnType<typeof retainOwnedWorkerEntryTarget>
} => {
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

const restoreSharedOrderArrays = (
  request: DecisionConstructionRequest,
  sharedOrderRiskIndices: readonly number[] | undefined,
): DecisionConstructionRequest => {
  if (sharedOrderRiskIndices === undefined || sharedOrderRiskIndices.length === 0) return request
  const plannerOrders = request.input.plannerInput?.brokerState?.orders
  const riskInputs = request.input.riskInputs
  if (!Array.isArray(plannerOrders) || !Array.isArray(riskInputs)) return request
  const restored = [...riskInputs]
  for (const index of sharedOrderRiskIndices) {
    const riskInput = restored[index]
    if (riskInput === undefined || riskInput.state === undefined) continue
    restored[index] = { ...riskInput, state: { ...riskInput.state, orders: plannerOrders } }
  }
  return request._tag === 'Observe'
    ? { _tag: 'Observe', input: { ...request.input, riskInputs: restored } }
    : { _tag: 'Execution', input: { ...request.input, riskInputs: restored } }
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
        Effect.flatMap(({ id, request, ownedEntryTarget, sharedOrderRiskIndices }) => {
          const withOrders = restoreSharedOrderArrays(request, sharedOrderRiskIndices)
          const prepared =
            ownedEntryTarget === true
              ? withOwnedWorkerEntryTarget(withOrders)
              : { request: withOrders, ownedTarget: undefined }
          return constructDecision(prepared.request).pipe(
            Effect.flatMap((response) =>
              sampleRuntimeMemory.pipe(
                Effect.flatMap((memory) =>
                  Effect.sync(() => {
                    const wireResponse: DecisionConstructionResponse =
                      response._tag === 'Executed' &&
                      prepared.ownedTarget !== undefined &&
                      response.document.strategyDecision === prepared.ownedTarget
                        ? (() => {
                            const { strategyDecision: _omitted, ...compactDocument } = response.document
                            return {
                              _tag: 'Executed',
                              document: compactDocument,
                              omittedOwnedStrategyDecision: true,
                            }
                          })()
                        : response
                    port.postMessage({ id, response: wireResponse, memory } satisfies DecisionConstructionReply)
                  }),
                ),
              ),
            ),
          )
        }),
      ),
    )
  })
  NodeRuntime.runMain(Layer.effectDiscard(requests).pipe(Layer.provide(Logger.layer([])), Layer.launch))
}
