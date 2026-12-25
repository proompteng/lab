import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeNativeChartEvidence } from './chart-evidence'
import { candleProjection } from './chart-projection'
import { buildChartJevRequest, chartAssessmentsFromBoxes } from './chart-questions'
import { candidateJevProtocolV52Document, decodeJevProtocol, defaultJevProtocolDocument } from './protocol'
import { jevModel } from './contract'

const chart = Result.getOrThrow(
  makeNativeChartEvidence({
    symbol: 'AAPL',
    windowEndAt: '2026-11-06T16:00:00.000Z',
    bars: [
      [101, 112, 99, 103],
      [104, 106, 100, 103],
      [102, 104, 100, 103],
      [103, 104, 101, 103],
      [104, 106, 103, 105],
      [106, 108, 104, 106],
    ].map(([open, high, low, close], index) => ({
      minuteBeforeWindowEnd: 6 - index,
      open,
      high,
      low,
      close,
      volume: 1000,
    })),
  }),
)
const source = {
  chart,
  protocol: Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument)),
  funding: { bidMicros: '105000000', askMicros: '105010000', capitalMicros: '5000000000', cryptoFeeTier: null },
}
const prepared = Result.getOrThrow(buildChartJevRequest(source))
const boxFor = (first: number, last = first) => {
  const projection = candleProjection(chart.bars)
  const bars = projection.bars.slice(first, last + 1)
  return {
    top: (Math.min(...bars.map((bar) => bar.high)) - 1) / projection.height,
    bottom: (Math.max(...bars.map((bar) => bar.low)) + 1) / projection.height,
    left: (Math.min(...bars.map((bar) => bar.x)) - 1) / projection.width,
    right: (Math.max(...bars.map((bar) => bar.x)) + 1) / projection.width,
  }
}
const response = () => ({
  model: jevModel,
  answers: {
    support_present: { type: 'noul', noul: 0.9 },
    support_region: { type: 'box', box: boxFor(0), confidence: 0.92 },
    resistance_present: { type: 'noul', noul: 0.9 },
    resistance_region: { type: 'box', box: boxFor(1), confidence: 0.93 },
    base_present: { type: 'noul', noul: 0.9 },
    base_region: { type: 'box', box: boxFor(2, 3), confidence: 0.94 },
  },
  usage: { input_tokens: 2000, output_tokens: 100 },
})

test('one image request localizes all three structures without a base-start choice', () => {
  expect(prepared.request.model).toBe('jev-1.16.0')
  expect(
    Object.values(prepared.request.questions)
      .map((question) => question.type)
      .sort(),
  ).toEqual(['box', 'box', 'box', 'noul', 'noul', 'noul'])
  expect(Object.keys(prepared.request.assets ?? {})).toEqual([`bayn_chart_image_${chart.pngHash}`])
})

test('maps normalized boxes to exact original bar IDs and retains their confidence', () => {
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, response()))
  expect(assessed.support.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[0]?.id, probability: 0.92 })
  expect(assessed.resistance.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[1]?.id, probability: 0.93 })
  expect(assessed.base.first).toEqual({ status: 'ASSESSED', barId: chart.bars[2]?.id, probability: 0.94 })
  expect(assessed.base.last).toEqual({ status: 'ASSESSED', barId: chart.bars[3]?.id, probability: 0.94 })
  expect(assessed.pngHash).toBe(chart.pngHash)
  expect(assessed.barsHash).toBe(chart.barsHash)
})

test.each([0, 0.1, 0.3])('a returned box cannot invent a structure when presence is %s', (probability) => {
  const raw = response()
  raw.answers.support_present.noul = probability
  raw.answers.base_present.noul = probability
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(assessed.support.anchor.status).toBe('NOT_IDENTIFIED')
  expect(assessed.base.first.status).toBe('NOT_IDENTIFIED')
  expect(assessed.resistance.anchor.status).toBe('ASSESSED')
})

test('rejects volume-panel anchors and a base which includes the newest candle', () => {
  const raw = response()
  raw.answers.support_region.box = { top: 0.8, bottom: 0.9, left: 0, right: 1 }
  raw.answers.base_region.box = boxFor(2, 5)
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(assessed.support.anchor.status).toBe('NOT_IDENTIFIED')
  expect(assessed.base.last.status).toBe('NOT_IDENTIFIED')
})

test('rounded zero-area regions remain unavailable even with strong presence and confidence', () => {
  const raw = response()
  raw.answers.support_region.box.bottom = raw.answers.support_region.box.top
  raw.answers.base_region.box.right = raw.answers.base_region.box.left
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(assessed.support.anchor.status).toBe('NOT_IDENTIFIED')
  expect(assessed.base.first.status).toBe('NOT_IDENTIFIED')
  expect(assessed.resistance.anchor.status).toBe('ASSESSED')
})

test('a partial boundary candle cannot extend the fully enclosed consolidation', () => {
  const raw = response()
  raw.answers.base_region.box.left = boxFor(1).left
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(assessed.base.first).toEqual({ status: 'ASSESSED', barId: chart.bars[2]?.id, probability: 0.94 })
  expect(assessed.base.last).toEqual({ status: 'ASSESSED', barId: chart.bars[3]?.id, probability: 0.94 })
})

