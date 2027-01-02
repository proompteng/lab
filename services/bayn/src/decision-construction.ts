import { isDeepStrictEqual, types } from 'node:util'
import { Worker } from 'node:worker_threads'
import { Context, Effect, Exit, Layer, Match, Result, Semaphore } from 'effect'

import { isOwnedJevEntryTarget, verifiedJevEntryTargetHash, type JevEntryTarget } from './jev/decision'
import type { JevExitTarget } from './jev/exit'
import { canonicalJsonEqualV1, canonicalUtf8BytesV1Result, sha256 } from './hash'
import { isFrozenEvidence } from './immutable-evidence'
import { ShadowDecisionError, type ExecutionDecisionInput, type ObserveShadowDecisionInput } from './shadow-decision'
import { decodeAndInternFrozenOrders } from './reconciliation/broker-model'
import {
  prepareDetachedExitTargetCandidate,
  retainVerifiedCycleDocument,
  verifyOwnedJevExitTarget,
  type ExecutionDecisionDocument,
  type ExecutionMarketDataBinding,
  type ObserveShadowDecisionDocument,
} from './shadow-decision-contract'
import {
  isOwnedExecutionMarketDataBinding,
  isSnapshotExecutionMarketDataBinding,
  verifiedExecutionMarketDataRowsSnapshot,
} from './shadow-decision-contract/market-data-binding'
import { Authority } from './execution/contracts'
import { withObservedStage } from './telemetry'
import { observeWorkerMemory, RuntimeIsolate, type RuntimeMemorySample } from './telemetry-memory'

export type DecisionConstructionRequest =
  | { readonly _tag: 'Observe'; readonly input: ObserveShadowDecisionInput }
  | { readonly _tag: 'Execution'; readonly input: ExecutionDecisionInput }

export interface OwnedWorkerPayloadDigest {
  readonly canonicalBytes: Uint8Array
  readonly hash: string
}

export type DecisionConstructionResponse =
  | { readonly _tag: 'Observed'; readonly document: ObserveShadowDecisionDocument }
  | {
      readonly _tag: 'Executed'
      readonly document: ExecutionDecisionDocument
      readonly omittedOwnedStrategyDecision?: true
      readonly omittedOwnedDecisionMarketData?: true
      readonly sharedResponseRiskOrderIndices?: readonly number[]
      readonly sharedResponseExitOrders?: true
    }
  | {
      readonly _tag: 'Failure'
      readonly failure: ShadowDecisionError['failure']
      readonly message: string
      readonly cause: string
    }
  | { readonly _tag: 'Defect'; readonly cause: unknown }

export type DecisionConstructionJob = {
  readonly id: number
  readonly request: DecisionConstructionRequest
  readonly ownedEntryTarget?: boolean
  readonly ownedExitTarget?: boolean
  readonly omitExitTargetHash?: string
  readonly ownedTargetTransport?: OwnedWorkerPayloadDigest
  readonly sharedObservationOrders?: boolean
  readonly sharedExitPortfolioOrders?: boolean
  readonly ownedDecisionMarketDataTransport?: OwnedWorkerPayloadDigest
  readonly strippedEqualManifest?: boolean
  readonly sharedOrderRiskIndices?: readonly number[]
}
export type DecisionConstructionReply = {
  readonly id: number
  readonly response: DecisionConstructionResponse
  readonly memory: RuntimeMemorySample | undefined
}

export type DecisionConstructionShape = {
  readonly observe: (
    input: ObserveShadowDecisionInput,
  ) => Effect.Effect<ObserveShadowDecisionDocument, ShadowDecisionError>
  readonly execution: (input: ExecutionDecisionInput) => Effect.Effect<ExecutionDecisionDocument, ShadowDecisionError>
}

const failed = (message: string, cause?: unknown) => new ShadowDecisionError({ failure: 'contract', message, cause })

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !types.isProxy(value)

const getEnumerableDataProperty = (record: Record<string, unknown>, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return undefined
  return descriptor.value
}

