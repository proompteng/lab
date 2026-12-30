import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { regularEquitySessions } from '../market-hours'
import { isXenonEntryEligibilityRequired } from '../observe-composition/entry-observation'
import { IsoDateSchema } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  defaultXenonIntradayCorePolicy as xenonPolicy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import { XenonIntradayCorePlanner, type XenonSymbolMeta } from '../strategy/xenon-intraday-core/signals'
import { checkProperty } from '../testing/property-test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion } from './batch'
import { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } from './native.test-support'
import { makeOwnedJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  decodeJevProtocol,
  retainedMorningV59Document,
} from './protocol'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatch,
} from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { originatingXenonDecisionMinute } from './xenon-signals'

const v58Protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const morningV59Protocol = Result.getOrThrow(decodeJevProtocol(retainedMorningV59Document))
const rollingV59Protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))

const symbolMeta: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => ({
  symbol,
  cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  baseHalfSpreadBps: symbol === 'QQQ' || symbol === 'IWM' ? 0.4 : 1.25,
  tobUsd: symbol === 'QQQ' || symbol === 'IWM' ? 180_000 : 35_000,
}))

const makePlannerSession = (totalMinutes: 210 | 390, equityUsd: number, histCloseOffset: number) => {
  const planner = new XenonIntradayCorePlanner(xenonPolicy)
  const n = symbolMeta.length
  const histCloses = Array.from({ length: 10 }, (_, d) => Array.from({ length: n }, () => 100 + d * histCloseOffset))
  const histRanges = Array.from({ length: 10 }, () => Array.from({ length: n }, () => 180))
  const histDvols = Array.from({ length: 10 }, () => Array.from({ length: n }, () => 250_000_000))
  planner.importHistory({
    histCloses,
    histRanges,
    histDvols,
    lastSymbols: symbolMeta.map((s) => s.symbol),
  })
  const prevClose = histCloses[histCloses.length - 1]!
  planner.onSessionStart({
    date: '2026-12-22',
    equityUsd,
    totalMinutes,
    flattenBeforeCloseMinutes: xenonPolicy.hardFlatBeforeCloseMinutes,
    symbols: symbolMeta,
    hasPrevDay: true,
    prevDay: {
      close: prevClose,
      rangeBps: Array.from({ length: n }, () => 180),
    },
  })
  return planner
}

