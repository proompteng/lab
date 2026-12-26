import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { canonicalHashV1Result } from '../../src/hash'
import { makeJevObservation } from '../../src/jev/observation'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../src/jev/native.test-support'
import { JevPurpose } from '../../src/jev/portfolio'
import { candidateJevProtocolV59Document } from '../../src/jev/protocol'
import { makeV59Response, v59SessionFixture } from '../../src/jev/v59-xenon-cutover.test-support'
import { originatingXenonDecisionMinute } from '../../src/jev/xenon-signals'
import { regularEquitySessions } from '../../src/market-hours'
import { reconciledStateHash } from '../../src/reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../../src/strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import { prepareOpeningHedge, reconstructOpeningHedgeExecution, replayOpeningHedge } from './opening-hedge'

const makeFixture = (options?: {
  readonly blockedOpening?: boolean
  readonly minute?: number
  readonly trending?: boolean
  readonly barVolume?: number
  readonly wideQuoteSymbol?: string
  readonly spreadFactor?: number
  readonly filledSymbol?: string
  readonly filledShares?: bigint
  readonly filledSide?: 'LONG' | 'SHORT'
  readonly marketPriceDrift?: number
}) => {
  const minute = options?.minute ?? 1
  const document = candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const trending = options?.trending ?? true
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt, options)
  const driftedPositions =
    options?.marketPriceDrift === undefined || options.filledSymbol === undefined
      ? null
      : basePortfolio.brokerState.positions.map((pos) => {
          if (pos.symbol !== options.filledSymbol) return pos
          const shares = Number(pos.quantityAtoms) / 1e9
          const marketValueMicros = Math.round(shares * options.marketPriceDrift! * 1e6)
          const unrealizedPnlMicros = marketValueMicros - Number(pos.costBasisMicros)
          return {
            ...pos,
            marketPriceMicros: String(Math.round(options.marketPriceDrift! * 1e6)),
            marketValueMicros: String(marketValueMicros),
            unrealizedPnlMicros: String(unrealizedPnlMicros),
          }
        })
  const driftedState = driftedPositions === null ? null : { ...basePortfolio.brokerState, positions: driftedPositions }
  const driftedHash = driftedState === null ? null : Result.getOrThrow(reconciledStateHash(driftedState))
  const portfolio =
    driftedState === null || driftedHash === null
      ? basePortfolio
      : {
          ...basePortfolio,
          brokerState: {
            ...driftedState,
            reconciliation: {
              ...driftedState.reconciliation,
              expectedHash: driftedHash,
              observedHash: driftedHash,
            },
          },
        }
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol((sym) => (options?.wideQuoteSymbol === sym ? (options.spreadFactor ?? 0.008) : 0.002)),
    100,
    perSymbol(() => 1_000),
  )
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      trades: raw.trades.map((trade) => {
        if (options?.blockedOpening !== true) return trade
        if (trade.symbol === 'NFLX') return { ...trade, price: 60.03 }
        if (trade.symbol === 'TSLA') return { ...trade, price: 395.56 }
        return trade
      }),
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
        ...(options?.blockedOpening === true && bar.symbol === 'NFLX'
          ? { open: 60.1, high: 60.3, low: 59.8, close: 60.03, vwap: 60.03 }
          : {}),
        ...(options?.blockedOpening === true && bar.symbol === 'TSLA'
          ? { open: 395.56, high: 395.6, low: 395.1, close: 395.56, vwap: 395.56 }
          : {}),
        ...(options?.blockedOpening === true && bar.symbol === 'AMZN' ? { open: 100.1 } : {}),
        ...(options?.barVolume === undefined ? {} : { volume: options.barVolume }),
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    true,
    trending,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  if (options?.blockedOpening === true) for (const day of xenonHistory) day.symbols['SMH'].rangeBps = 150
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  return { observation, observedAt, openMs, sessionDate }
}

const makeReceipts = (prepared: ReturnType<typeof prepareOpeningHedge>, observedAt: string, vetoSymbol?: string) =>
  prepared.requests.map(({ symbol, request, requestHash }) => {
    const response = makeV59Response(request, symbol === vetoSymbol ? { chartIdentifiable: 0.05 } : undefined)
    return {
      requestHash,
      response,
      responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
      startedAt: observedAt,
      completedAt: observedAt,
    }
  })

const makeSessionBars = (symbols: readonly string[], endMinute = 125, overrides?: (s: string, m: number) => number) =>
  symbols.flatMap((symbol) =>
    Array.from({ length: endMinute + 1 }, (_, minute) => {
      const px = overrides?.(symbol, minute) ?? 100
      return { symbol, minute, open: px, high: px + 0.5, low: px - 0.5, close: px, volume: 5_000 }
    }),
  )

test('regression: pre-inference exclusions are never misattributed as Jev rejections', () => {
  const { observation, observedAt } = makeFixture({
    barVolume: 5_000,
    wideQuoteSymbol: 'QQQ',
    spreadFactor: 0.012,
  })
  const prepared = prepareOpeningHedge(observation)
  expect(prepared.report.rejected['QQQ']).toBe('unfunded')
  const replayed = replayOpeningHedge({
    ...observation,
    inferences: makeReceipts(prepared, observedAt),
  })
  expect(replayed.rejected['QQQ']).toBe('unfunded')
  expect(replayed.rejections).not.toBeNull()
  expect(Object.hasOwn(replayed.rejections!, 'QQQ')).toBe(false)
  expect(replayed.selected?.symbol).toBe('AAPL')
})

