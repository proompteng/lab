import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { sipEquityMarketProfile } from '../market-data/sip/market-profile'
import { EquityCutFeed, SipDelayClass, SipMarketSession, sipTopics } from '../market-data/sip/provenance'
import { sipUniverse } from '../market-data/sip/universe'
import { currentEquityUniverse, intradaySourceTopics } from '../strategy/intraday-market'
import { evaluateEntrySpreadGate, summarizeSpreadStarvation, type EntrySpreadGatePolicy } from './spread-gate'

const observedAt = '2026-12-10T15:00:01.000000000Z'
const regularSession = {
  regularOpenAt: '2026-12-10T14:30:00.000Z',
  regularCloseAt: '2026-12-10T21:00:00.000Z',
}

const observation = (feed: EquityCutFeed, symbol: string, spreadBps: number) => ({
  observedAt,
  regularSession,
  quote: {
    provider: 'alpaca',
    feed,
    ...(feed === EquityCutFeed.Sip
      ? {
          delay_class: SipDelayClass.RealTimeConsolidated,
          source_topic: sipTopics.quotes,
          universe_id: sipUniverse.id,
          universe_symbol_hash: sipUniverse.symbolHash,
        }
      : {
          delay_class: 'real_time_exchange_only',
          source_topic: intradaySourceTopics.quotes,
          universe_id: currentEquityUniverse.id,
          universe_symbol_hash: currentEquityUniverse.symbolHash,
        }),
    symbol,
    market_session: SipMarketSession.Regular,
    event_at: '2026-12-10T15:00:00.000000000Z',
    ingested_at: '2026-12-10T15:00:00.001000000Z',
    schema_version: 1,
    source_partition: 0,
    source_offset: '9007199254740993',
    // Exact whole-micro prices around a $100 midpoint.
    bid_price: (100_000_000 - spreadBps * 5_000) / 1_000_000,
    ask_price: (100_000_000 + spreadBps * 5_000) / 1_000_000,
    bid_size: 20,
    ask_size: 50,
  },
})

const policy = (feed: EquityCutFeed, maximumSpreadBps = 5): EntrySpreadGatePolicy => ({
  schemaVersion: 'bayn.jev-spread-gate-policy.v1',
  feed,
  maximumSpreadBps,
  minimumDisplayedSize: 20,
  maximumQuoteAgeMs: 1_000,
  maximumHalfSpreadToTargetRatioBps: 1_000,
  maximumSymbolEntryShareBps: 3_500,
})

const sip = observation(EquityCutFeed.Sip, 'NVDA', 4)
const sipPolicy = policy(EquityCutFeed.Sip)

test.each([
  ['IEX under SIP policy', observation(EquityCutFeed.Iex, 'NVDA', 2).quote, sipPolicy],
  ['SIP under IEX policy', sip.quote, policy(EquityCutFeed.Iex)],
  ['delayed SIP', { ...sip.quote, feed: 'delayed_sip' }, sipPolicy],
] as const)('rejects %s without reporting any spread or substituting a feed', (_label, quote, policy) => {
  expect(evaluateEntrySpreadGate({ observation: { ...sip, quote }, policy })).toEqual({
    admitted: false,
    reason: 'FEED_MISMATCH',
    spreadBpsMicros: null,
    estimatedHalfSpreadCostBpsMicros: null,
  })
})

test.each([
  ['wrong topic', { source_topic: sipTopics.trades }, 'INVALID_QUOTE_PROVENANCE'],
  ['wrong universe', { universe_symbol_hash: currentEquityUniverse.symbolHash }, 'INVALID_QUOTE_PROVENANCE'],
  ['wrong delay', { delay_class: 'delayed_15m_consolidated' }, 'INVALID_QUOTE_PROVENANCE'],
  ['extended-hours SIP', { market_session: SipMarketSession.Pre }, 'INVALID_QUOTE_PROVENANCE'],
  ['ingested before event', { ingested_at: '2026-12-10T14:59:59.999999999Z' }, 'INVALID_QUOTE_PROVENANCE'],
  ['future event', { event_at: '2026-12-10T15:00:01.000000001Z' }, 'FUTURE_QUOTE'],
  ['future ingestion', { ingested_at: '2026-12-10T15:00:01.000000001Z' }, 'FUTURE_QUOTE'],
  ['stale by one nanosecond', { event_at: '2026-12-10T14:59:59.999999999Z' }, 'STALE_QUOTE'],
  ['crossed', { bid_price: 100.03 }, 'CROSSED_OR_INVALID_QUOTE'],
  ['zero price', { ask_price: 0 }, 'CROSSED_OR_INVALID_QUOTE'],
  ['sub-micro precision', { ask_price: 100.0200001 }, 'CROSSED_OR_INVALID_QUOTE'],
  ['withdrawn bid', { bid_size: 0 }, 'DISPLAYED_SIZE'],
  ['withdrawn ask', { ask_size: 0 }, 'DISPLAYED_SIZE'],
  ['undersized displayed bid', { bid_size: 19 }, 'DISPLAYED_SIZE'],
] as const)('rejects %s', (_label, change, reason) => {
  const quote = { ...sip.quote, ...change }
  expect(evaluateEntrySpreadGate({ observation: { ...sip, quote }, policy: sipPolicy })).toMatchObject({
    admitted: false,
    reason,
  })
})