test('v52 selects the highest resistance high inside a multi-candle resistance box while legacy v50 preserves lowest high', () => {
  const raw = response()
  // Bars 0 (high 112) and 1 (high 106) are both above bid 105 and eligible resistance candidates.
  raw.answers.resistance_region.box = boxFor(0, 1)

  const legacyAssessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(legacyAssessed.resistance.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[1]?.id, probability: 0.93 })

  const v52Source = {
    ...source,
    protocol: Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document)),
  }
  const v52Prepared = Result.getOrThrow(buildChartJevRequest(v52Source))
  const v52Assessed = Result.getOrThrow(chartAssessmentsFromBoxes(v52Source, v52Prepared, raw))
  expect(v52Assessed.resistance.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[0]?.id, probability: 0.93 })
})

test('v52 uses trade-anchored reference for bidGuide/candidates, requires wick-in-box anchors, and clips bars.at(-1) from base boxes', () => {
  const v52Protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
  const projection = candleProjection(chart.bars)

  // 1. Wide stale IEX bid ($101.00) vs fresh trade ($105.00): v52 uses freshTrade for bidGuide & candidate filtering
  const wideBidFunding = {
    ...source.funding,
    bidMicros: '101000000',
    askMicros: '108000000',
    tradeAnchoredContext: {
      feed: 'iex',
      observedAt: '2026-11-06T16:00:02.000Z',
      quote: { bidPriceMicros: '101000000', askPriceMicros: '108000000', eventAt: '2026-11-06T16:00:01.000Z' },
      freshTrade: { priceMicros: '105000000', eventAt: '2026-11-06T16:00:01.000Z' },
    },
  }
  const v52WideSource = { chart, protocol: v52Protocol, funding: wideBidFunding }
  const v52WidePrepared = Result.getOrThrow(buildChartJevRequest(v52WideSource))
  const v52ExpectedPrepared = Result.getOrThrow(
    buildChartJevRequest({ chart, protocol: v52Protocol, funding: source.funding }),
  )
  expect(v52WidePrepared.request.state).toEqual(v52ExpectedPrepared.request.state)

  // 2. Wick-in-box anchor check: box tightly around bar 1's high (106) excludes tall bar 0 whose high (112) lies way above the box
  const bar1HighY = projection.bars[1]!.high
  const tightResistanceBox = {
    top: (bar1HighY - 2) / projection.height,
    bottom: (bar1HighY + 12) / projection.height,
    left: (projection.bars[0]!.x - 2) / projection.width,
    right: (projection.bars[1]!.x + 2) / projection.width,
  }
  const rawWick = response()
  rawWick.answers.resistance_region.box = tightResistanceBox
  const assessedWick = Result.getOrThrow(chartAssessmentsFromBoxes(v52WideSource, v52WidePrepared, rawWick))
  expect(assessedWick.resistance.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[1]?.id, probability: 0.93 })

  // 3. Base box overlapping bars.at(-1) (index 5) clips index 5 in v52 and recovers the valid base window [2, 3]
  const rawBase = response()
  rawBase.answers.base_region.box = boxFor(2, 5)
  const legacyBase = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, rawBase))
  expect(legacyBase.base.last.status).toBe('NOT_IDENTIFIED')
  const v52Base = Result.getOrThrow(chartAssessmentsFromBoxes(v52WideSource, v52WidePrepared, rawBase))
  expect(v52Base.base.first).toEqual({ status: 'ASSESSED', barId: chart.bars[2]?.id, probability: 0.94 })
  expect(v52Base.base.last).toEqual({ status: 'ASSESSED', barId: chart.bars[3]?.id, probability: 0.94 })
})

test('accepts nullable Box confidence per TypeSafe OpenAPI 3.1 and falls back to presence probability', () => {
  const raw = {
    model: jevModel,
    answers: {
      support_present: { type: 'noul', noul: 0.88 },
      support_region: { type: 'box', box: boxFor(0), confidence: null },
      resistance_present: { type: 'noul', noul: 0.84 },
      resistance_region: { type: 'box', box: boxFor(1), confidence: null },
      base_present: { type: 'noul', noul: 0.81 },
      base_region: { type: 'box', box: boxFor(2, 3), confidence: null },
    },
    usage: { input_tokens: 2000, output_tokens: 100 },
  }
  const assessed = Result.getOrThrow(chartAssessmentsFromBoxes(source, prepared, raw))
  expect(assessed.support.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[0]?.id, probability: 0.88 })
  expect(assessed.resistance.anchor).toEqual({ status: 'ASSESSED', barId: chart.bars[1]?.id, probability: 0.84 })
  expect(assessed.base.first).toEqual({ status: 'ASSESSED', barId: chart.bars[2]?.id, probability: 0.81 })
  expect(assessed.base.last).toEqual({ status: 'ASSESSED', barId: chart.bars[3]?.id, probability: 0.81 })
})

test('buildChartJevRequest memoizes identical frozen requests and rejects stale image bytes on mismatch', () => {
  const first = Result.getOrThrow(buildChartJevRequest(source))
  const second = Result.getOrThrow(buildChartJevRequest(source))
  expect(second).toBe(first)
  expect(second.requestHash).toBe(first.requestHash)
  const alteredImage = { ...source.chart, image: `${source.chart.image}AAAA` }
  const third = Result.getOrThrow(buildChartJevRequest({ ...source, chart: alteredImage }))
  expect(third).not.toBe(first)
  expect(third.requestHash).not.toBe(first.requestHash)
})