const stripSharedOrderArrays = (
  request: DecisionConstructionRequest,
): { readonly request: DecisionConstructionRequest; readonly sharedOrderRiskIndices?: readonly number[] } => {
  const input: unknown = request.input
  if (!isPlainRecord(input)) return { request }
  const plannerInput = getEnumerableDataProperty(input, 'plannerInput')
  const riskInputs = getEnumerableDataProperty(input, 'riskInputs')
  if (
    !isPlainRecord(plannerInput) ||
    !Array.isArray(riskInputs) ||
    types.isProxy(riskInputs) ||
    riskInputs.length === 0
  )
    return { request }
  const brokerState = getEnumerableDataProperty(plannerInput, 'brokerState')
  if (!isPlainRecord(brokerState)) return { request }
  const plannerOrders = getEnumerableDataProperty(brokerState, 'orders')
  if (!Array.isArray(plannerOrders) || types.isProxy(plannerOrders) || plannerOrders.length === 0) return { request }

  const sharedIndices: number[] = []
  let clonedRiskInputs: (typeof request.input.riskInputs)[number][] | undefined
  for (let index = 0; index < riskInputs.length; index++) {
    const riskInput = riskInputs[index]
    if (!isPlainRecord(riskInput)) continue
    const state = getEnumerableDataProperty(riskInput, 'state')
    if (!isPlainRecord(state)) continue
    const orders = getEnumerableDataProperty(state, 'orders')
    if (orders !== plannerOrders) continue
    sharedIndices.push(index)
    clonedRiskInputs ??= [...request.input.riskInputs]
    const typed = request.input.riskInputs[index]!
    clonedRiskInputs[index] = { ...typed, state: { ...typed.state, orders: [] } }
  }
  if (clonedRiskInputs === undefined || sharedIndices.length === 0) return { request }
  const safeRequest: DecisionConstructionRequest =
    request._tag === 'Observe'
      ? { _tag: 'Observe', input: { ...request.input, riskInputs: clonedRiskInputs } }
      : { _tag: 'Execution', input: { ...request.input, riskInputs: clonedRiskInputs } }
  return { request: safeRequest, sharedOrderRiskIndices: sharedIndices }
}

const stripHeavyStreamingFields = (streaming: Record<string, unknown>): Record<string, unknown> => {
  const {
    records: _records,
    features: _features,
    barPublications: _barPublications,
    webull: _webull,
    technical: _technical,
    ...rest
  } = streaming
  return { ...rest, records: [], features: [] }
}

const sourceManifestFromBinding = (binding: ExecutionMarketDataBinding): Record<string, unknown> | undefined => {
  if (!isSnapshotExecutionMarketDataBinding(binding)) return undefined
  const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...material } = binding
  return { ...material, schemaVersion: snapshotSchemaVersion }
}

const filterRowsForSymbols = (
  rows: { readonly bars: readonly unknown[]; readonly quotes: readonly unknown[]; readonly trades: readonly unknown[] },
  symbols: readonly string[],
) => {
  if (symbols.length === 0) return { bars: [], quotes: [], trades: [] }
  const allowed = new Set(symbols)
  const keep = (row: unknown) =>
    typeof row === 'object' &&
    row !== null &&
    'symbol' in row &&
    typeof (row as { symbol?: unknown }).symbol === 'string' &&
    allowed.has((row as { symbol: string }).symbol)
  return {
    bars: rows.bars.filter(keep),
    quotes: rows.quotes.filter(keep),
    trades: rows.trades.filter(keep),
  }
}

const manifestsHaveEqualStreamingRef = (
  sourceManifest: Record<string, unknown>,
  observationManifest: Record<string, unknown>,
): boolean => {
  if (sourceManifest === observationManifest) return true
  const streamingA = sourceManifest['streaming']
  if (
    streamingA === observationManifest['streaming'] &&
    typeof streamingA === 'object' &&
    streamingA !== null &&
    !types.isProxy(streamingA) &&
    isFrozenEvidence(streamingA)
  ) {
    const keysA = Object.keys(sourceManifest)
    const keysB = Object.keys(observationManifest)
    if (keysA.length === keysB.length) {
      let allSame = true
      for (const key of keysA) {
        if (key === 'streaming') continue
        if (!canonicalJsonEqualV1(sourceManifest[key], observationManifest[key])) {
          allSame = false
          break
        }
      }
      if (allSame) return true
    }
  }
  return canonicalJsonEqualV1(sourceManifest, observationManifest)
}