test('SIP needs provider RTH bounds and accepts a locked quote exactly at the age and size limits', () => {
  const { regularSession: _session, ...withoutSession } = sip
  expect(evaluateEntrySpreadGate({ observation: withoutSession, policy: sipPolicy })).toMatchObject({
    admitted: false,
    reason: 'INVALID_QUOTE_PROVENANCE',
  })
  const quote = { ...sip.quote, ask_price: sip.quote.bid_price }
  expect(evaluateEntrySpreadGate({ observation: { ...sip, quote }, policy: sipPolicy })).toEqual({
    admitted: true,
    reason: null,
    spreadBpsMicros: 0,
    estimatedHalfSpreadCostBpsMicros: 0,
  })
})

test('IEX quotes must come from the IEX archive and be causal at the cut', () => {
  const iex = observation(EquityCutFeed.Iex, 'INTC', 2)
  const iexPolicy = policy(EquityCutFeed.Iex)
  for (const [change, reason] of [
    [{ source_topic: sipTopics.quotes }, 'INVALID_QUOTE_PROVENANCE'],
    [{ event_at: '2026-12-10T14:59:59.999999999Z' }, 'STALE_QUOTE'],
    [{ ingested_at: '2026-12-10T15:00:01.000000001Z' }, 'FUTURE_QUOTE'],
  ] as const) {
    expect(
      evaluateEntrySpreadGate({ observation: { ...iex, quote: { ...iex.quote, ...change } }, policy: iexPolicy }),
    ).toMatchObject({ admitted: false, reason })
  }
  expect(evaluateEntrySpreadGate({ observation: iex, policy: iexPolicy }).admitted).toBe(true)
})

test('exact 5 bps admits and one price micro wider rejects', () => {
  const atCap = observation(EquityCutFeed.Sip, 'NVDA', 5)
  expect(evaluateEntrySpreadGate({ observation: atCap, policy: sipPolicy })).toEqual({
    admitted: true,
    reason: null,
    spreadBpsMicros: 5_000_000,
    estimatedHalfSpreadCostBpsMicros: 2_500_000,
  })
  const wider = { ...atCap, quote: { ...atCap.quote, ask_price: 100.025001 } }
  expect(evaluateEntrySpreadGate({ observation: wider, policy: sipPolicy })).toMatchObject({
    admitted: false,
    reason: 'SPREAD_EXCEEDS_CAP',
    spreadBpsMicros: 5_000_099,
  })
})

test('price comparisons retain an IEX decimal micro lost in Float64 and in rounded telemetry', () => {
  const iex = observation(EquityCutFeed.Iex, 'INTC', 5)
  const iexPolicy = policy(EquityCutFeed.Iex)
  const equal = { ...iex, quote: { ...iex.quote, bid_price: '19995000000', ask_price: '20005000000' } }
  const wider = { ...equal, quote: { ...equal.quote, ask_price: '20005000000.000001' } }
  expect(Number(equal.quote.ask_price)).toBe(Number(wider.quote.ask_price))
  expect(evaluateEntrySpreadGate({ observation: equal, policy: iexPolicy }).admitted).toBe(true)
  expect(evaluateEntrySpreadGate({ observation: wider, policy: iexPolicy })).toMatchObject({
    admitted: false,
    reason: 'SPREAD_EXCEEDS_CAP',
    spreadBpsMicros: 5_000_000,
  })
})

test('a 4 bps spread consumes too much of a 12 bps target, but not a 30 bps target', () => {
  const decide = (targetDistanceMicros: unknown) =>
    evaluateEntrySpreadGate({ observation: { ...sip, targetDistanceMicros }, policy: sipPolicy })
  expect(decide('120000')).toEqual({
    admitted: false,
    reason: 'SPREAD_CONSUMES_TARGET',
    spreadBpsMicros: 4_000_000,
    estimatedHalfSpreadCostBpsMicros: 2_000_000,
  })
  expect(decide('300000').admitted).toBe(true)
  expect(decide('200000').admitted).toBe(true)
  expect(decide('199999')).toMatchObject({ admitted: false, reason: 'SPREAD_CONSUMES_TARGET' })
  for (const invalid of ['0', '-1', '0.5', null]) {
    expect(decide(invalid)).toMatchObject({ admitted: false, reason: 'INVALID_TARGET_DISTANCE' })
  }
})