describe('Xenon replay, schedule, and causality property tests', () => {
  test('property: Xenon decision schedule agrees across originatingXenonDecisionMinute and isXenonEntryEligibilityRequired', () => {
    const protocolArb = fc.constantFrom(
      { label: 'v58', protocol: v58Protocol, grace: 0 as const },
      { label: 'morningV59', protocol: morningV59Protocol, grace: 2 as const },
      { label: 'rollingV59', protocol: rollingV59Protocol, grace: 2 as const },
    )
    const sessionLenArb = fc.constantFrom(210 as const, 390 as const)

    const baseFixture = streamingFixtureRequest()
    const baseSession = regularEquitySessions(baseFixture.calendar)[0]!
    const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)(baseSession.date)
    const openIso = baseSession.openAt
    const openMs = Date.parse(openIso)
    const baseObservedAt = new Date(openMs + 61_000).toISOString()
    const basePortfolio = Result.getOrThrow(flatJevPortfolioAt(baseObservedAt))
    const baseInputsByProtocol = new Map([
      [v58Protocol, nativeJevMarketInputs(JevPurpose.Entry, baseObservedAt, candidateJevProtocolV58Document)],
      [morningV59Protocol, nativeJevMarketInputs(JevPurpose.Entry, baseObservedAt, retainedMorningV59Document)],
      [rollingV59Protocol, nativeJevMarketInputs(JevPurpose.Entry, baseObservedAt, candidateJevProtocolV59Document)],
    ])

    checkProperty(
      'xenon-schedule-cross-module-agreement',
      fc.property(
        protocolArb,
        sessionLenArb,
        fc.integer({ min: 0, max: 389 }),
        ({ protocol, grace }, totalMin, rawMin) => {
          const minute = rawMin % totalMin
          const closeIso = new Date(openMs + totalMin * 60_000).toISOString()
          const rangeEndIso = new Date(openMs + (minute + 1) * 60_000).toISOString()
          const inputs = baseInputsByProtocol.get(protocol)!

          const calendar = {
            ...inputs.query.calendar,
            requestedRange: {
              start: Schema.decodeUnknownSync(IsoDateSchema)(inputs.query.calendar.requestedRange.start),
              end: Schema.decodeUnknownSync(IsoDateSchema)(inputs.query.calendar.requestedRange.end),
            },
            sessions: inputs.query.calendar.sessions.map((entry) => ({
              ...entry,
              date: Schema.decodeUnknownSync(IsoDateSchema)(entry.date),
              ...(entry.date === baseSession.date ? { closeAt: closeIso } : {}),
            })),
            providerSessions: inputs.query.calendar.providerSessions.map((entry) => ({
              ...entry,
              date: Schema.decodeUnknownSync(IsoDateSchema)(entry.date),
              ...(entry.date === baseSession.date ? { regularCloseAt: closeIso } : {}),
            })),
          }

          const required = isXenonEntryEligibilityRequired({
            calendar,
            sessionDate,
            query: {
              ...inputs.query,
              calendar,
              rangeStartAt: openIso,
              rangeEndAt: rangeEndIso,
            },
            observation: {
              cycleId: 'a'.repeat(64),
              authorityGenerationHash: 'b'.repeat(64),
              portfolio: basePortfolio,
              protocol,
            },
          })
          const originating = originatingXenonDecisionMinute(minute, grace, protocol, totalMin)
          expect(required).toBe(originating !== null)

          if (originating !== null) {
            expect(minute - originating).toBeGreaterThanOrEqual(0)
            expect(minute - originating).toBeLessThanOrEqual(grace)
            if (protocol === rollingV59Protocol && originating !== 1 && originating !== 29 && originating !== 180) {
              expect(isRollingXenonMinute(originating, totalMin)).toBe(true)
              expect(originating).toBeGreaterThanOrEqual(rollingXenonSchedule.firstMinute)
              expect(originating).toBeLessThan(xenonPolicy.p2MidExitMinute)
              expect(originating % rollingXenonSchedule.intervalMinutes).toBe(0)
            }
          }
        },
      ),
    )
  })

  test('property: XenonIntradayCorePlanner enforces causal non-lookahead, notional bounds, and flatten cutoffs', () => {
    const decisionMinuteArb = fc.constantFrom(1, 29, 45, 60, 120, 180, 240, 315, 345, 360)
    const totalMinutesArb = fc.constantFrom(210 as const, 390 as const)

    checkProperty(
      'xenon-planner-causality-and-bounds',
      fc.property(
        totalMinutesArb,
        decisionMinuteArb,
        fc.integer({ min: 40_000, max: 200_000 }),
        fc.double({ min: -1.5, max: 1.5, noNaN: true, noDefaultInfinity: true }),
        fc.array(fc.double({ min: -0.025, max: 0.025, noNaN: true, noDefaultInfinity: true }), {
          minLength: symbolMeta.length,
          maxLength: symbolMeta.length,
        }),
        fc.array(fc.double({ min: -0.025, max: 0.025, noNaN: true, noDefaultInfinity: true }), {
          minLength: symbolMeta.length,
          maxLength: symbolMeta.length,
        }),
        (totalMinutes, m, equityUsd, histTrend, openRet, midRet) => {
          if (m >= totalMinutes) return
          const n = symbolMeta.length
          const plannerA = makePlannerSession(totalMinutes, equityUsd, histTrend)
          const plannerB = makePlannerSession(totalMinutes, equityUsd, histTrend)

          const o0 = Array.from({ length: n }, () => 100)
          const c0 = Array.from({ length: n }, (_, i) => 100 * (1 + openRet[i]!))
          const cm = Array.from({ length: n }, (_, i) => Math.max(1, c0[i]! * (1 + midRet[i]!)))
          const vm = Array.from({ length: n }, () => 40_000)
          const allTrue = Array.from({ length: n }, () => true)

          const makeCloses0to29 = (extraTailShock: number) =>
            Array.from({ length: n }, (_, i) =>
              Array.from({ length: 30 }, (_, t) => {
                const frac = t / 29
                const px = c0[i]! + (cm[i]! - c0[i]!) * frac
                return t > m ? px * (1 + extraTailShock) : px
              }),
            )

          const baseInput = {
            totalMinutes,
            positions: [],
            o0,
            c0,
            cm,
            vm,
            c150: o0,
            val0: allTrue,
            valM: allTrue,
            val150: allTrue,
            rollingEntry: isRollingXenonMinute(m),
          }

          const ordersA = plannerA.onBar(m, { ...baseInput, closes0to29: makeCloses0to29(0) })
          const ordersB = plannerB.onBar(m, { ...baseInput, closes0to29: makeCloses0to29(0.25) })

          // Causal non-lookahead: mutating bars strictly after `m` cannot change orders emitted at `m`.
          expect(ordersA).toEqual(ordersB)

          const flattenMin = totalMinutes - xenonPolicy.hardFlatBeforeCloseMinutes
          let totalNotional = 0
          for (const order of ordersA) {
            if (order.action !== 'ENTER') continue
            expect(order.notionalUsd).toBeGreaterThanOrEqual(xenonPolicy.minOrderNotionalUsd)
            expect(Number.isFinite(order.stopPrice)).toBe(true)
            expect(order.stopPrice).toBeGreaterThan(0)
            expect(order.maxHoldMinutes).toBeGreaterThan(0)
            // No rolling/P2 entries allowed within 30m of flatten
            if (order.tag.startsWith('P2_')) {
              expect(m).toBeLessThan(flattenMin - rollingXenonSchedule.minimumMinutesBeforeFlatten)
            }
            if (order.side === 'LONG') {
              expect(order.bracketMicros.stopPriceMicros).toBeLessThan(order.bracketMicros.entryLimitPriceMicros)
            } else {
              expect(order.bracketMicros.stopPriceMicros).toBeGreaterThan(order.bracketMicros.entryLimitPriceMicros)
            }
            totalNotional += order.notionalUsd
          }
          expect(totalNotional).toBeLessThanOrEqual(equityUsd * 1.5 + 1)
        },
      ),
    )
  })

  test('property: v59 live vs JSON round-trip JevObservation produces identical batchId and reproduced requestHashes', () => {
    const { calendar, sessionDate } = streamingFixtureRequest()
    const openIso = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
    const openMs = Date.parse(openIso)

    const contextCache = new Map<
      string,
      {
        readonly observedAt: string
        readonly portfolio: Result.Result.Success<ReturnType<typeof flatJevPortfolioAt>>
        readonly protocol: ReturnType<typeof nativeJevMarketInputs>['protocol']
        readonly query: ReturnType<typeof nativeJevMarketInputs>['query']
        readonly draft: ReturnType<typeof nativeJevCycleDraft>
        readonly xenonHistory: ReturnType<typeof v59SessionFixture>['xenonHistory']
        readonly equityShortEligibility: ReturnType<typeof v59SessionFixture>['equityShortEligibility']
        readonly baseRaw: ReturnType<typeof makeIntradayMomentumTestSnapshot>
      }
    >()

    const getBaseContext = (minute: number, trending: boolean, shortAllowed: boolean) => {
      const key = `${minute}:${trending}:${shortAllowed}`
      const cached = contextCache.get(key)
      if (cached !== undefined) return cached
      const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
      const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt))
      const accountId = portfolio.brokerState.account.accountId
      const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
      const perSymbol = <T>(get: (symbol: string) => T) =>
        Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
      const baseRaw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        perSymbol(() => 0.002),
        100,
        perSymbol(() => 1_000),
      )
      const { xenonHistory, equityShortEligibility } = v59SessionFixture(
        query.candidateSymbols,
        accountId,
        observedAt,
        openMs,
        shortAllowed,
        trending,
      )
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
      const built = { observedAt, portfolio, protocol, query, draft, xenonHistory, equityShortEligibility, baseRaw }
      contextCache.set(key, built)
      return built
    }

    checkProperty(
      'v59-observation-json-roundtrip-determinism',
      fc.property(
        fc.constantFrom(1, 29, 45, 60, 180),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 5, max: 40 }),
        fc.integer({ min: 2_000, max: 80_000 }),
        (minute, trending, shortAllowed, previousBucket, spreadBps, barVolume) => {
          const { observedAt, portfolio, protocol, query, draft, xenonHistory, equityShortEligibility, baseRaw } =
            getBaseContext(minute, trending, shortAllowed)
          const halfSpread = spreadBps / 200
          const { snapshot } = streamingFixtureFromRaw(
            {
              ...baseRaw,
              quotes: baseRaw.quotes.map((quote) => ({
                ...quote,
                bidPrice: Number((100 - halfSpread).toFixed(4)),
                askPrice: Number((100 + halfSpread).toFixed(4)),
              })),
              trades: previousBucket
                ? [
                    ...baseRaw.trades.map((trade) => ({
                      ...trade,
                      eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
                      ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
                    })),
                    ...baseRaw.trades.map((trade) => ({
                      ...trade,
                      sourceOffset: String(Number(trade.sourceOffset) + baseRaw.trades.length),
                    })),
                  ]
                : baseRaw.trades,
              bars: baseRaw.bars.map((bar) => ({
                ...bar,
                close: Date.parse(bar.eventAt) === openMs + (minute - 30) * 60_000 ? 100 : 100.3,
                volume: barVolume,
              })),
            },
            query,
          )
          const ownedLive = Result.getOrThrow(
            makeOwnedJevObservation({
              cycleId: draft.identity.cycleId,
              authorityGenerationHash: 'b'.repeat(64),
              portfolio,
              protocol,
              snapshot,
              xenonHistory,
              equityShortEligibility,
            }),
          )
          const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
          const liveBatch = Result.getOrThrow(
            prepareJevTradingSignalBatch(ownedLive, expiresAt, JevBatchPlanVersion.V8),
          )

          // Simulate Postgres JSONB persistence: strip all in-memory WeakMaps/WeakSets via JSON round-trip.
          const persistedObservation: unknown = JSON.parse(JSON.stringify(ownedLive.payload))
          const persistedPlan: unknown = JSON.parse(JSON.stringify(liveBatch.plan))
          const restoredPlan = Result.getOrThrow(reproduceJevTradingSignalBatch(persistedObservation, persistedPlan))

          expect(restoredPlan.batchId).toBe(liveBatch.plan.batchId)
          expect(restoredPlan.candidates).toEqual(liveBatch.plan.candidates)

          for (const preparedReq of liveBatch.preparedPlan.requests) {
            if (preparedReq === undefined) continue
            const persistedRequest = JSON.parse(JSON.stringify(preparedReq.request)) as typeof preparedReq.request
            const reproduced = Result.getOrThrow(
              reproduceJevRequestFromObservation(persistedRequest, persistedObservation),
            )
            expect(reproduced.requestHash).toBe(preparedReq.request.requestHash)
          }
        },
      ),
      25,
    )
  }, 150_000)
})