const makeTransferableCopy = (bytes: Uint8Array): Uint8Array => {
  if (
    !(bytes instanceof Buffer) &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

const prepareWorkerJob = (
  id: number,
  request: DecisionConstructionRequest,
): {
  readonly job: DecisionConstructionJob
  readonly ownedTarget?: JevEntryTarget | JevExitTarget
  readonly ownedTargetHash?: string
  readonly ownedDecisionMarketData?: ExecutionMarketDataBinding
} => {
  const input: unknown = request.input
  if (!isPlainRecord(input)) return { job: { id, request } }
  const deduped = stripSharedOrderArrays(request)
  const descriptor = Object.getOwnPropertyDescriptor(deduped.request.input, 'compiledDecision')
  if (
    descriptor === undefined ||
    descriptor.enumerable !== true ||
    !('value' in descriptor) ||
    !isOwnedJevEntryTarget(descriptor.value)
  ) {
    const rawCompiled =
      descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor ? descriptor.value : undefined
    const plannerOrders = deduped.request.input.plannerInput?.brokerState?.orders
    let safeRequest = deduped.request
    let sharedExitPortfolioOrders = false
    let ownedExit: ReturnType<typeof verifyOwnedJevExitTarget>
    let detachedExit: ReturnType<typeof prepareDetachedExitTargetCandidate>
    if (
      isPlainRecord(rawCompiled) &&
      getEnumerableDataProperty(rawCompiled, 'schemaVersion') === 'bayn.jev-exit-target.v5'
    ) {
      ownedExit = verifyOwnedJevExitTarget(rawCompiled)
      if (ownedExit === undefined && deduped.request._tag === 'Execution') {
        detachedExit = prepareDetachedExitTargetCandidate(rawCompiled)
      }
      const exitSource: Record<string, unknown> =
        ownedExit !== undefined
          ? (ownedExit.target as unknown as Record<string, unknown>)
          : detachedExit !== undefined
            ? (detachedExit.target as unknown as Record<string, unknown>)
            : rawCompiled
      if (Array.isArray(plannerOrders) && plannerOrders.length > 0) {
        const evidence = getEnumerableDataProperty(exitSource, 'evidence')
        const portfolio = isPlainRecord(evidence) ? getEnumerableDataProperty(evidence, 'portfolio') : undefined
        const brokerState = isPlainRecord(portfolio) ? getEnumerableDataProperty(portfolio, 'brokerState') : undefined
        const exitOrders = isPlainRecord(brokerState) ? getEnumerableDataProperty(brokerState, 'orders') : undefined
        if (
          isPlainRecord(evidence) &&
          isPlainRecord(portfolio) &&
          isPlainRecord(brokerState) &&
          Array.isArray(exitOrders) &&
          !types.isProxy(exitOrders) &&
          exitOrders.length > 0
        ) {
          let ordersMatch = exitOrders === plannerOrders
          if (!ordersMatch && exitOrders.length === plannerOrders.length) {
            const internedPlanner = decodeAndInternFrozenOrders(plannerOrders)
            const internedExit =
              detachedExit !== undefined ? Result.succeed(detachedExit.orders) : decodeAndInternFrozenOrders(exitOrders)
            ordersMatch =
              (Result.isSuccess(internedPlanner) &&
                Result.isSuccess(internedExit) &&
                internedExit.success === internedPlanner.success) ||
              canonicalJsonEqualV1(exitOrders, plannerOrders)
          }
          if (ordersMatch) {
            sharedExitPortfolioOrders = true
            const compactCompiled = {
              ...exitSource,
              evidence: {
                ...evidence,
                portfolio: {
                  ...portfolio,
                  brokerState: {
                    ...brokerState,
                    orders: [],
                  },
                },
              },
            }
            safeRequest =
              deduped.request._tag === 'Observe'
                ? {
                    _tag: 'Observe',
                    input: {
                      ...deduped.request.input,
                      compiledDecision: compactCompiled as unknown as typeof deduped.request.input.compiledDecision,
                    },
                  }
                : {
                    _tag: 'Execution',
                    input: {
                      ...deduped.request.input,
                      compiledDecision: compactCompiled as unknown as typeof deduped.request.input.compiledDecision,
                    },
                  }
          }
        }
      }
    }
    const retainedExitTarget = ownedExit?.target ?? detachedExit?.target
    const retainedExitHash = ownedExit?.hash ?? detachedExit?.hash
    return {
      job: {
        id,
        request: safeRequest,
        ...(ownedExit !== undefined
          ? {
              ownedExitTarget: true,
              ownedTargetTransport: {
                canonicalBytes: ownedExit.canonicalBytes,
                hash: ownedExit.hash,
              },
            }
          : detachedExit !== undefined
            ? { omitExitTargetHash: detachedExit.hash }
            : {}),
        ...(sharedExitPortfolioOrders ? { sharedExitPortfolioOrders: true } : {}),
        ...(deduped.sharedOrderRiskIndices === undefined
          ? {}
          : { sharedOrderRiskIndices: deduped.sharedOrderRiskIndices }),
      },
      ...(retainedExitTarget === undefined
        ? {}
        : {
            ownedTarget: retainedExitTarget,
            ...(retainedExitHash === undefined ? {} : { ownedTargetHash: retainedExitHash }),
          }),
    }
  }
  const compiledDecision = descriptor.value
  const targetBytesResult = canonicalUtf8BytesV1Result(compiledDecision)
  const targetHash =
    verifiedJevEntryTargetHash(compiledDecision) ??
    (targetBytesResult._tag === 'Success' ? sha256(targetBytesResult.success) : undefined)
  let ownedTargetTransport: OwnedWorkerPayloadDigest | undefined =
    targetBytesResult._tag === 'Success' && targetHash !== undefined
      ? { canonicalBytes: targetBytesResult.success, hash: targetHash }
      : undefined
  let sharedObservationOrders = false
  let compactCompiled: unknown = compiledDecision

  const observation = compiledDecision.evidence.observation
  const plannerOrders = deduped.request.input.plannerInput?.brokerState?.orders
  const obsOrders = observation.portfolio.brokerState.orders
  const canShareObservationOrders =
    ownedTargetTransport !== undefined &&
    Array.isArray(plannerOrders) &&
    Array.isArray(obsOrders) &&
    obsOrders.length > 0 &&
    (obsOrders === plannerOrders || canonicalJsonEqualV1(obsOrders, plannerOrders))

  const decisionMarketDataDesc = Object.getOwnPropertyDescriptor(deduped.request.input, 'decisionMarketData')
  const rawDecisionMarketData =
    decisionMarketDataDesc !== undefined &&
    decisionMarketDataDesc.enumerable === true &&
    'value' in decisionMarketDataDesc
      ? decisionMarketDataDesc.value
      : undefined
  let ownedDecisionMarketData: ExecutionMarketDataBinding | undefined
  let ownedDecisionMarketDataTransport: OwnedWorkerPayloadDigest | undefined
  let compactDecisionMarketData: unknown = rawDecisionMarketData
  let stripEqualManifest = false

  if (deduped.request._tag === 'Execution' && isOwnedExecutionMarketDataBinding(rawDecisionMarketData)) {
    const mdBytesResult = canonicalUtf8BytesV1Result(rawDecisionMarketData)
    if (mdBytesResult._tag === 'Success') {
      ownedDecisionMarketData = rawDecisionMarketData
      ownedDecisionMarketDataTransport = {
        canonicalBytes: mdBytesResult.success,
        hash: sha256(mdBytesResult.success),
      }
      const sourceManifest = sourceManifestFromBinding(rawDecisionMarketData)
      if (
        ownedTargetTransport !== undefined &&
        sourceManifest !== undefined &&
        manifestsHaveEqualStreamingRef(sourceManifest, observation.manifest) &&
        'streaming' in rawDecisionMarketData &&
        isPlainRecord(rawDecisionMarketData.streaming) &&
        isPlainRecord(observation.manifest['streaming'])
      ) {
        stripEqualManifest = true
        compactDecisionMarketData = {
          ...rawDecisionMarketData,
          streaming: stripHeavyStreamingFields(rawDecisionMarketData.streaming),
        }
      }
    }
  }

  const canFilterRows = ownedTargetTransport !== undefined && deduped.request.input.decisionMarketDataRows === undefined

  if (ownedTargetTransport !== undefined && (canShareObservationOrders || stripEqualManifest || canFilterRows)) {
    const compactPortfolio = canShareObservationOrders
      ? {
          ...observation.portfolio,
          brokerState: { ...observation.portfolio.brokerState, orders: [] },
        }
      : observation.portfolio
    if (canShareObservationOrders) sharedObservationOrders = true
    const compactManifest = stripEqualManifest
      ? {
          ...observation.manifest,
          streaming: stripHeavyStreamingFields(observation.manifest['streaming'] as Record<string, unknown>),
        }
      : observation.manifest
    const compactRows = canFilterRows
      ? filterRowsForSymbols(observation.rows, compiledDecision.selectedSymbols)
      : observation.rows
    compactCompiled = {
      ...compiledDecision,
      evidence: {
        ...compiledDecision.evidence,
        observation: {
          ...observation,
          portfolio: compactPortfolio,
          manifest: compactManifest,
          rows: compactRows,
        },
      },
    }
  }

  const safeRequest: DecisionConstructionRequest =
    deduped.request._tag === 'Observe'
      ? {
          _tag: 'Observe',
          input: {
            ...deduped.request.input,
            compiledDecision: compactCompiled as JevEntryTarget,
            ...(ownedDecisionMarketDataTransport !== undefined
              ? { decisionMarketData: compactDecisionMarketData as ExecutionMarketDataBinding }
              : {}),
          },
        }
      : {
          _tag: 'Execution',
          input: {
            ...deduped.request.input,
            compiledDecision: compactCompiled as JevEntryTarget,
            ...(ownedDecisionMarketDataTransport !== undefined
              ? { decisionMarketData: compactDecisionMarketData as ExecutionMarketDataBinding }
              : {}),
          },
        }
  return {
    job: {
      id,
      request: safeRequest,
      ownedEntryTarget: true,
      ...(ownedTargetTransport === undefined ? {} : { ownedTargetTransport }),
      ...(sharedObservationOrders ? { sharedObservationOrders: true } : {}),
      ...(ownedDecisionMarketDataTransport === undefined ? {} : { ownedDecisionMarketDataTransport }),
      ...(stripEqualManifest ? { strippedEqualManifest: true } : {}),
      ...(deduped.sharedOrderRiskIndices === undefined
        ? {}
        : { sharedOrderRiskIndices: deduped.sharedOrderRiskIndices }),
    },
    ownedTarget: compiledDecision,
    ...(ownedDecisionMarketData === undefined ? {} : { ownedDecisionMarketData }),
  }
}

export const makeDecisionConstruction = (
  spawn = () =>
    new Worker(
      new URL(
        import.meta.url.endsWith('.ts') ? './decision-construction-worker.ts' : './decision-construction-worker.js',
        import.meta.url,
      ),
      {
        name: 'bayn-decision-construction',
      },
    ),
) =>
  Effect.gen(function* () {
    const memory = yield* observeWorkerMemory(RuntimeIsolate.DecisionConstruction)
    // Both modes share one permit, including termination of interrupted synchronous work.
    const permit = Semaphore.makeUnsafe(1)
    let worker: Worker | undefined
    let unhealthy = false
    let closed = false
    let nextId = 0
    const onError = () => {
      unhealthy = true
      memory.clear()
    }
    const onExit = () => {
      unhealthy = true
      memory.clear()
    }
    const dispose = () =>
      Effect.promise(async () => {
        const previous = worker
        worker = undefined
        if (previous !== undefined) {
          await previous.terminate()
          previous.off('error', onError)
          previous.off('exit', onExit)
        }
        unhealthy = false
        memory.clear()
      })
    yield* Effect.addFinalizer(() => {
      closed = true
      return dispose()
    })
    const acquire = Effect.gen(function* () {
      if (closed) return yield* failed('Decision construction scope is closed')
      if (unhealthy || worker?.threadId === -1) yield* dispose()
      // Classify this serialized acquisition, not its result or the age of the process.
      // A replacement (or failed spawn) is cold too; never export request or worker identity.
      yield* Effect.annotateCurrentSpan(
        'bayn.decision.worker.lifecycle',
        worker === undefined ? 'cold' : 'reused',
      ).pipe(Effect.catchDefect(() => Effect.void))
      if (worker === undefined) {
        worker = yield* Effect.try({
          try: spawn,
          catch: (cause) => failed('Decision construction worker could not start', cause),
        })
        // Retain idle failures too: an exited worker is replaced, never reused.
        worker.on('error', onError)
        worker.on('exit', onExit)
      }
      return worker
    })
    const construct = (request: DecisionConstructionRequest) =>
      permit.withPermit(
        Effect.acquireUseRelease(
          acquire,
          (worker) => {
            const preparedRef: {
              ownedTarget?: JevEntryTarget | JevExitTarget
              ownedTargetHash?: string
              ownedDecisionMarketData?: ExecutionMarketDataBinding
            } = {}
            return Effect.callback<DecisionConstructionResponse, ShadowDecisionError>((resume) => {
              const id = nextId++
              const cleanup = () => {
                worker.off('message', onMessage)
                worker.off('error', onError)
                worker.off('exit', onExit)
              }
              const settle = (result: Effect.Effect<DecisionConstructionResponse, ShadowDecisionError>) => {
                cleanup()
                resume(result)
              }
              const onMessage = (reply: DecisionConstructionReply) => {
                if (reply?.id === id) memory.receive(reply.memory)
                settle(
                  reply?.id === id
                    ? Effect.succeed(reply.response)
                    : Effect.fail(failed('Decision construction worker returned a different request')),
                )
              }
              const onError = (cause: Error) =>
                settle(Effect.fail(failed('Decision construction worker failed', cause)))
              const onExit = (code: number) =>
                settle(Effect.fail(failed('Decision construction worker exited without a result', { code })))
              worker.once('message', onMessage)
              worker.once('error', onError)
              worker.once('exit', onExit)
              try {
                if (unhealthy || worker.threadId === -1)
                  settle(Effect.fail(failed('Decision construction worker is unavailable')))
                else {
                  const prepared = prepareWorkerJob(id, request)
                  if (prepared.ownedTarget !== undefined) preparedRef.ownedTarget = prepared.ownedTarget
                  if (prepared.ownedTargetHash !== undefined) preparedRef.ownedTargetHash = prepared.ownedTargetHash
                  if (prepared.ownedDecisionMarketData !== undefined)
                    preparedRef.ownedDecisionMarketData = prepared.ownedDecisionMarketData
                  const transferList: ArrayBuffer[] = []
                  let job = prepared.job
                  if (job.ownedTargetTransport !== undefined) {
                    const bytes = makeTransferableCopy(job.ownedTargetTransport.canonicalBytes)
                    transferList.push(bytes.buffer as ArrayBuffer)
                    job = {
                      ...job,
                      ownedTargetTransport: { ...job.ownedTargetTransport, canonicalBytes: bytes },
                    }
                  }
                  if (job.ownedDecisionMarketDataTransport !== undefined) {
                    const bytes = makeTransferableCopy(job.ownedDecisionMarketDataTransport.canonicalBytes)
                    transferList.push(bytes.buffer as ArrayBuffer)
                    job = {
                      ...job,
                      ownedDecisionMarketDataTransport: {
                        ...job.ownedDecisionMarketDataTransport,
                        canonicalBytes: bytes,
                      },
                    }
                  }
                  worker.postMessage(job, transferList)
                }
              } catch (cause) {
                settle(Effect.fail(failed('Decision construction worker could not receive the request', cause)))
              }
              return Effect.sync(cleanup)
            }).pipe(
              Effect.flatMap((reply) =>
                Match.value(reply).pipe(
                  Match.tag('Failure', ({ failure, message, cause }) =>
                    Effect.fail(new ShadowDecisionError({ failure, message, cause })),
                  ),
                  Match.tag('Defect', ({ cause }) => Effect.die(cause)),
                  Match.orElse((success) => {
                    if (request._tag === 'Observe' && success._tag === 'Observed') return Effect.succeed(success)
                    if (request._tag === 'Execution' && success._tag === 'Executed') {
                      let document = success.document
                      if (success.omittedOwnedStrategyDecision === true) {
                        if (
                          preparedRef.ownedTarget === undefined ||
                          document.strategyDecision !== undefined ||
                          (preparedRef.ownedTargetHash !== undefined &&
                            document.bindings?.strategyDecisionHash !== preparedRef.ownedTargetHash)
                        ) {
                          return Effect.fail(
                            failed('Decision construction worker omitted an unowned strategy decision'),
                          )
                        }
                        document = { ...document, strategyDecision: preparedRef.ownedTarget }
                      }
                      if (success.omittedOwnedDecisionMarketData === true) {
                        if (
                          preparedRef.ownedDecisionMarketData === undefined ||
                          document.bindings.decisionMarketData !== undefined
                        ) {
                          return Effect.fail(
                            failed('Decision construction worker omitted an unowned decision market data binding'),
                          )
                        }
                        document = {
                          ...document,
                          bindings: {
                            ...document.bindings,
                            decisionMarketData: preparedRef.ownedDecisionMarketData,
                          },
                        }
                      }
                      if (
                        success.sharedResponseRiskOrderIndices !== undefined ||
                        success.sharedResponseExitOrders === true
                      ) {
                        const docPlannerOrders = document.plannerInput?.brokerState?.orders
                        if (!Array.isArray(docPlannerOrders)) {
                          return Effect.fail(
                            failed(
                              'Decision construction worker omitted shared orders without plannerInput.brokerState.orders',
                            ),
                          )
                        }
                        if (success.sharedResponseRiskOrderIndices !== undefined) {
                          const restoredRisk = [...document.deltaRisk]
                          for (const index of success.sharedResponseRiskOrderIndices) {
                            if (!Number.isSafeInteger(index) || index < 0 || index >= restoredRisk.length) {
                              return Effect.fail(
                                failed('Decision construction worker returned an invalid shared risk order index'),
                              )
                            }
                            const entry = restoredRisk[index]
                            if (entry?.facts?.state === undefined) {
                              return Effect.fail(
                                failed('Decision construction worker omitted orders for a risk entry without state'),
                              )
                            }
                            restoredRisk[index] = {
                              ...entry,
                              facts: {
                                ...entry.facts,
                                state: {
                                  ...entry.facts.state,
                                  orders: docPlannerOrders,
                                },
                              },
                            }
                          }
                          document = { ...document, deltaRisk: restoredRisk }
                        }
                        if (success.sharedResponseExitOrders === true) {
                          if (document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5') {
                            return Effect.fail(
                              failed(
                                'Decision construction worker omitted exit portfolio orders for a non-exit decision',
                              ),
                            )
                          }
                          document = {
                            ...document,
                            strategyDecision: {
                              ...document.strategyDecision,
                              evidence: {
                                ...document.strategyDecision.evidence,
                                portfolio: {
                                  ...document.strategyDecision.evidence.portfolio,
                                  brokerState: {
                                    ...document.strategyDecision.evidence.portfolio.brokerState,
                                    orders: docPlannerOrders,
                                  },
                                },
                              },
                            },
                          }
                        }
                      }
                      const inputExecutionRows = request.input.executionMarketDataRows
                      if (
                        inputExecutionRows !== undefined &&
                        verifiedExecutionMarketDataRowsSnapshot(inputExecutionRows) !== undefined &&
                        document.executionMarketDataRows !== undefined &&
                        isDeepStrictEqual(document.executionMarketDataRows, inputExecutionRows)
                      ) {
                        document = { ...document, executionMarketDataRows: inputExecutionRows }
                      }
                      return Effect.succeed<DecisionConstructionResponse>({ _tag: 'Executed', document })
                    }
                    return Effect.fail(failed('Decision construction worker returned the wrong mode'))
                  }),
                ),
              ),
            )
          },
          // Never reuse a worker after interruption, failure or defect. Termination
          // finishes before the sole permit is released to the next request.
          (_, exit) => (Exit.isFailure(exit) ? dispose() : Effect.void),
        ).pipe(
          withObservedStage('bayn.execution.decision-build', {
            operation: request._tag === 'Observe' ? Authority.Observe : Authority.Execution,
          }),
        ),
      )
    return {
      observe: (input: ObserveShadowDecisionInput) =>
        construct({ _tag: 'Observe', input }).pipe(
          Effect.flatMap((reply) =>
            reply._tag === 'Observed'
              ? Effect.sync(() => retainVerifiedCycleDocument(reply.document))
              : Effect.fail(failed('Decision construction worker returned the wrong mode')),
          ),
        ),
      execution: (input: ExecutionDecisionInput) =>
        construct({ _tag: 'Execution', input }).pipe(
          Effect.flatMap((reply) =>
            reply._tag === 'Executed'
              ? Effect.sync(() => retainVerifiedCycleDocument(reply.document))
              : Effect.fail(failed('Decision construction worker returned the wrong mode')),
          ),
        ),
    }
  })

export class DecisionConstruction extends Context.Service<DecisionConstruction, DecisionConstructionShape>()(
  'bayn/DecisionConstruction',
) {}

export const DecisionConstructionLive = Layer.effect(DecisionConstruction, makeDecisionConstruction())

export const buildObserveShadowDecision = (input: ObserveShadowDecisionInput) =>
  Effect.flatMap(DecisionConstruction, (construction) => construction.observe(input))
export const buildExecutionDecision = (input: ExecutionDecisionInput) =>
  Effect.flatMap(DecisionConstruction, (construction) => construction.execution(input))
