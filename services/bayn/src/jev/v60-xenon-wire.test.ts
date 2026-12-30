import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'

import { TechnicalMarketValuesSchema, TechnicalReadiness } from '../market-data/features/technical-contract'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'
import { lintV59XenonJevRequest } from './v59-xenon-jev-questions'
import {
  DEFAULT_ABLATION_TECHNICAL_VALUES,
  DEFAULT_OBSERVED_RET_FOR,
  withObservedWebullBar,
  xenonTestSession,
} from './xenon-observed.test-support'
import { captureObservedWire } from './xenon-wire.test-support'

const partialValues = (status: TechnicalReadiness.Warming | TechnicalReadiness.Gap) => {
  const horizon = status === TechnicalReadiness.Warming ? 'SessionPriceMicros' : '5mPriceMicros'
  const values = Object.entries(DEFAULT_ABLATION_TECHNICAL_VALUES).map(([key, scalar]) => [
    key,
    key.endsWith(horizon) ? scalar : { status, value: null },
  ])
  return Schema.decodeUnknownSync(TechnicalMarketValuesSchema)(Object.fromEntries(values))
}

describe('V60 observation to Jev HTTP bytes', () => {
  test('opening history does not fill today’s warmup or supply a missing technical feature', async () => {
    const sent = await captureObservedWire({
      minute: 1,
      attachTechnicalSymbol: 'AMD',
      technicalValues: partialValues(TechnicalReadiness.Warming),
    })
    expect(sent.get('AMD')!.request.state.candidate).toMatchObject({
      direction: 'LONG',
      observedMarket: {
        minuteBars: 'COMPLETE',
        technicalAvailability: 'PARTIAL_WARMING',
        closeVsFastEma: 'WARMING',
        closeVsFiveMinuteVwap: 'WARMING',
        closeVsSessionVwap: 'FAR_ABOVE',
        recentFiveMinuteReturn: 'WARMING',
        fiveMinuteVsEarlierTodayShareVolume: 'WARMING',
      },
      marketContext: { webullBarDirection: 'UNAVAILABLE', benchmarkRegime: 'UNAVAILABLE' },
      tapeContext: {
        thirtyToFifteenMinutePath: 'UNAVAILABLE',
        fiveToOneMinutePath: 'UNAVAILABLE',
        latestPrintVsQuote: 'INSIDE_SPREAD',
      },
      peerContext: { coverage: 'FULL', marketAlignment: 'ALIGNED', crowdingRisk: 'UNAVAILABLE' },
    })
    expect(sent.get('AAPL')!.request.state.candidate).toMatchObject({
      direction: 'SHORT',
      observedMarket: { technicalAvailability: 'MISSING', closeVsSessionVwap: 'UNAVAILABLE' },
      peerContext: { marketAlignment: 'OPPOSING' },
    })
  })

  test('binds Webull, SPY, the IEX print and book, and peers to one populated candidate', async () => {
    const sent = await captureObservedWire({
      attachTechnicalSymbol: 'AMD',
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100',
        high: '102',
        low: '99',
        close: '101.50',
        volume: '25000',
      }),
      retFor: (symbol) => (symbol === 'SPY' ? 150 : DEFAULT_OBSERVED_RET_FOR(symbol)),
      tradePrice: (symbol, _, close) => (symbol === 'AMD' ? close + 0.02 : close),
    })
    for (const { request } of sent.values()) {
      expect(lintV59XenonJevRequest(request)).toEqual([])
      expect(Buffer.byteLength(JSON.stringify(request.state))).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
    }
    const { candidate } = sent.get('AMD')!.request.state
    expect(candidate.observedMarket).toMatchObject({
      minuteBars: 'COMPLETE',
      technicalAvailability: 'COMPLETE',
      observedSpread: 'TIGHT',
      executionSideDepth: 'DEEP',
      quoteDepthBalance: 'ASK_LEAN',
      quoteVsLastClose: 'AT',
      fiveMinuteVsEarlierTodayShareVolume: 'NORMAL',
    })
    expect(candidate.marketContext).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
    expect(candidate.tapeContext).toEqual({
      thirtyToFifteenMinutePath: 'UP_FOLLOW_THROUGH',
      fiveToOneMinutePath: 'UP_FOLLOW_THROUGH',
      latestOneMinuteMoveVsVolatility: 'OUTSIZED_VS_VOLATILITY',
      recentWindowRangeLocation: 'AT_HIGH',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'ABOVE_ASK',
    })
    expect(candidate.peerContext).toEqual({
      coverage: 'FULL',
      marketAlignment: 'ALIGNED',
      groupLeadership: 'INLINE',
      peerReversal: 'CONFIRMING',
      crowdingRisk: 'PASSENGER',
    })
    expect(sent.get('MSFT')!.request.state.candidate).toMatchObject({
      marketContext: { webullBarDirection: 'UNAVAILABLE' },
      tapeContext: { latestPrintVsQuote: 'INSIDE_SPREAD' },
    })
  })

  test('orients a rolling short against the observed Webull and benchmark moves, not the latest price alone', async () => {
    const sent = await captureObservedWire({
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100',
        high: '100.10',
        low: '98.50',
        close: '98.80',
        volume: '25000',
      }),
      retFor: (symbol) => (symbol === 'SPY' ? -150 : -DEFAULT_OBSERVED_RET_FOR(symbol)),
      tradePrice: (_, __, close) => close - 0.02,
    })
    expect(sent.get('AMD')!.request.state.candidate).toMatchObject({
      direction: 'SHORT',
      marketContext: {
        webullBarDirection: 'FAVORABLE',
        webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
        webullBarAgreement: 'OPPOSES',
        benchmarkRegime: 'STRONG_TAILWIND',
      },
      tapeContext: { latestPrintVsQuote: 'BELOW_BID' },
    })
  })

  test('keeps the valid five-minute tail while withholding facts with missing inputs', async () => {
    const omitted = new Set([165, 166, 175].map((minute) => xenonTestSession.at(minute)))
    const sent = await captureObservedWire({
      filterBars: (bar) => bar.symbol !== 'SPY' && (bar.symbol !== 'AMD' || !omitted.has(bar.eventAt)),
      attachTechnicalSymbol: 'AMD',
      technicalValues: partialValues(TechnicalReadiness.Gap),
    })
    expect(sent.get('AMD')!.request.state.candidate).toMatchObject({
      observedMarket: {
        minuteBars: 'GAPS',
        technicalAvailability: 'PARTIAL_GAPS',
        closeVsFastEma: 'GAP',
        closeVsSessionVwap: 'GAP',
        closeVsFiveMinuteVwap: 'FAR_ABOVE',
        recentFiveMinuteReturn: 'GAP',
        lookbackPathEfficiency: 'GAP',
      },
      marketContext: { benchmarkRegime: 'UNAVAILABLE' },
      tapeContext: {
        thirtyToFifteenMinutePath: 'UNAVAILABLE',
        fiveToOneMinutePath: 'UP_FOLLOW_THROUGH',
        fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
        latestPrintVsQuote: 'INSIDE_SPREAD',
      },
      peerContext: { coverage: 'SPARSE' },
    })
  })
})
