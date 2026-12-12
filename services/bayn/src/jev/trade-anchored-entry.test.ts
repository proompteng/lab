import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { alpacaLimitPriceIncrementMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { EquityCutFeed } from '../market-data/sip/provenance'
import { strictParseOptions } from '../schemas'
import { BPS } from '../strategy/execution-model/model'
import {
  DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS,
  IexSpreadRecoveryReportSchema,
  TradeAnchoredEntryDecisionSchema,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  decodeTradeAnchoredEntryObservation,
  decodeTradeAnchoredEntryPolicy,
  defaultTradeAnchoredEntryPolicy,
  defaultTradeAnchoredEntryPolicyHash,
  evaluateTradeAnchoredEntryPrice,
  summarizeIexSpreadRecovery,
  tradeAnchoredEntryPolicyHash,
  type TradeAnchoredEntryObservation,
  type TradeAnchoredEntryPolicy,
} from './trade-anchored-entry'

const OBSERVED_AT = '2026-12-11T15:29:00.000000000Z'
const QUOTE_EVENT_AT = '2026-12-11T15:28:59.500000000Z'
const QUOTE_INGESTED_AT = '2026-12-11T15:28:59.505000000Z'
const TRADE_EVENT_AT = '2026-12-11T15:28:59.750000000Z'
const TRADE_INGESTED_AT = '2026-12-11T15:28:59.755000000Z'

const decodeDecision = Schema.decodeUnknownSync(TradeAnchoredEntryDecisionSchema, strictParseOptions)
const decodeReport = Schema.decodeUnknownSync(IexSpreadRecoveryReportSchema, strictParseOptions)

const makeNvdaWideLongObservation = (
  overrides: Partial<TradeAnchoredEntryObservation> = {},
): TradeAnchoredEntryObservation => ({
  symbol: 'NVDA',
  side: TradeAnchoredEntrySide.Long,
  feed: EquityCutFeed.Iex,
  observedAt: OBSERVED_AT,
  quote: {
    // 32.43 bps IEX spread around $185.00 midpoint (blocked by flat 5 bps cap, safely under 50 bps ceiling).
    bidPriceMicros: '184700000',
    askPriceMicros: '185300000',
    eventAt: QUOTE_EVENT_AT,
    ingestedAt: QUOTE_INGESTED_AT,
  },
  freshTrade: {
    // Executed trade at $185.02 agrees with completed 1m close ($185.00) within 1.08 bps.
    priceMicros: '185020000',
    eventAt: TRADE_EVENT_AT,
    ingestedAt: TRADE_INGESTED_AT,
  },
  completedBarClosePriceMicros: '185000000',
  stopPriceMicros: '184400000',
  takeProfitPriceMicros: '185600000',
  ...overrides,
})

const makeNvdaWideShortObservation = (
  overrides: Partial<TradeAnchoredEntryObservation> = {},
): TradeAnchoredEntryObservation => ({
  ...makeNvdaWideLongObservation(),
  side: TradeAnchoredEntrySide.Short,
  stopPriceMicros: '185600000',
  takeProfitPriceMicros: '184400000',
  ...overrides,
})

describe('trade-anchored entry pricing & IEX spread-recovery engine', () => {
  it('validates the default policy and binds a deterministic canonical SHA-256 hash', () => {
    const decoded = Result.getOrThrow(decodeTradeAnchoredEntryPolicy(defaultTradeAnchoredEntryPolicy))
    expect(decoded).toEqual(defaultTradeAnchoredEntryPolicy)
    expect(decoded.feed).toBe(EquityCutFeed.Iex)
    expect(DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS).toBe(5)
    expect(defaultTradeAnchoredEntryPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(Result.getOrThrow(tradeAnchoredEntryPolicyHash(decoded))).toBe(defaultTradeAnchoredEntryPolicyHash)
  })

  it('rejects malformed policies and observation envelopes before admission', () => {
    const invalidPolicies = [
      { ...defaultTradeAnchoredEntryPolicy, schemaVersion: 'bayn.jev-trade-anchored-entry-policy.v2' },
      { ...defaultTradeAnchoredEntryPolicy, feed: 'sip' },
      { ...defaultTradeAnchoredEntryPolicy, maximumDisplayedIexSpreadBps: 0 },
      { ...defaultTradeAnchoredEntryPolicy, maximumDisplayedIexSpreadBps: 20_001 },
      { ...defaultTradeAnchoredEntryPolicy, maximumTradeToBarCloseDriftBps: -1 },
      { ...defaultTradeAnchoredEntryPolicy, maximumTradeToBarCloseDriftBps: 10.5 },
      { ...defaultTradeAnchoredEntryPolicy, maximumEntryLimitOffsetBps: 10_000 },
      { ...defaultTradeAnchoredEntryPolicy, minimumEffectiveStopDistanceBps: 0 },
      { ...defaultTradeAnchoredEntryPolicy, maximumQuoteAgeMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...defaultTradeAnchoredEntryPolicy, maximumTradeAgeMs: 0 },
      {
        ...defaultTradeAnchoredEntryPolicy,
        maximumDisplayedIexSpreadBps: 20,
        baselineFlatSpreadCapBps: 21,
      },
      { ...defaultTradeAnchoredEntryPolicy, unexpectedField: true },
    ]
    const obs = makeNvdaWideLongObservation()
    for (const badPolicy of invalidPolicies) {
      expect(Result.isFailure(decodeTradeAnchoredEntryPolicy(badPolicy))).toBe(true)
      expect(() => evaluateTradeAnchoredEntryPrice({ observation: obs, policy: badPolicy })).toThrow()
    }

    const invalidObservations = [
      { ...obs, symbol: 'nvda' },
      { ...obs, symbol: 'BTC/USD' },
      { ...obs, observedAt: '2026-12-11 15:29:00Z' },
      { ...obs, completedBarClosePriceMicros: '185.00' },
      { ...obs, extraField: 1 },
    ]
    for (const badObservation of invalidObservations) {
      expect(Result.isFailure(decodeTradeAnchoredEntryObservation(badObservation))).toBe(true)
      expect(() => evaluateTradeAnchoredEntryPrice({ observation: badObservation })).toThrow()
    }
  })

  it('recovers wide-IEX NVDA LONG entries by anchoring to fresh trade + offset without paying artificial ask', () => {
    const decision = evaluateTradeAnchoredEntryPrice({ observation: makeNvdaWideLongObservation() })
    expect(decodeDecision(decision)).toEqual(decision)
    expect(decision).toMatchObject({
      schemaVersion: 'bayn.jev-trade-anchored-entry-decision.v1',
      policyHash: defaultTradeAnchoredEntryPolicyHash,
      symbol: 'NVDA',
      side: TradeAnchoredEntrySide.Long,
      admitted: true,
      rejectionReason: null,
      anchorPriceMicros: '185020000',
      // 185.02 * 1.0005 = 185.112510 -> quantized UP to $185.12 (well below $185.30 artificial IEX ask).
      entryLimitPriceMicros: '185120000',
      // Worst-case stop proximity is at anchor ($185.02 -> $184.40): 620_000 * 10_000 * 1_000_000 / 185_020_000.
      effectiveStopDistanceBpsMicros: '33509890',
      // 2 * 600_000 * 10_000 * 1_000_000 / 370_000_000 = 32_432_432.
      displayedIexSpreadBpsMicros: '32432432',
      // 20_000 * 10_000 * 1_000_000 / 185_000_000 = 1_081_081.
      tradeToCloseDriftBpsMicros: '1081081',
      recoveredFromWideIexSpread: true,
      clampedToDisplayedQuote: false,
    })
    const { receiptHash, ...material } = decision
    expect(receiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  })

  it('recovers wide-IEX NVDA SHORT (RESISTANCE_REJECTION) entries without dumping to artificial IEX bid', () => {
    const decision = evaluateTradeAnchoredEntryPrice({ observation: makeNvdaWideShortObservation() })
    expect(decodeDecision(decision)).toEqual(decision)
    expect(decision).toMatchObject({
      symbol: 'NVDA',
      side: TradeAnchoredEntrySide.Short,
      admitted: true,
      rejectionReason: null,
      anchorPriceMicros: '185020000',
      // 185.02 * 0.9995 = 184.927490 -> quantized DOWN to $184.92 (well above $184.70 artificial IEX bid).
      entryLimitPriceMicros: '184920000',
      // Worst-case stop proximity is at anchor ($185.60 - $185.02 = $0.58): 580_000 * 1e10 / 185_020_000.
      effectiveStopDistanceBpsMicros: '31347962',
      displayedIexSpreadBpsMicros: '32432432',
      tradeToCloseDriftBpsMicros: '1081081',
      recoveredFromWideIexSpread: true,
      clampedToDisplayedQuote: false,
    })
  })

  it('clamps LONG limits to displayed ask and SHORT limits to displayed bid inside tight spreads', () => {
    const tightLong = makeNvdaWideLongObservation({
      quote: {
        bidPriceMicros: '185000000',
        askPriceMicros: '185020000',
        eventAt: QUOTE_EVENT_AT,
        ingestedAt: QUOTE_INGESTED_AT,
      },
      freshTrade: {
        priceMicros: '185010000',
        eventAt: TRADE_EVENT_AT,
        ingestedAt: TRADE_INGESTED_AT,
      },
    })
    const longDecision = evaluateTradeAnchoredEntryPrice({ observation: tightLong })
    expect(longDecision).toMatchObject({
      admitted: true,
      anchorPriceMicros: '185010000',
      entryLimitPriceMicros: '185020000',
      recoveredFromWideIexSpread: false,
      clampedToDisplayedQuote: true,
    })

    const tightShort = makeNvdaWideShortObservation({
      quote: {
        bidPriceMicros: '185000000',
        askPriceMicros: '185020000',
        eventAt: QUOTE_EVENT_AT,
        ingestedAt: QUOTE_INGESTED_AT,
      },
      freshTrade: {
        priceMicros: '185010000',
        eventAt: TRADE_EVENT_AT,
        ingestedAt: TRADE_INGESTED_AT,
      },
    })
    const shortDecision = evaluateTradeAnchoredEntryPrice({ observation: tightShort })
    expect(shortDecision).toMatchObject({
      admitted: true,
      anchorPriceMicros: '185010000',
      entryLimitPriceMicros: '185000000',
      recoveredFromWideIexSpread: false,
      clampedToDisplayedQuote: true,
    })
  })

  it('rejects the 2026-12-11 10:29 INTC drift-collapsed 7.4 bp hair-trigger stop via both drift and stop-floor guards', () => {
    // 1. Live incident with stale bar close ($54.35 -> $54.46, +20.24 bps drift): blocked by trade-to-close drift guard.
    const intcDriftedBar: TradeAnchoredEntryObservation = {
      symbol: 'INTC',
      side: TradeAnchoredEntrySide.Short,
      feed: EquityCutFeed.Iex,
      observedAt: OBSERVED_AT,
      quote: {
        bidPriceMicros: '54350000',
        askPriceMicros: '54480000',
        eventAt: QUOTE_EVENT_AT,
        ingestedAt: QUOTE_INGESTED_AT,
      },
      freshTrade: {
        priceMicros: '54460000',
        eventAt: TRADE_EVENT_AT,
        ingestedAt: TRADE_INGESTED_AT,
      },
      completedBarClosePriceMicros: '54350000',
      // Originally 27.60 bps above $54.35 observation bid.
      stopPriceMicros: '54500000',
      takeProfitPriceMicros: '54150000',
    }
    const driftRejected = evaluateTradeAnchoredEntryPrice({ observation: intcDriftedBar })
    expect(decodeDecision(driftRejected)).toEqual(driftRejected)
    expect(driftRejected).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap,
      tradeToCloseDriftBpsMicros: '20239190',
      recoveredFromWideIexSpread: false,
    })

    // 2. Even if completed 1m close caught up ($54.45 -> $54.46, 1.84 bps drift), the collapsed 7.34 bps stop fails closed.
    const intcHairTriggerStop: TradeAnchoredEntryObservation = {
      ...intcDriftedBar,
      completedBarClosePriceMicros: '54450000',
    }
    const stopFloorRejected = evaluateTradeAnchoredEntryPrice({ observation: intcHairTriggerStop })
    expect(decodeDecision(stopFloorRejected)).toEqual(stopFloorRejected)
    expect(stopFloorRejected).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum,
      anchorPriceMicros: '54460000',
      entryLimitPriceMicros: '54430000',
      // (54.50 - 54.46) / 54.46 = 7.344840 bps < 15 bps minimum effective stop distance!
      effectiveStopDistanceBpsMicros: '7344840',
      recoveredFromWideIexSpread: false,
    })

    // 3. Symmetric LONG hair-trigger stop collapse ($54.24 anchor vs $54.20 stop = 7.37 bps < 15 bps).
    const longHairTriggerStop: TradeAnchoredEntryObservation = {
      symbol: 'INTC',
      side: TradeAnchoredEntrySide.Long,
      feed: EquityCutFeed.Iex,
      observedAt: OBSERVED_AT,
      quote: {
        bidPriceMicros: '54200000',
        askPriceMicros: '54350000',
        eventAt: QUOTE_EVENT_AT,
        ingestedAt: QUOTE_INGESTED_AT,
      },
      freshTrade: {
        priceMicros: '54240000',
        eventAt: TRADE_EVENT_AT,
        ingestedAt: TRADE_INGESTED_AT,
      },
      completedBarClosePriceMicros: '54250000',
      stopPriceMicros: '54200000',
      takeProfitPriceMicros: '54600000',
    }
    const longStopRejected = evaluateTradeAnchoredEntryPrice({ observation: longHairTriggerStop })
    expect(longStopRejected).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum,
      effectiveStopDistanceBpsMicros: '7374631',
    })
  })

  it('enforces exact BigInt boundaries without float drift on spread ceiling, drift cap, and stop floor', () => {
    const base = makeNvdaWideLongObservation({
      quote: {
        bidPriceMicros: '99750000',
        askPriceMicros: '100250000',
        eventAt: QUOTE_EVENT_AT,
      },
      freshTrade: {
        priceMicros: '100000000',
        eventAt: TRADE_EVENT_AT,
      },
      completedBarClosePriceMicros: '100000000',
      stopPriceMicros: '99850000',
      takeProfitPriceMicros: '100500000',
    })

    // Exact 50.000000 bps spread ceiling and exact 15.000000 bps stop distance admit cleanly.
    const exactPass = evaluateTradeAnchoredEntryPrice({ observation: base })
    expect(exactPass).toMatchObject({
      admitted: true,
      displayedIexSpreadBpsMicros: '50000000',
      effectiveStopDistanceBpsMicros: '15000000',
      tradeToCloseDriftBpsMicros: '0',
      recoveredFromWideIexSpread: true,
    })

    // One price micro wider than 50 bps ceiling rejects.
    const oneMicroWiderSpread = evaluateTradeAnchoredEntryPrice({
      observation: { ...base, quote: { ...base.quote, askPriceMicros: '100250001' } },
    })
    expect(oneMicroWiderSpread).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling,
    })

    // Huge BigInt price where Float64 loses the 1-micro increment still rejects accurately.
    const hugeSpreadPolicy: TradeAnchoredEntryPolicy = {
      ...defaultTradeAnchoredEntryPolicy,
      maximumDisplayedIexSpreadBps: 5,
    }
    const hugeExact = evaluateTradeAnchoredEntryPrice({
      observation: {
        ...base,
        quote: { ...base.quote, bidPriceMicros: '19995000000000000', askPriceMicros: '20005000000000000' },
        freshTrade: { ...base.freshTrade, priceMicros: '20000000000000000' },
        completedBarClosePriceMicros: '20000000000000000',
        stopPriceMicros: '19900000000000000',
        takeProfitPriceMicros: '20100000000000000',
      },
      policy: hugeSpreadPolicy,
    })
    const hugeOneMicroOver = evaluateTradeAnchoredEntryPrice({
      observation: {
        ...base,
        quote: { ...base.quote, bidPriceMicros: '19995000000000000', askPriceMicros: '20005000000000001' },
        freshTrade: { ...base.freshTrade, priceMicros: '20000000000000000' },
        completedBarClosePriceMicros: '20000000000000000',
        stopPriceMicros: '19900000000000000',
        takeProfitPriceMicros: '20100000000000000',
      },
      policy: hugeSpreadPolicy,
    })
    expect(Number('20005000000000000')).toBe(Number('20005000000000001'))
    expect(hugeExact.admitted).toBe(true)
    expect(hugeOneMicroOver).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling,
      displayedIexSpreadBpsMicros: '5000000',
    })

    // Exact 10 bps drift admits; 1 micro more rejects.
    const exactDrift = evaluateTradeAnchoredEntryPrice({
      observation: { ...base, freshTrade: { ...base.freshTrade, priceMicros: '100100000' } },
    })
    const overDrift = evaluateTradeAnchoredEntryPrice({
      observation: { ...base, freshTrade: { ...base.freshTrade, priceMicros: '100100001' } },
    })
    expect(exactDrift.admitted).toBe(true)
    expect(exactDrift.tradeToCloseDriftBpsMicros).toBe('10000000')
    expect(overDrift).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap,
    })

    // One micro tighter than 15 bps stop floor rejects.
    const underStopFloor = evaluateTradeAnchoredEntryPrice({
      observation: { ...base, stopPriceMicros: '99850001' },
    })
    expect(underStopFloor).toMatchObject({
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum,
      effectiveStopDistanceBpsMicros: '14999900',
    })
  })

  it('fails closed on every wrong-feed, crossed/stale/future, envelope, bracket, and target/stop-crossing guard', () => {
    const base = makeNvdaWideLongObservation()
    const cases: readonly [string, TradeAnchoredEntryObservation, TradeAnchoredEntryRejectionReason][] = [
      ['SIP feed mismatch', { ...base, feed: EquityCutFeed.Sip }, TradeAnchoredEntryRejectionReason.FeedMismatch],
      ['delayed_sip feed mismatch', { ...base, feed: 'delayed_sip' }, TradeAnchoredEntryRejectionReason.FeedMismatch],
      [
        'crossed quote (bid > ask)',
        { ...base, quote: { ...base.quote, bidPriceMicros: '185310000' } },
        TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote,
      ],
      [
        'zero bid quote',
        { ...base, quote: { ...base.quote, bidPriceMicros: '0' } },
        TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote,
      ],
      [
        'negative ask quote',
        { ...base, quote: { ...base.quote, askPriceMicros: '-1' } },
        TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote,
      ],
      [
        'quote ingested before event',
        { ...base, quote: { ...base.quote, ingestedAt: '2026-12-11T15:28:59.499999999Z' } },
        TradeAnchoredEntryRejectionReason.InvalidQuoteProvenance,
      ],
      [
        'future quote event',
        { ...base, quote: { ...base.quote, eventAt: '2026-12-11T15:29:00.000000001Z', ingestedAt: OBSERVED_AT } },
        TradeAnchoredEntryRejectionReason.FutureQuote,
      ],
      [
        'future quote ingestion',
        { ...base, quote: { ...base.quote, ingestedAt: '2026-12-11T15:29:00.000000001Z' } },
        TradeAnchoredEntryRejectionReason.FutureQuote,
      ],
      [
        'stale quote by 1ns',
        { ...base, quote: { ...base.quote, eventAt: '2026-12-11T15:28:49.999999999Z' } },
        TradeAnchoredEntryRejectionReason.StaleQuote,
      ],
      [
        'halted/broken book over 50 bps ceiling',
        { ...base, quote: { ...base.quote, bidPriceMicros: '184000000', askPriceMicros: '186000000' } },
        TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling,
      ],
      [
        'non-positive trade price',
        { ...base, freshTrade: { ...base.freshTrade, priceMicros: '0' } },
        TradeAnchoredEntryRejectionReason.InvalidTradePrice,
      ],
      [
        'trade ingested before event',
        { ...base, freshTrade: { ...base.freshTrade, ingestedAt: '2026-12-11T15:28:59.749999999Z' } },
        TradeAnchoredEntryRejectionReason.InvalidTradeProvenance,
      ],
      [
        'future trade event',
        {
          ...base,
          freshTrade: { ...base.freshTrade, eventAt: '2026-12-11T15:29:00.000000001Z', ingestedAt: OBSERVED_AT },
        },
        TradeAnchoredEntryRejectionReason.FutureTrade,
      ],
      [
        'stale trade by 1ns',
        { ...base, freshTrade: { ...base.freshTrade, eventAt: '2026-12-11T15:28:49.999999999Z' } },
        TradeAnchoredEntryRejectionReason.StaleTrade,
      ],
      [
        'fresh trade below displayed bid',
        { ...base, freshTrade: { ...base.freshTrade, priceMicros: '184699999' } },
        TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope,
      ],
      [
        'fresh trade above displayed ask',
        { ...base, freshTrade: { ...base.freshTrade, priceMicros: '185300001' } },
        TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope,
      ],
      [
        'non-positive completed bar close',
        { ...base, completedBarClosePriceMicros: '0' },
        TradeAnchoredEntryRejectionReason.InvalidBarClosePrice,
      ],
      [
        'inverted LONG bracket (stop >= takeProfit)',
        { ...base, stopPriceMicros: '185600000', takeProfitPriceMicros: '184400000' },
        TradeAnchoredEntryRejectionReason.InvalidBracketPrices,
      ],
      [
        'inverted SHORT bracket (stop <= takeProfit)',
        makeNvdaWideShortObservation({ stopPriceMicros: '184400000', takeProfitPriceMicros: '185600000' }),
        TradeAnchoredEntryRejectionReason.InvalidBracketPrices,
      ],
      [
        'LONG entry limit crosses sealed take-profit',
        { ...base, takeProfitPriceMicros: '185120000' },
        TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit,
      ],
      [
        'SHORT entry limit crosses sealed take-profit',
        makeNvdaWideShortObservation({ takeProfitPriceMicros: '184920000' }),
        TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit,
      ],
      [
        'LONG anchor crosses sealed stop',
        { ...base, stopPriceMicros: '185020000' },
        TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop,
      ],
      [
        'SHORT anchor crosses sealed stop',
        makeNvdaWideShortObservation({ stopPriceMicros: '185020000' }),
        TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop,
      ],
      [
        'sub-tick LONG ask clamps down to zero',
        {
          ...base,
          quote: { ...base.quote, bidPriceMicros: '50', askPriceMicros: '50' },
          freshTrade: { ...base.freshTrade, priceMicros: '50' },
          completedBarClosePriceMicros: '50',
          stopPriceMicros: '10',
          takeProfitPriceMicros: '200',
        },
        TradeAnchoredEntryRejectionReason.EntryLimitNonPositive,
      ],
    ]

    for (const [label, observation, expectedReason] of cases) {
      const decision = evaluateTradeAnchoredEntryPrice({ observation })
      expect(decodeDecision(decision), label).toEqual(decision)
      expect(decision.admitted, label).toBe(false)
      expect(decision.rejectionReason, label).toBe(expectedReason)
      expect(decision.recoveredFromWideIexSpread, label).toBe(false)
    }

    // Locked quote (bid === ask) and exact max-age timestamps admit cleanly.
    const lockedExactAge = evaluateTradeAnchoredEntryPrice({
      observation: {
        ...base,
        quote: {
          bidPriceMicros: '185000000',
          askPriceMicros: '185000000',
          eventAt: '2026-12-11T15:28:50.000000000Z',
          ingestedAt: OBSERVED_AT,
        },
        freshTrade: {
          priceMicros: '185000000',
          eventAt: '2026-12-11T15:28:50.000000000Z',
          ingestedAt: OBSERVED_AT,
        },
      },
    })
    expect(lockedExactAge).toMatchObject({
      admitted: true,
      displayedIexSpreadBpsMicros: '0',
      entryLimitPriceMicros: '185000000',
      recoveredFromWideIexSpread: false,
      clampedToDisplayedQuote: true,
    })
  })

  it('quantizes sub-$1 equities to $0.0001 (100 micros) and >= $1 equities to $0.01 (10_000 micros)', () => {
    const subDollarLong = evaluateTradeAnchoredEntryPrice({
      observation: {
        symbol: 'SUBD',
        side: TradeAnchoredEntrySide.Long,
        feed: EquityCutFeed.Iex,
        observedAt: OBSERVED_AT,
        quote: { bidPriceMicros: '500000', askPriceMicros: '501500', eventAt: QUOTE_EVENT_AT },
        freshTrade: { priceMicros: '500500', eventAt: TRADE_EVENT_AT },
        completedBarClosePriceMicros: '500500',
        stopPriceMicros: '490000',
        takeProfitPriceMicros: '520000',
      },
    })
    // 500_500 * 1.0005 = 500_750.25 -> floor 500_750 -> quantize UP at 100 micros -> 500_800 ($0.5008).
    expect(subDollarLong).toMatchObject({
      admitted: true,
      entryLimitPriceMicros: '500800',
      recoveredFromWideIexSpread: true,
    })

    const subDollarShort = evaluateTradeAnchoredEntryPrice({
      observation: {
        symbol: 'SUBD',
        side: TradeAnchoredEntrySide.Short,
        feed: EquityCutFeed.Iex,
        observedAt: OBSERVED_AT,
        quote: { bidPriceMicros: '500000', askPriceMicros: '501500', eventAt: QUOTE_EVENT_AT },
        freshTrade: { priceMicros: '500500', eventAt: TRADE_EVENT_AT },
        completedBarClosePriceMicros: '500500',
        stopPriceMicros: '520000',
        takeProfitPriceMicros: '490000',
      },
    })
    // 500_500 * 0.9995 = 500_249.75 -> floor 500_249 -> quantize DOWN at 100 micros -> 500_200 ($0.5002).
    expect(subDollarShort).toMatchObject({
      admitted: true,
      entryLimitPriceMicros: '500200',
      recoveredFromWideIexSpread: true,
    })
  })

  it('summarizes IEX spread recovery per symbol with exact conservation and permutation-invariant SHA-256 receipt', () => {
    const observations: TradeAnchoredEntryObservation[] = [
      // NVDA: 2 wide-IEX recovered (LONG & SHORT) + 1 halted >50 bps book rejected by sanity ceiling.
      makeNvdaWideLongObservation(),
      makeNvdaWideShortObservation(),
      makeNvdaWideLongObservation({
        quote: { bidPriceMicros: '183500000', askPriceMicros: '186500000', eventAt: QUOTE_EVENT_AT },
      }),
      // AMZN: 1 wide-IEX recovered + 1 wide-IEX rejected by trade-to-bar-close drift.
      makeNvdaWideLongObservation({ symbol: 'AMZN' }),
      makeNvdaWideLongObservation({ symbol: 'AMZN', completedBarClosePriceMicros: '184500000' }),
      // INTC: 1 tight-spread admitted + 1 wide-IEX rejected by collapsed hair-trigger stop floor.
      {
        symbol: 'INTC',
        side: TradeAnchoredEntrySide.Long,
        feed: EquityCutFeed.Iex,
        observedAt: OBSERVED_AT,
        quote: { bidPriceMicros: '54340000', askPriceMicros: '54360000', eventAt: QUOTE_EVENT_AT },
        freshTrade: { priceMicros: '54350000', eventAt: TRADE_EVENT_AT },
        completedBarClosePriceMicros: '54350000',
        stopPriceMicros: '54150000',
        takeProfitPriceMicros: '54650000',
      },
      {
        symbol: 'INTC',
        side: TradeAnchoredEntrySide.Short,
        feed: EquityCutFeed.Iex,
        observedAt: OBSERVED_AT,
        quote: { bidPriceMicros: '54350000', askPriceMicros: '54480000', eventAt: QUOTE_EVENT_AT },
        freshTrade: { priceMicros: '54460000', eventAt: TRADE_EVENT_AT },
        completedBarClosePriceMicros: '54450000',
        stopPriceMicros: '54500000',
        takeProfitPriceMicros: '54150000',
      },
    ]

    const report = summarizeIexSpreadRecovery(observations, defaultTradeAnchoredEntryPolicy)
    expect(decodeReport(report)).toEqual(report)
    expect(report).toMatchObject({
      schemaVersion: 'bayn.jev-iex-spread-recovery-report.v1',
      policyHash: defaultTradeAnchoredEntryPolicyHash,
      baselineFlatSpreadCapBps: 5,
      observationCount: 7,
      admittedCount: 4,
      admittedTightSpreadCount: 1,
      baselineStarvedCount: 6,
      recoveredFromWideIexSpreadCount: 3,
      starvedBlockedBySanityCeilingCount: 1,
      starvedBlockedByDriftOrTradeGuardCount: 1,
      starvedBlockedByStopOrBracketGuardCount: 1,
      starvedSymbolCount: 3,
      recoveredSymbolCount: 2,
      // 3 / 6 = 50% = 5_000 bps = 5_000_000_000 bps-micros.
      starvedRecoveryRateBpsMicros: '5000000000',
    })

    expect(report.symbols.map((entry) => entry.symbol)).toEqual(['AMZN', 'INTC', 'NVDA'])
    expect(report.symbols[0]).toMatchObject({
      symbol: 'AMZN',
      observationCount: 2,
      baselineStarvedCount: 2,
      recoveredFromWideIexSpreadCount: 1,
      starvedBlockedByDriftOrTradeGuardCount: 1,
      starvedRecoveryRateBpsMicros: '5000000000',
    })
    expect(report.symbols[1]).toMatchObject({
      symbol: 'INTC',
      observationCount: 2,
      admittedTightSpreadCount: 1,
      baselineStarvedCount: 1,
      recoveredFromWideIexSpreadCount: 0,
      starvedBlockedByStopOrBracketGuardCount: 1,
      starvedRecoveryRateBpsMicros: '0',
    })
    expect(report.symbols[2]).toMatchObject({
      symbol: 'NVDA',
      observationCount: 3,
      baselineStarvedCount: 3,
      recoveredFromWideIexSpreadCount: 2,
      starvedBlockedBySanityCeilingCount: 1,
      starvedRecoveryRateBpsMicros: '6666666666',
    })

    // Deterministic permutation invariance & tamper sensitivity.
    const reversed = summarizeIexSpreadRecovery(observations.toReversed(), defaultTradeAnchoredEntryPolicy)
    expect(reversed).toEqual(report)
    const subset = summarizeIexSpreadRecovery(observations.slice(1), defaultTradeAnchoredEntryPolicy)
    expect(subset.receiptHash).not.toBe(report.receiptHash)

    // Empty observations report null rates (distinct from 0).
    const empty = summarizeIexSpreadRecovery([], defaultTradeAnchoredEntryPolicy)
    expect(decodeReport(empty)).toEqual(empty)
    expect(empty).toMatchObject({
      observationCount: 0,
      admittedCount: 0,
      baselineStarvedCount: 0,
      admissionRateBpsMicros: null,
      starvedRecoveryRateBpsMicros: null,
      symbols: [],
    })

    // Malformed row fails with 1-based row number.
    expect(() => summarizeIexSpreadRecovery([observations[0], { bad: true }])).toThrow(
      'invalid trade-anchored entry observation at row 2',
    )
  })

  describe('property-based invariants (fast-check)', () => {
    const tickAlignedEquityObservationArb = fc
      .record({
        symbol: fc.constantFrom('NVDA', 'AMZN', 'MSFT', 'GOOGL', 'META', 'INTC', 'TSLA', 'MU'),
        side: fc.constantFrom(TradeAnchoredEntrySide.Long, TradeAnchoredEntrySide.Short),
        // Integer cents from $10.00 to $1,000.00 (10_000 micros per cent).
        bidCents: fc.integer({ min: 1_000, max: 100_000 }),
        spreadCents: fc.integer({ min: 0, max: 120 }),
        tradeFracBps: fc.integer({ min: 0, max: 10_000 }),
        barCloseDeltaCents: fc.integer({ min: -30, max: 30 }),
        stopDistBps: fc.integer({ min: 1, max: 200 }),
        tpDistBps: fc.integer({ min: 1, max: 200 }),
      })
      .map((spec): TradeAnchoredEntryObservation => {
        const bid = BigInt(spec.bidCents) * 10_000n
        const ask = BigInt(spec.bidCents + spec.spreadCents) * 10_000n
        const trade = bid + ((ask - bid) * BigInt(spec.tradeFracBps)) / BPS
        const rawClose = trade + BigInt(spec.barCloseDeltaCents) * 10_000n
        const close = rawClose > 10_000n ? rawClose : 10_000n
        const stopDelta = (trade * BigInt(spec.stopDistBps)) / BPS + 10_000n
        const tpDelta = (trade * BigInt(spec.tpDistBps)) / BPS + 10_000n
        const stop =
          spec.side === TradeAnchoredEntrySide.Long
            ? trade > stopDelta
              ? trade - stopDelta
              : 10_000n
            : trade + stopDelta
        const takeProfit =
          spec.side === TradeAnchoredEntrySide.Long ? trade + tpDelta : trade > tpDelta ? trade - tpDelta : 10_000n
        return {
          symbol: spec.symbol,
          side: spec.side,
          feed: EquityCutFeed.Iex,
          observedAt: OBSERVED_AT,
          quote: {
            bidPriceMicros: bid.toString(),
            askPriceMicros: ask.toString(),
            eventAt: QUOTE_EVENT_AT,
            ingestedAt: QUOTE_INGESTED_AT,
          },
          freshTrade: {
            priceMicros: trade.toString(),
            eventAt: TRADE_EVENT_AT,
            ingestedAt: TRADE_INGESTED_AT,
          },
          completedBarClosePriceMicros: close.toString(),
          stopPriceMicros: stop.toString(),
          takeProfitPriceMicros: takeProfit.toString(),
        }
      })

    it('property: admitted entries always satisfy exact quantization, envelope clamps, stop floor, bracket order, and hash binding', () => {
      fc.assert(
        fc.property(
          tickAlignedEquityObservationArb,
          fc.integer({ min: 0, max: 30 }),
          fc.integer({ min: 1, max: 60 }),
          (observation, offsetBps, minStopBps) => {
            const policy: TradeAnchoredEntryPolicy = {
              ...defaultTradeAnchoredEntryPolicy,
              maximumEntryLimitOffsetBps: offsetBps,
              minimumEffectiveStopDistanceBps: minStopBps,
            }
            const decision = evaluateTradeAnchoredEntryPrice({ observation, policy })
            expect(decodeDecision(decision)).toEqual(decision)

            if (!decision.admitted) {
              expect(decision.rejectionReason).not.toBeNull()
              expect(decision.recoveredFromWideIexSpread).toBe(false)
              return
            }

            const bid = BigInt(observation.quote.bidPriceMicros)
            const ask = BigInt(observation.quote.askPriceMicros)
            const stop = BigInt(observation.stopPriceMicros)
            const takeProfit = BigInt(observation.takeProfitPriceMicros)
            const anchor = BigInt(decision.anchorPriceMicros ?? '0')
            const limit = BigInt(decision.entryLimitPriceMicros ?? '0')
            const increment = alpacaLimitPriceIncrementMicros(limit)

            expect(limit % increment).toBe(0n)
            if (observation.side === TradeAnchoredEntrySide.Long) {
              expect(limit).toBeLessThanOrEqual(ask)
              expect(limit).toBeGreaterThanOrEqual(anchor)
              expect(stop).toBeLessThan(anchor)
              expect(limit).toBeLessThan(takeProfit)
              expect((anchor - stop) * BPS).toBeGreaterThanOrEqual(BigInt(minStopBps) * anchor)
              expect((limit - stop) * BPS).toBeGreaterThanOrEqual(BigInt(minStopBps) * limit)
            } else {
              expect(limit).toBeGreaterThanOrEqual(bid)
              expect(limit).toBeLessThanOrEqual(anchor)
              expect(stop).toBeGreaterThan(anchor)
              expect(limit).toBeGreaterThan(takeProfit)
              expect((stop - anchor) * BPS).toBeGreaterThanOrEqual(BigInt(minStopBps) * anchor)
              expect((stop - limit) * BPS).toBeGreaterThanOrEqual(BigInt(minStopBps) * limit)
            }
          },
        ),
        { numRuns: 200 },
      )
    })

    it('property: entry limit price is monotonic in maximumEntryLimitOffsetBps and admission is monotonic in policy strictness', () => {
      fc.assert(
        fc.property(
          tickAlignedEquityObservationArb,
          fc.integer({ min: 0, max: 25 }),
          fc.integer({ min: 0, max: 25 }),
          (observation, offsetA, offsetB) => {
            const smallOffset = Math.min(offsetA, offsetB)
            const largeOffset = Math.max(offsetA, offsetB)
            const first = evaluateTradeAnchoredEntryPrice({
              observation,
              policy: { ...defaultTradeAnchoredEntryPolicy, maximumEntryLimitOffsetBps: smallOffset },
            })
            const second = evaluateTradeAnchoredEntryPrice({
              observation,
              policy: { ...defaultTradeAnchoredEntryPolicy, maximumEntryLimitOffsetBps: largeOffset },
            })

            if (first.entryLimitPriceMicros !== null && second.entryLimitPriceMicros !== null) {
              const limitSmall = BigInt(first.entryLimitPriceMicros)
              const limitLarge = BigInt(second.entryLimitPriceMicros)
              if (observation.side === TradeAnchoredEntrySide.Long) {
                expect(limitLarge).toBeGreaterThanOrEqual(limitSmall)
              } else {
                expect(limitLarge).toBeLessThanOrEqual(limitSmall)
              }
            }

            // Tightening spread ceiling, drift cap, and stop floor can never admit a previously rejected observation.
            const loose = evaluateTradeAnchoredEntryPrice({
              observation,
              policy: {
                ...defaultTradeAnchoredEntryPolicy,
                maximumDisplayedIexSpreadBps: 80,
                maximumTradeToBarCloseDriftBps: 30,
                minimumEffectiveStopDistanceBps: 10,
              },
            })
            const strict = evaluateTradeAnchoredEntryPrice({
              observation,
              policy: {
                ...defaultTradeAnchoredEntryPolicy,
                maximumDisplayedIexSpreadBps: 40,
                maximumTradeToBarCloseDriftBps: 10,
                minimumEffectiveStopDistanceBps: 20,
              },
            })
            if (strict.admitted) {
              expect(loose.admitted).toBe(true)
            }
          },
        ),
        { numRuns: 150 },
      )
    })

    it('property: summarizeIexSpreadRecovery preserves exact conservation identities and permutation-invariant receiptHash', () => {
      fc.assert(
        fc.property(fc.array(tickAlignedEquityObservationArb, { minLength: 0, maxLength: 16 }), (batch) => {
          const report = summarizeIexSpreadRecovery(batch, defaultTradeAnchoredEntryPolicy)
          expect(decodeReport(report)).toEqual(report)
          expect(report.observationCount).toBe(batch.length)
          expect(report.admittedCount).toBe(report.admittedTightSpreadCount + report.recoveredFromWideIexSpreadCount)
          expect(report.baselineStarvedCount).toBe(
            report.recoveredFromWideIexSpreadCount +
              report.starvedBlockedBySanityCeilingCount +
              report.starvedBlockedByDriftOrTradeGuardCount +
              report.starvedBlockedByStopOrBracketGuardCount,
          )
          for (const sym of report.symbols) {
            expect(sym.admittedCount).toBe(sym.admittedTightSpreadCount + sym.recoveredFromWideIexSpreadCount)
            expect(sym.baselineStarvedCount).toBe(
              sym.recoveredFromWideIexSpreadCount +
                sym.starvedBlockedBySanityCeilingCount +
                sym.starvedBlockedByDriftOrTradeGuardCount +
                sym.starvedBlockedByStopOrBracketGuardCount,
            )
          }

          const reversed = summarizeIexSpreadRecovery(batch.toReversed(), defaultTradeAnchoredEntryPolicy)
          expect(reversed).toEqual(report)
        }),
        { numRuns: 60 },
      )
    })
  })
})