test('half a price micro is not truncated before the target comparison', () => {
  const oddSpread = {
    ...sip,
    quote: { ...sip.quote, bid_price: 100, ask_price: 100.000001 },
    targetDistanceMicros: '1',
  }
  const decide = (maximumHalfSpreadToTargetRatioBps: number) =>
    evaluateEntrySpreadGate({ observation: oddSpread, policy: { ...sipPolicy, maximumHalfSpreadToTargetRatioBps } })
  expect(decide(5_000).admitted).toBe(true)
  expect(decide(4_999)).toMatchObject({ admitted: false, reason: 'SPREAD_CONSUMES_TARGET' })
})

test('malformed policies fail closed before any gate can admit', () => {
  for (const change of [
    { schemaVersion: 'bayn.jev-spread-gate-policy.v2' },
    { feed: 'delayed_sip' },
    { maximumSpreadBps: 0.5 },
    { maximumQuoteAgeMs: Number.MAX_SAFE_INTEGER + 1 },
    { maximumQuoteAgeMs: Infinity },
    { minimumDisplayedSize: 0 },
    { maximumHalfSpreadToTargetRatioBps: -1 },
    { maximumHalfSpreadToTargetRatioBps: undefined },
    { maximumSymbolEntryShareBps: 10_001 },
  ]) {
    expect(() => evaluateEntrySpreadGate({ observation: sip, policy: { ...sipPolicy, ...change } })).toThrow()
  }
})

const policies = [
  { id: 'iex_5bps', policy: policy(EquityCutFeed.Iex) },
  { id: 'sip_5bps', policy: sipPolicy },
  { id: 'iex_15bps', policy: policy(EquityCutFeed.Iex, 15) },
]
const distorted = [
  ...[1, 2, 3, 4].map((spread) => observation(EquityCutFeed.Iex, 'INTC', spread)),
  ...[4, 8, 12, 16].map((spread) => observation(EquityCutFeed.Iex, 'AMZN', spread)),
  ...[1, 8, 30, 40].map((spread) => observation(EquityCutFeed.Iex, 'NVDA', spread)),
]
const consolidated = ['INTC', 'AMZN', 'NVDA'].flatMap((symbol) =>
  [1, 2, 1, 2].map((spread) => observation(EquityCutFeed.Sip, symbol, spread)),
)

