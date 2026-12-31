import { expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { CandidateObservationStore, type XenonWindowFill } from '../observe-composition/candidate-observation'
import { nextEntryWindowReadiness } from '../observe-composition/entry-window'
import { IsoDateSchema } from '../schemas'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { JevPurpose, decodeJevPortfolio } from './portfolio'
import { candidateJevProtocolV56Document, candidateJevProtocolV58Document, decodeJevProtocol } from './protocol'
import { loadNativeEntryObservation } from './runtime'
import { reproduceJevTradingSignalBatch } from './trading-signals'

const observedAt = '2026-09-04T13:32:01.000Z'
const prior = nativeJevFixture(JevPurpose.Entry, observedAt, undefined, candidateJevProtocolV56Document)
const protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const { rangeEndAt } = prior.snapshot.manifest
const stopId = '1'.repeat(64)
const symbol = 'AAPL'
const fill = {
  cycleId: '2'.repeat(64),
  authorityGenerationHash: prior.input.authorityGenerationHash,
  symbol,
  protectionIntentIds: [stopId],
}
const store = (fills: readonly XenonWindowFill[] | null): CandidateObservationStore['Service'] => ({
  record: () => Effect.die('unexpected observation write'),
  latestJevWindowEnd: () => Effect.succeed(Option.some(rangeEndAt)),
  readXenonWindow: () => Effect.succeed(fills),
})

test('only a filled v58 window below the position cap permits a successor in the same minute', async () => {
  const available = (fills: readonly XenonWindowFill[] | null, version = protocol) =>
    Effect.runPromise(
      nextEntryWindowReadiness(fill.cycleId, version, {
        calendar: prior.query.calendar,
        sessionDate: prior.query.sessionDate,
        observedAt,
      }).pipe(Effect.provideService(CandidateObservationStore, store(fills)), Effect.map(Option.isNone)),
    )
  expect(await available([fill])).toBeTrue()
  expect(await available(null)).toBeFalse()
  expect(await available([fill], prior.protocol)).toBeFalse()
  expect(await available(Array.from({ length: protocol.maximumPositions }, () => fill))).toBeFalse()
})

test('continuing a v58 window requires matching protected sibling inventory and excludes the held symbol on replay', async () => {
  const base = prior.portfolio.brokerState
  const accountId = base.account.accountId
  const quantityAtoms = '1000000000'
  const state = {
    ...base,
    positions: [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol,
        quantityAtoms,
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '100000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '100000000',
        unrealizedPnlMicros: '0',
        observedAt,
      },
    ],
    orders: [
      {
        schemaVersion: 'bayn.order.v3' as const,
        accountId,
        symbol,
        quantityAtoms,
        brokerOrderId: 'stop',
        clientOrderId: 'stop',
        intentId: stopId,
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        filledQuantityAtoms: '0',
        limitPriceMicros: '99000000',
        stopPriceMicros: '99200000',
        status: OrderStatus.New,
        observedAt,
      },
    ],
  }
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: { ...state, reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash } },
    }),
  )
  const xenonHistory = Array.from({ length: 10 }, (_, i) => ({
    sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(
      new Date(Date.parse(observedAt) - (10 - i) * 86400000).toISOString().slice(0, 10),
    ),
    symbols: Object.fromEntries(
      protocol.candidateSymbols.map((s) => [s, { close: 90 + i, rangeBps: 150, volume: 10000 }]),
    ),
  }))
  const load = (f: XenonWindowFill) =>
    Effect.runPromise(
      Effect.result(
        loadNativeEntryObservation(
          {
            cycleId: prior.input.cycleId,
            authorityGenerationHash: prior.input.authorityGenerationHash,
            portfolio,
            protocol,
            xenonHistory,
          },
          rangeEndAt,
          Effect.succeed(prior.snapshot),
        ).pipe(Effect.provideService(CandidateObservationStore, store([f]))),
      ),
    )
  for (const invalid of [
    { cycleId: prior.input.cycleId },
    { authorityGenerationHash: '3'.repeat(64) },
    { symbol: 'TSLA' },
    { protectionIntentIds: ['4'.repeat(64)] },
    { waterfillAllocatedQuantityAtoms: '500000000' },
  ]) {
    expect(await load({ ...fill, ...invalid })).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'JevAwaitingFreshWindow' },
    })
  }
  const { observation } = Result.getOrThrow(await load(fill))
  expect(observation.payload.xenonFilledSymbols).toEqual([symbol])
  expect(observation.payload.xenonFilledWaterfillQuantities).toBeUndefined()
  const waterfillLoaded = Result.getOrThrow(await load({ ...fill, waterfillAllocatedQuantityAtoms: quantityAtoms }))
  expect(waterfillLoaded.observation.payload.xenonFilledWaterfillQuantities).toEqual({ [symbol]: quantityAtoms })
  const waterfillBatch = nativeJevDecisionEvidence({ observation: waterfillLoaded.observation, protocol })
  expect(
    Result.isSuccess(
      reproduceJevTradingSignalBatch(
        structuredClone(waterfillLoaded.observation.payload),
        structuredClone(waterfillBatch.batchPlan),
      ),
    ),
  ).toBeTrue()
  const { batchPlan } = nativeJevDecisionEvidence({ observation, protocol })
  expect(batchPlan.candidates.find((c) => c.symbol === symbol)).toMatchObject({
    reason: JevEntryExclusion.ConcurrentPositionOccupied,
  })
  expect(batchPlan.candidates.every((c) => c.status === JevCandidatePlanStatus.Excluded)).toBeTrue()
  expect(
    batchPlan.candidates.some(
      (c) => c.status === JevCandidatePlanStatus.Excluded && c.reason === JevEntryExclusion.DeterministicSignal,
    ),
  ).toBeTrue()
  const restored = Result.getOrThrow(
    reproduceJevTradingSignalBatch(structuredClone(observation.payload), structuredClone(batchPlan)),
  )
  expect(restored.batchId).toBe(batchPlan.batchId)
})