test('tracks partial fill using averageEntryPriceMicros (not drifted market price) and computes unwind deadline', () => {
  const { observation, observedAt, openMs } = makeFixture({
    minute: 2,
    barVolume: 5_000,
    filledSymbol: 'AMZN',
    filledShares: 40n,
    filledSide: 'SHORT',
    marketPriceDrift: 125,
  })
  const prepared = prepareOpeningHedge(observation)
  const replayed = replayOpeningHedge({
    ...observation,
    inferences: makeReceipts(prepared, observedAt),
  })
  expect(replayed.hedgeStatus).toBe('COMPLETING_HEDGE')
  expect(replayed.filledLegs).toHaveLength(1)
  const leg = replayed.filledLegs[0]!
  expect(leg.symbol).toBe('AMZN')
  expect(leg.isPartialFill).toBe(true)
  expect(leg.filledQuantityAtoms).toBe('40000000000')
  // Uses averageEntryPriceMicros (100), not drifted marketPriceMicros (125).
  expect(leg.filledNotionalUsd).toBe(4_000)
  expect(replayed.filledGrossExposureUsd).toBe(4_000)
  expect(replayed.filledNetExposureUsd).toBe(4_000)
  expect(leg.fillRatio).toBeCloseTo(4_000 / leg.plannedNotionalUsd, 6)
  expect(replayed.unwindDeadlineAt).not.toBeNull()
  const unwindOffsetMs = Date.parse(replayed.unwindDeadlineAt!) - openMs
  // Opening window lastRangeEndAt is open+4m, plus 1m interval, delay, validity, and quote age -> minute 5+.
  expect(unwindOffsetMs).toBeGreaterThanOrEqual(5 * 60_000)
  expect(unwindOffsetMs).toBeLessThan(6 * 60_000)
})

test('marks aborted hedge unwind required when directional leg is filled and hedge is vetoed', () => {
  const { observation, observedAt } = makeFixture({
    minute: 2,
    barVolume: 5_000,
    filledSymbol: 'NVDA',
    filledShares: 100n,
    filledSide: 'LONG',
  })
  const prepared = prepareOpeningHedge(observation)
  const replayed = replayOpeningHedge({
    ...observation,
    inferences: makeReceipts(prepared, observedAt, 'AAPL'),
  })
  expect(replayed.selected).toBeNull()
  expect(replayed.hedgeStatus).toBe('ABORTED_HEDGE_UNWIND_REQUIRED')
  expect(replayed.unwindDeadlineAt).not.toBeNull()
  expect(replayed.realizedCostUsd).toBeNull()
})

test('reconstructOpeningHedgeExecution wires F1 and F3_W1A outcomes including Dec 23 stranded NVDA', () => {
  // F1 through replayOpeningHedge populates realizedCostUsd only when execution payload is supplied.
  const f1 = makeFixture({ minute: 2, barVolume: 5_000, filledSymbol: 'NVDA', filledShares: 100n, filledSide: 'LONG' })
  const f1Prepared = prepareOpeningHedge(f1.observation)
  const f1BaselineSymbols = f1Prepared.report.baseline.map((o) => o.symbol)
  const f1Bars = makeSessionBars(f1BaselineSymbols, 125, (s, m) => (s === 'NVDA' && m === 5 ? 99 : 100))
  const f1WithExec = replayOpeningHedge({
    ...f1.observation,
    inferences: makeReceipts(f1Prepared, f1.observedAt, 'AAPL'),
    execution: {
      bars: f1Bars,
      executions: [
        { symbol: 'NVDA', status: 'FILLED', fillMinute: 2, filledQuantityAtoms: '100000000000' },
        { symbol: 'AAPL', status: 'ABORTED', reason: 'jev_veto' },
      ],
    },
  })
  expect(f1WithExec.executionOutcome?.executionState).toBe('ABORTED_HEDGE_UNWOUND')
  expect(f1WithExec.realizedCostUsd).toBe(f1WithExec.executionOutcome?.netUsd)
  expect(f1WithExec.realizedCostUsd!).toBeLessThan(-100)

  // F3_W1A (non-F1) works through reconstructOpeningHedgeExecution without throwing F1-only error.
  const f3 = makeFixture({ minute: 2, barVolume: 5_000, trending: false })
  const f3Exec = reconstructOpeningHedgeExecution({
    ...f3.observation,
    execution: {
      bars: makeSessionBars(
        ['AAPL', 'AMZN', 'COHR', 'INTC', 'META', 'MRVL', 'MSFT', 'MU', 'NFLX', 'NVDA', 'TSLA', 'AMD', 'AVGO', 'GOOGL'],
        125,
      ),
      executions: [],
    },
  })
  expect(f3Exec.baseline.every((o) => o.tag.startsWith('F3_W1A_'))).toBe(true)
  expect(f3Exec.executionOutcome.executionState).toBe('NO_FILLS')
  expect(f3Exec.realizedCostUsd).toBe(0)
  expect(() => prepareOpeningHedge(f3.observation)).toThrow(/Expected an F1/)

  // Negative controls: hash mismatch and missing execution payload fail closed.
  expect(() =>
    reconstructOpeningHedgeExecution({
      ...f3.observation,
      contentHash: '0'.repeat(64),
      execution: { bars: [], executions: [] },
    }),
  ).toThrow(/hash/)
  expect(() => reconstructOpeningHedgeExecution(f3.observation)).toThrow(/execution payload/)
})