test('feed-pure denominators reproduce INTC-heavy IEX admission and lower SIP HHI', () => {
  const observations = [...distorted, ...consolidated]
  const report = summarizeSpreadStarvation(observations, policies)
  expect(report.schemaVersion).toBe('bayn.spread-starvation-report.v1')
  const [iex15, iex5, sip5] = report.policies
  expect(iex5).toMatchObject({
    id: 'iex_5bps',
    observationCount: 12,
    admittedCount: 6,
    passRateBpsMicros: 5_000_000_000,
    exclusionCounts: { SPREAD_EXCEEDS_CAP: 6, FEED_MISMATCH: 0 },
    hhiMicros: 5_000_000_000,
    maxSymbolEntryShareBpsMicros: 6_666_666_666,
    symbolEntryShareCapExceeded: true,
    symbols: [
      {
        symbol: 'AMZN',
        observationCount: 4,
        admittedCount: 1,
        passRateBpsMicros: 2_500_000_000,
        spreadSampleCount: 4,
        spreadPercentilesBpsMicros: { p25: 4_000_000, p50: 8_000_000, p75: 12_000_000, p90: 16_000_000 },
        exclusionCounts: { SPREAD_EXCEEDS_CAP: 3 },
      },
      {
        symbol: 'INTC',
        observationCount: 4,
        admittedCount: 4,
        passRateBpsMicros: 10_000_000_000,
        symbolEntryShareCapExceeded: true,
      },
      { symbol: 'NVDA', observationCount: 4, admittedCount: 1, passRateBpsMicros: 2_500_000_000 },
    ],
  })
  expect(iex15).toMatchObject({
    id: 'iex_15bps',
    observationCount: 12,
    admittedCount: 9,
    passRateBpsMicros: 7_500_000_000,
    hhiMicros: 3_580_246_913,
    maxSymbolEntryShareBpsMicros: 4_444_444_444,
  })
  expect(sip5).toMatchObject({
    id: 'sip_5bps',
    marketProfileHash: sipEquityMarketProfile.profileHash,
    observationCount: 12,
    admittedCount: 12,
    passRateBpsMicros: 10_000_000_000,
    exclusionCounts: { SPREAD_EXCEEDS_CAP: 0, FEED_MISMATCH: 0 },
    hhiMicros: 3_333_333_333,
    maxSymbolEntryShareBpsMicros: 3_333_333_333,
    symbolEntryShareCapExceeded: false,
    symbols: ['AMZN', 'INTC', 'NVDA'].map((symbol) => ({
      symbol,
      observationCount: 4,
      admittedCount: 4,
      symbolEntryShareCapExceeded: false,
    })),
  })
  const { reportHash, ...material } = report
  expect(reportHash).toMatch(/^[a-f0-9]{64}$/)
  expect(reportHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  expect(summarizeSpreadStarvation(observations.toReversed(), policies.toReversed())).toEqual(report)
  expect(summarizeSpreadStarvation(observations.slice(1), policies).reportHash).not.toBe(reportHash)
})

test('concentration is telemetry only, and equality at the cap does not flag a symbol', () => {
  const rows = [sip, observation(EquityCutFeed.Sip, 'INTC', 1)]
  const summarize = (maximumSymbolEntryShareBps: number) =>
    summarizeSpreadStarvation(rows, [{ id: 'sip', policy: { ...sipPolicy, maximumSymbolEntryShareBps } }]).policies[0]
  expect(summarize(5_000)).toMatchObject({ admittedCount: 2, symbolEntryShareCapExceeded: false })
  expect(summarize(4_999)).toMatchObject({ admittedCount: 2, symbolEntryShareCapExceeded: true })
})

test('missing feed coverage is distinct from zero admissions; invalid prices never enter percentiles', () => {
  const invalid = { ...sip, quote: { ...sip.quote, ask_price: 0 } }
  const report = summarizeSpreadStarvation([invalid], policies)
  expect(report.policies[0]).toMatchObject({
    observationCount: 0,
    passRateBpsMicros: null,
    hhiMicros: null,
    maxSymbolEntryShareBpsMicros: null,
    symbols: [{ symbol: 'NVDA', observationCount: 0, passRateBpsMicros: null }],
  })
  expect(report.policies[2]).toMatchObject({
    observationCount: 1,
    admittedCount: 0,
    passRateBpsMicros: 0,
    hhiMicros: null,
    spreadSampleCount: 0,
    spreadPercentilesBpsMicros: { p25: null, p50: null, p75: null, p90: null },
    exclusionCounts: { CROSSED_OR_INVALID_QUOTE: 1 },
  })
  expect(() => summarizeSpreadStarvation([{ ...sip, quote: { ...sip.quote, feed: 'delayed_sip' } }], policies)).toThrow(
    'unsupported quote feed at row 1',
  )
  expect(() => summarizeSpreadStarvation([sip], [...policies, ...policies])).toThrow('policy ids must be unique')
})

test('CLI reads external JSONL, emits a reproducible receipt, and fails on a malformed line', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-spread-starvation-'))
  const input = join(directory, 'observations.jsonl')
  const policyFile = join(directory, 'policies.json')
  const cli = join(import.meta.dir, '../../tools/bayn-spread-starvation-report.ts')
  const rows = [sip, ...distorted]
  const jsonl = rows.map((row) => JSON.stringify(row)).join('\n')
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, input, ...args])
  try {
    writeFileSync(policyFile, JSON.stringify(policies))
    writeFileSync(input, `${jsonl}\n`)
    const first = run(policyFile)
    const second = run(policyFile)
    expect(first.exitCode, first.stderr.toString()).toBe(0)
    expect(second.exitCode, second.stderr.toString()).toBe(0)
    expect(first.stdout.toString()).toBe(second.stdout.toString())
    expect(JSON.parse(first.stdout.toString())).toEqual(summarizeSpreadStarvation(rows, policies))
    const defaults = run()
    expect(defaults.exitCode, defaults.stderr.toString()).toBe(0)
    expect(JSON.parse(defaults.stdout.toString())).toMatchObject({
      policies: ['iex_15bps', 'iex_5bps', 'sip_5bps'].map((id) => ({ id })),
    })
    writeFileSync(input, `${jsonl}\n{broken-json}\n`)
    const invalid = run(policyFile)
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stdout.toString()).toBe('')
    expect(invalid.stderr.toString()).toContain(`invalid JSON at observation line ${rows.length + 1}`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
