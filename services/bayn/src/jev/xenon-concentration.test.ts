import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { quantityScale } from '../quantity'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { reproduceJevTradingSignalBatchEvidence, resolveXenonV59LiveSignalOptions } from './trading-signals'
import { heldCovariance, independentXenonChoices } from './xenon-concentration'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { xenonTestSession } from './xenon-observed.test-support'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

// Eight disjoint price pulses have equal endpoints and path length. Flipping one
// pulse gives about 0.75 return correlation; flipping four makes it about zero.
const pulse = (signs: string, step: number) => {
  const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
  return sign === '+' ? 5 : sign === '-' ? -5 : 0
}
const path = (centsPerMinute: number, signs: string, minute: number) => {
  const step = Math.min(30, Math.max(0, minute - 30))
  return (10_020 - centsPerMinute * (30 - step) + pulse(signs, step)) / 100
}

const held = (symbol: string, short = false, shares = 150n) => ({
  symbol,
  quantityAtoms: ((short ? -shares : shares) * quantityScale).toString(),
  marketPriceMicros: '99710000',
  stopPriceMicros: short ? '102500000' : '96500000',
  stopLimitPriceMicros: short ? '102800000' : '96200000',
  profitLimitPriceMicros: short ? '87000000' : '112000000',
})

test('a constituent, sector ETF and broad ETF share the portfolio limit even with static ranking', async () => {
  const decide = async (shared: boolean, v59 = false) => {
    const fixture = makeScaleFixture({
      minute: 61,
      protocolDocument: v59 ? candidateJevProtocolV59Document : candidateJevProtocolV60Document,
      heldPositions: [held('NVDA'), held('SMH')],
      xenonFilledSymbols: ['NVDA', 'SMH'],
      closeAtMinute: (symbol, minute) => {
        // Six common pulses and two unique to each leg give 0.75 for all three pairs.
        const signs =
          symbol === 'NVDA' ? '++++++++' : symbol === 'SMH' ? '++++++..++' : shared ? '++++++....++' : '+-+-+-....++'
        return path(1, signs, minute)
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_OFF_FLAGS)
    expect(batch.calledSymbols).toEqual(['QQQ'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_OFF_FLAGS }))
  }
  const independent = await decide(false)
  const shared = await decide(true)
  expect(independent.selectedSymbols).toEqual(['QQQ'])
  expect(BigInt(independent.exitPolicy.plans['QQQ']!.maximumQuantityAtoms)).toBeGreaterThan(0n)
  expect(shared.selectedSymbols).toEqual([])
  expect(shared.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
  const historical = await decide(true, true)
  expect(historical.selectedSymbols).toEqual(['QQQ'])
  expect(historical.entryPlanRejections['QQQ']).toBeUndefined()
}, 20_000)

test('a partially filled core displaces a correlated megacap, not an independent ETF', async () => {
  const decide = async (megacap: string, sparse = false) => {
    const fixture = makeScaleFixture({
      minute: 61,
      heldPositions: [held('AMD', false, 10n)],
      xenonFilledSymbols: ['AMD'],
      closeAtMinute: (symbol, minute) => {
        if (symbol === 'AMD' && sparse && minute % 2 !== 0 && minute < 60) return null
        if (symbol === 'AMD') return path(3, '++++++++', minute)
        if (symbol === 'MSFT') return path(2, megacap, minute)
        if (symbol === 'QQQ') return path(1, '++--++--', minute)
        return path(0.5, '', minute)
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS)
    expect(batch.calledSymbols).toEqual(['MSFT', 'QQQ'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
  }

  const independent = await decide('+-+-+-+-')
  expect(independent.selectedSymbols).toEqual(['MSFT'])
  const shared = await decide('+++++++-')
  expect(shared.selectedSymbols).toEqual(['QQQ'])
  expect(shared.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
  expect(BigInt(shared.exitPolicy.plans['QQQ']!.maximumQuantityAtoms)).toBeGreaterThan(0n)
  // Many matched closes, but no adjacent matched returns. Do not bridge the gaps.
  const sparse = await decide('+++++++-', true)
  expect(sparse.selectedSymbols).toEqual(independent.selectedSymbols)
  expect(sparse.exitPolicy.plans['MSFT']!.maximumQuantityAtoms).toBe(
    independent.exitPolicy.plans['MSFT']!.maximumQuantityAtoms,
  )
  expect(BigInt(sparse.exitPolicy.plans['MSFT']!.maximumQuantityAtoms)).toBeLessThanOrEqual(10n * quantityScale)
})

test('a filled benchmark keeps its signal and exposure but never spends another slot', async () => {
  const decide = async (constituent: string) => {
    const fixture = makeScaleFixture({
      minute: 61,
      heldPositions: [held('IWM')],
      xenonFilledSymbols: ['IWM'],
      closeAtMinute: (symbol, minute) => {
        if (symbol === 'IWM') return path(1, '++++++++', minute)
        if (symbol === 'QQQ') return path(2, '++--++--', minute)
        if (symbol === 'NVDA') return path(3, constituent, minute)
        if (symbol === 'MSFT') return path(2.5, '++--++--', minute)
        return path(0.5, '', minute)
      },
    })
    const options = { featureFlags: OBSERVED_ON_FLAGS }
    const { verified } = fixture.owned
    const live = Result.getOrThrow(resolveXenonV59LiveSignalOptions(verified, undefined, options))
    const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(verified, { ...options, ...live }))
    expect(plan.rqBps).toBeCloseTo((100.2 / 99.9 - 1) * 10_000)
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS)
    expect(batch.calledSymbols).toEqual(['MSFT', 'NVDA'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, options))
  }
  const independent = await decide('+-+-+-+-')
  expect(independent.selectedSymbols).toEqual(['NVDA'])
  const shared = await decide('+++++++-')
  expect(shared.selectedSymbols).toEqual(['MSFT'])
  expect(shared.entryPlanRejections['NVDA']).toBe('NO_FUNDED_CANDIDATES')
  expect(BigInt(shared.exitPolicy.plans['MSFT']!.maximumQuantityAtoms)).toBeGreaterThan(0n)
})

test('uses the next eligible independent core and ETF beside a pinned fill without expanding inference', async () => {
  const decide = async (blocked?: 'stopped' | 'reentry' | 'faded') => {
    const fixture = makeScaleFixture({
      minute: 61,
      heldPositions: [held('NVDA')],
      xenonFilledSymbols: ['NVDA'],
      graceCloses: blocked === 'faded' ? { AMZN: 100.01 } : {},
      sessionStoppedSides:
        blocked === 'stopped' ? [{ symbol: 'AMZN', side: 'LONG', stoppedAt: xenonTestSession.at(55) }] : [],
      closeAtMinute: (symbol, minute) => {
        if (symbol === 'NVDA') return path(3, '++++++++', minute)
        // Both leaders crowd the fill. Each substitute tracks the other
        // blocked leader, but not the fill or the other substitute.
        if (symbol === 'MSFT') return path(2.5, '++..++..', minute)
        if (symbol === 'AMZN') return path(0.7, '+-+-+-+-', minute)
        if (symbol === 'QQQ') return path(1.5, '+.+.+.+.', minute)
        if (symbol === 'IWM') return path(1, '++--++--', minute)
        return path(0.5, '', minute)
      },
    })
    const signalOptions =
      blocked === 'reentry'
        ? {
            sessionClosedRoundTrips: [
              { symbol: 'AMZN', side: 'LONG' as const, netPnlMicros: '-25000000', closedAt: xenonTestSession.at(40) },
            ],
          }
        : {}
    const options = { featureFlags: OBSERVED_ON_FLAGS, ...signalOptions }
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, { signalOptions })
    const expected = blocked === 'faded' ? ['IWM'] : blocked ? ['IWM', 'MSFT'] : ['AMZN', 'IWM']
    expect(batch.calledSymbols).toEqual(expected)
    const replay = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.evidence.batchPlan, options),
    )
    expect(replay.plan.batchId).toBe(batch.plan.batchId)
    return Result.getOrThrow(decideJevEntry(batch.evidence, options))
  }
  const active = await decide()
  expect(active.selectedSymbols).toEqual(['IWM'])
  expect(BigInt(active.exitPolicy.plans['IWM']!.maximumQuantityAtoms)).toBeGreaterThan(0n)
  const faded = await decide('faded')
  expect(faded.selectedSymbols).toEqual(['IWM'])
  for (const reason of ['stopped', 'reentry'] as const) {
    const blocked = await decide(reason)
    expect(blocked.selectedSymbols).toEqual(['IWM'])
    expect(blocked.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
  }
}, 20_000)

test('funds two independent legs rather than their common proxy, and retries after a veto', async () => {
  const fixture = makeScaleFixture({
    minute: 60,
    closeAtMinute: (symbol, minute) => {
      if (symbol === 'SMH') return path(3, '++++++++', minute)
      if (symbol === 'MSFT') return path(2, '++++', minute)
      if (symbol === 'QQQ') return path(1, '....++++', minute)
      return path(0.5, '', minute)
    },
  })
  const decide = async (veto?: string) => {
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, new Set(veto ? [veto] : []))
    expect(batch.calledSymbols).toEqual(['MSFT', 'QQQ', 'SMH'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
  }
  const independent = await decide()
  expect(independent.selectedSymbols).toEqual(['MSFT'])
  expect(independent.entryPlanRejections['SMH']).toBe('NO_FUNDED_CANDIDATES')
  expect(independent.entryPlanRejections['QQQ']).toBeUndefined()
  const stronger = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
    responseFor: (symbol, request) =>
      makeV59Response(request, symbol === 'SMH' ? { catalyst: 0.97, excursion: 0.97 } : undefined),
  })
  const preferred = Result.getOrThrow(decideJevEntry(stronger.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
  expect(preferred.selectedSymbols).toEqual(['SMH'])
  expect(preferred.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
  expect(preferred.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
  const veto = await decide('MSFT')
  expect(veto.selectedSymbols).toEqual(['SMH'])
  expect(veto.entryPlanRejections['MSFT']).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
  expect(veto.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
})

test('a non-borrowable short releases its reservation to the next admitted leg', async () => {
  const fixture = makeScaleFixture({
    minute: 60,
    decliningP2: true,
    shortAllowed: true,
    closeAtMinute: (symbol, minute) => {
      const t = Math.max(0, minute - 30)
      const drift = symbol === 'NVDA' ? 3 : symbol === 'MSFT' ? 2 : symbol === 'QQQ' ? 1 : 0.5
      return (10_000 + (30 - t) * drift + pulse('++++++++', t)) / 100
    },
  })
  const options = { featureFlags: OBSERVED_ON_FLAGS }
  const { verified } = fixture.owned
  const batch = await buildBatchResultForFixture(fixture, options.featureFlags)
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, options))
  expect(target.selectedSymbols).toEqual(['NVDA'])
  expect(target.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
  const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(verified, options))
  const result = Result.getOrThrow(
    selectFundedXenonBasket(
      {
        ...verified,
        equityShortEligibility: {
          ...verified.equityShortEligibility,
          NVDA: { ...verified.equityShortEligibility!['NVDA']!, easyToBorrow: false },
        },
      },
      entryCapacity(verified, options)!,
      plan,
      (symbol) => ({
        request: batch.requestsBySymbol.get(symbol)!,
        rawResponse: batch.responsesBySymbol.get(symbol),
      }),
      options,
    ),
  )
  expect(result.selected.map((leg) => leg.symbol)).toEqual(['MSFT'])
  expect(result.entryPlanRejections['NVDA']).toBe('NO_FUNDED_CANDIDATES')
  expect(result.entryPlanRejections['MSFT']).toBeUndefined()
  expect(result.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
})

test('the overlay counts held exposures across groups, not an offsetting hedge', async () => {
  const decide = async (short: boolean, etfSigns: string, inverse = false, alternative = false) => {
    const fixture = makeScaleFixture({
      minute: 29,
      shortAllowed: true,
      initialHalfSpreadUsd: 0.01,
      trending: false,
      flatWithDrift: 'down',
      heldPositions: [held('MRVL', false), held('META', short)],
      closeAtMinute: (symbol, t, close) => {
        if (t < 2) return close
        const signs =
          symbol === 'MRVL' || symbol === 'META' ? '++++++++' : alternative && symbol === 'IWM' ? '+-+-+-+-' : etfSigns
        const direction = symbol === 'META' && inverse ? -1 : 1
        return (10_000 - t + direction * 3 * pulse(signs, t)) / 100
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(batch.calledSymbols).toEqual([alternative ? 'IWM' : 'QQQ'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
  }

  const independent = await decide(false, '+-+-+-+-')
  expect(independent.selectedSymbols).toEqual(['QQQ'])
  const duplicate = await decide(false, '++++++++')
  expect(duplicate.selectedSymbols).toEqual([])
  expect(duplicate.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
  const offset = await decide(true, '++++++++')
  expect(offset.selectedSymbols).toEqual(['QQQ'])
  expect(offset.exitPolicy.plans['QQQ']!.maximumQuantityAtoms).toBe(
    independent.exitPolicy.plans['QQQ']!.maximumQuantityAtoms,
  )
  const reinforcing = await decide(true, '++++++++', true)
  expect(reinforcing.selectedSymbols).toEqual([])
  const alternative = await decide(false, '++++++++', false, true)
  expect(alternative.selectedSymbols).toEqual(['IWM'])
}, 20_000)

test('observed rolling funding prefers lower marginal covariance only for tied admissions against actual fills', async () => {
  const decide = async (hedge: string, strong = false, unavailable = false) => {
    const fixture = makeScaleFixture({
      minute: 61,
      heldPositions: [held('AMD', false, 10n)],
      xenonFilledSymbols: ['AMD'],
      closeAtMinute: (symbol, minute) => {
        if (symbol === 'AMD') return path(3, '++++++++', minute)
        if (symbol === 'MSFT') return path(2, '+-+-+-+-', minute)
        if (symbol === 'QQQ') return path(1, '++--++--', minute)
        return path(0.5, '', minute)
      },
      trending: false,
      priorClose: (symbol, day, close) => {
        if (day === 9 || day % 2 !== 0) return close
        if (unavailable && symbol === 'QQQ') return close
        return close + (symbol === hedge ? -1 : 1)
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (symbol, request) =>
        makeV59Response(request, strong && symbol === 'MSFT' ? { catalyst: 0.97, excursion: 0.97 } : undefined),
    })
    expect(batch.calledSymbols).toEqual(['MSFT', 'QQQ'])
    return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
  }
  const diversifier = await decide('QQQ')
  expect(diversifier.selectedSymbols).toEqual(['QQQ'])
  expect(BigInt(diversifier.exitPolicy.plans['QQQ']!.maximumQuantityAtoms)).toBeGreaterThan(0n)
  expect((await decide('MSFT')).selectedSymbols).toEqual(['MSFT'])
  expect((await decide('QQQ', true)).selectedSymbols).toEqual(['MSFT'])
  expect((await decide('QQQ', false, true)).selectedSymbols).toEqual(['MSFT'])
})

test('marginal covariance uses signed market value, completed common dates and both order sides', () => {
  const observedAt = '2026-12-29T14:30:00.000Z'
  const symbols = ['AMD', 'SMH', 'MSFT', 'QQQ']
  const { xenonHistory } = v59SessionFixture(symbols, 'paper', observedAt, Date.parse(observedAt), true)
  const orders = [
    { symbol: 'MSFT', side: 'LONG' },
    { symbol: 'QQQ', side: 'SHORT' },
  ] as const
  const positions = new Map([
    ['AMD', { quantityAtoms: '100', marketValueMicros: '2000' }],
    ['SMH', { quantityAtoms: '-10', marketValueMicros: '1000' }],
  ])
  const compare = (history = xenonHistory) => heldCovariance(history, '2026-12-29', positions, orders)
  const initial = compare()!
  expect(initial.get('MSFT')!).toBeGreaterThan(0n)
  expect(initial.get('QQQ')).toBe(-initial.get('MSFT')!)
  positions.set('SMH', { quantityAtoms: '-20', marketValueMicros: '-3000' })
  expect(compare()!.get('MSFT')).toBe(initial.get('QQQ'))
  expect(heldCovariance(xenonHistory, '2026-12-28', positions, orders)).toBeUndefined()
  expect(compare(xenonHistory.slice(0, 5))).toBeUndefined()
  const day = xenonHistory[3]!
  const stats = day.symbols['MSFT']!
  const { MSFT: _discarded, ...rest } = day.symbols
  expect(compare(xenonHistory.with(3, { ...day, symbols: rest }))).toBeUndefined()
  expect(compare(xenonHistory.with(3, { ...day, symbols: { ...rest, MSFT: { ...stats, close: 50 } } }))).toBeUndefined()
})

test('observed rolling enforces single-leg cluster cap even when peer correlation is unavailable', () => {
  const smh = { symbol: 'SMH', side: 'LONG' } as Parameters<
    typeof independentXenonChoices
  >[0]['choices'][number][number]
  const qqq = { symbol: 'QQQ', side: 'LONG' } as Parameters<
    typeof independentXenonChoices
  >[0]['choices'][number][number]
  const choices = [[smh, qqq], [smh], [qqq]] as const
  const held = new Map([['NVDA', 'LONG' as const]])
  const policy = {
    schemaVersion: 'bayn.jev-portfolio-risk-policy.v1' as const,
    maxConcurrentPositions: 3,
    maxPortfolioGrossWeightBps: 10_000,
    maxPortfolioNetDirectionalWeightBps: 10_000,
    maxAggregateOpenRiskBps: 200,
    maxPerPositionWeightBps: 5_000,
    maxSameDirectionPerCluster: 2 as const,
    riskBudgetBps: 200,
    hardHaltDrawdownBps: 500,
    maxSinglePositionNotionalMicros: '100000000000',
    maxTotalNotionalMicros: '100000000000',
  }

  // Under observed rolling (maxCoreLegsPerCluster = 1), SMH cannot stack onto held NVDA (both SEMICONDUCTORS)
  // even when peer correlation is unavailable (peers = null), while independent cross-cluster QQQ remains allowed.
  const observedAllowed = independentXenonChoices({
    choices,
    held,
    policy,
    peers: null,
    originatingMinute: 61,
    observedQuality: () => 100n,
  })
  expect(observedAllowed).toEqual([[qqq]])

  // Under static ranking (observedQuality = undefined), policy.maxSameDirectionPerCluster (2) still governs.
  const staticAllowed = independentXenonChoices({
    choices,
    held,
    policy,
    peers: null,
    originatingMinute: 61,
    observedQuality: undefined,
  })
  expect(staticAllowed).toEqual([[smh, qqq], [smh], [qqq]])
})
