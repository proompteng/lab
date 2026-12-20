import { Result } from 'effect'

import {
  hasEquityShortProtocol,
  hasCompositeEntryProtocol,
  isJevProtocolV52OrNewer,
  usesJev116,
} from './protocol-features'
import { decodeJevResponse, jevModel, retainedJevModelV49, prepareJevRequest } from './contract'
import type { NativeChartEvidence } from './chart-evidence'
import { candleProjection } from './chart-projection'
import type { Anchor, ChartAssessments } from './chart-assessments'
import type { JevProtocolMaterial } from './protocol'
import type { EntryInferenceInput } from './entry-inference-input'
import { makeChartSourceCandidates } from './entry-proposals'
import { entryJudgmentThresholds } from './judgment-policy'

export type ChartDecisionSource = {
  readonly chart: NativeChartEvidence
  readonly protocol: JevProtocolMaterial
  readonly funding: EntryInferenceInput['funding']
}
const definitions = {
  support: {
    presence:
      'Does the chart show a defended support level below source.bidUsd? A defended level has an observable rebound after a test. A low at the end of an ongoing decline is not defended support.',
    region:
      'The complete candlestick or candle group which established the most recently defended support below source.bidUsd in `chart`. Enclose the entire candles, including their bodies, high and low wicks and visible width. Do not box only a horizontal price line.',
  },
  resistance: {
    presence:
      'Does the chart show identifiable overhead resistance above source.bidUsd? Repeated rejection at an observed level is resistance. Do not invent a level above the image.',
    region:
      'The complete candlestick or candle group which established the nearest identifiable overhead resistance above source.bidUsd in `chart`. Enclose the entire candles, including their bodies, high and low wicks and visible width. Do not box only a horizontal price line.',
  },
  base: {
    presence:
      'Does the chart show a completed consolidation before the newest directional move? At least two overlapping completed candles form a bounded range. An uninterrupted directional move is not a consolidation.',
    region:
      'The entire most recent completed consolidation in `chart`, from its first candle through its last candle, including their wicks. Exclude the subsequent directional move. The newest completed candle cannot belong to the consolidation.',
  },
} as const
const instructions =
  'Read the completed one-minute candlesticks in chart. Older bars are on the left. The lower histogram is volume, not price. Locate structures only in the upper price plot. Labels below the plot are minutes before windowEndAt and identify the same source bars. The image and source table represent identical observations. Judge visible structure independently of fees and capital. Do not predict prices or invent a setup.'
export const chartQuestionPolicy = {
  model: retainedJevModelV49,
  transport: 'jev-presence-and-source-bound-box.v1',
  mapping: 'rendered-candle-body-and-wick-overlap.v2',
  coordinateReportingHalfStep: 0.005,
  baseSelection: 'maximal-contiguous-source-window-within-candle-bodies',
  instructions,
  definitions,
  absenceAtMost: entryJudgmentThresholds.negativeAtMost,
}
export const retainedCompositeChartQuestionPolicy = {
  ...chartQuestionPolicy,
  transport: 'jev-image-only-presence-and-source-bound-box.v1',
  instructions:
    'Read completed one-minute candles from left to right. The bid guide names a vertical band in the upper price plot. The lower histogram is volume. Include wicks when boxing a structure.',
  priceBands: ['TOP_EDGE', 'UPPER', 'UPPER_MIDDLE', 'MIDDLE', 'LOWER_MIDDLE', 'LOWER', 'BOTTOM_EDGE'],
  definitions: {
    support: {
      presence: 'Is a defended floor visible below the bid guide?',
      criteria: { true: 'A visible rebound marks support.', false: 'There is no defended floor.' },
      region: 'Box the candle group that most recently defended support below the bid guide.',
    },
    resistance: {
      presence: 'Is a rejection shelf visible above the bid guide?',
      criteria: { true: 'A visible rejection marks resistance.', false: 'There is no rejected ceiling.' },
      region: 'Box the candle group that established the nearest resistance above the bid guide.',
    },
    base: {
      presence: 'Is the latest directional move emerging from a completed consolidation?',
      criteria: { true: 'Overlapping candles form a bounded range.', false: 'The move lacks a distinct base.' },
      region: 'Box the most recent completed consolidation excluding the directional move.',
    },
  },
} as const

export const compositeChartQuestionPolicy = { ...retainedCompositeChartQuestionPolicy, model: jevModel } as const

export const chartPolicyFor = (protocol: Pick<JevProtocolMaterial, 'schemaVersion'>) =>
  usesJev116(protocol)
    ? compositeChartQuestionPolicy
    : hasCompositeEntryProtocol(protocol)
      ? retainedCompositeChartQuestionPolicy
      : chartQuestionPolicy

export const buildChartQuestions = (policy: ReturnType<typeof chartPolicyFor> = chartQuestionPolicy) =>
  Object.fromEntries(
    Object.entries(policy.definitions).flatMap(([name, definition]) => [
      [
        `${name}_present`,
        {
          type: 'noul',
          instructions: definition.presence,
          ...('criteria' in definition ? { criteria: definition.criteria } : {}),
        },
      ],
      [`${name}_region`, { type: 'box', instructions: definition.region }],
    ]),
  )

export const chartImageAsset = (chart: NativeChartEvidence) => {
  const reference = `bayn_chart_image_${chart.pngHash}`
  return {
    reference,
    assets: {
      [reference]: { type: 'image', format: 'png', data_base64: chart.image.slice('data:image/png;base64,'.length) },
    },
  }
}

export const imagePriceGuide = (projection: ReturnType<typeof candleProjection>, priceMicros: string) => {
  const y = projection.priceY(Number(priceMicros) / 1_000_000)
  if (y < projection.plot.top) return 'ABOVE_CHART'
  if (y > projection.plot.bottom) return 'BELOW_CHART'
  const { priceBands } = compositeChartQuestionPolicy
  const { top, bottom } = projection.plot
  return priceBands[Math.floor(((y - top) * priceBands.length) / (bottom - top + 1))]!
}

const chartReferencePriceMicros = (
  protocol: Pick<JevProtocolMaterial, 'schemaVersion'>,
  funding: EntryInferenceInput['funding'],
): string => {
  if (
    isJevProtocolV52OrNewer(protocol) &&
    funding.tradeAnchoredContext !== undefined &&
    /^[1-9][0-9]*$/.test(funding.tradeAnchoredContext.freshTrade.priceMicros)
  ) {
    return funding.tradeAnchoredContext.freshTrade.priceMicros
  }
  return funding.bidMicros
}

export const buildChartJevRequest = ({ chart, protocol, funding }: ChartDecisionSource) => {
  const { reference, assets } = chartImageAsset(chart)
  const policy = chartPolicyFor(protocol)
  if (hasCompositeEntryProtocol(protocol))
    return prepareJevRequest({
      model: protocol.model,
      state: {
        source: { symbol: chart.symbol },
        chart: reference,
        instructions: policy.instructions,
        bidGuide: imagePriceGuide(candleProjection(chart.bars), chartReferencePriceMicros(protocol, funding)),
      },
      assets,
      questions: buildChartQuestions(policy),
    })
  return prepareJevRequest({
    model: protocol.model,
    state: {
      instructions,
      chart: reference,
      source: {
        symbol: chart.symbol,
        windowEndAt: chart.windowEndAt,
        barsHash: chart.barsHash,
        pngHash: chart.pngHash,
        bars: chart.bars,
        bidUsd: Number(BigInt(funding.bidMicros)) / 1_000_000,
      },
    },
    assets,
    questions: buildChartQuestions(),
  })
}

export type PreparedChartRequest = Result.Result.Success<ReturnType<typeof buildChartJevRequest>>

export const chartAssessmentsFromBoxes = (
  source: ChartDecisionSource,
  prepared: PreparedChartRequest,
  input: unknown,
) =>
  Result.gen(function* () {
    const { chart, funding } = source
    const response = yield* decodeJevResponse(prepared.request, input)
    const projection = candleProjection(chart.bars)
    const marginX = chartQuestionPolicy.coordinateReportingHalfStep * projection.width + 1
    const marginY = chartQuestionPolicy.coordinateReportingHalfStep * projection.height + 1
    const candidates = makeChartSourceCandidates({
      chart,
      bidMicros: BigInt(chartReferencePriceMicros(source.protocol, funding)),
      allowShort: hasEquityShortProtocol(source.protocol),
    })
    const absent = { status: 'NOT_IDENTIFIED' as const }
    const presence = (name: string) => {
      const answer = response.answers[`${name}_present`]
      if (answer?.type !== 'noul') throw new Error('Validated chart presence is missing')
      return { status: 'ASSESSED' as const, probability: answer.noul }
    }
    const region = (name: string) => {
      const answer = response.answers[`${name}_region`]
      if (answer?.type !== 'box') throw new Error('Validated chart Box is missing')
      const { box } = answer
      // Rounded thin regions are retained in the receipt but cannot identify a source candle.
      const selected =
        box.left === box.right || box.top === box.bottom
          ? []
          : projection.bars.filter(
              (bar) =>
                bar.x >= box.left * projection.width - marginX && bar.x <= box.right * projection.width + marginX,
            )
      return { answer, selected }
    }
    const isV52 = isJevProtocolV52OrNewer(source.protocol)
    const anchor = (name: 'support' | 'resistance'): typeof Anchor.Type => {
      const evidence = presence(name)
      if (evidence.probability <= entryJudgmentThresholds.negativeAtMost) return absent
      const { answer, selected } = region(name)
      const allowed = name === 'support' ? candidates.supportBarIds : candidates.resistanceBarIds
      const boxTop = answer.box.top * projection.height - marginY
      const boxBottom = answer.box.bottom * projection.height + marginY
      const matching = selected.filter((bar) => {
        if (!allowed.includes(bar.source.id)) return false
        if (isV52) {
          const anchorY = name === 'support' ? bar.low : bar.high
          return anchorY >= boxTop && anchorY <= boxBottom
        }
        return bar.low >= boxTop && bar.high <= boxBottom
      })
      const useHighestResistanceAnchor = isV52
      const selectedAnchor = matching.reduce<(typeof matching)[number] | undefined>((best, bar) => {
        if (best === undefined) return bar
        const better =
          name === 'support'
            ? bar.source.low <= best.source.low
            : useHighestResistanceAnchor
              ? bar.source.high >= best.source.high
              : bar.source.high <= best.source.high
        return better ? bar : best
      }, undefined)
      return selectedAnchor === undefined
        ? absent
        : {
            status: 'ASSESSED',
            barId: selectedAnchor.source.id,
            probability: answer.confidence ?? evidence.probability,
          }
    }
    const base = () => {
      const evidence = presence('base')
      if (evidence.probability <= entryJudgmentThresholds.negativeAtMost)
        return { presence: evidence, first: absent, last: absent }
      const { answer, selected } = region('base')
      const boxTop = answer.box.top * projection.height - marginY
      const boxBottom = answer.box.bottom * projection.height + marginY
      const rawContained = selected.filter((bar) => bar.bodyTop >= boxTop && bar.bodyBottom <= boxBottom)
      const newestId = chart.bars.at(-1)?.id
      const contained = isV52 ? rawContained.filter((bar) => bar.source.id !== newestId) : rawContained
      if (
        !isV52 &&
        (contained.some((bar) => bar.source.id === newestId) ||
          contained.some(
            (bar, index) =>
              index > 0 &&
              bar.source.minuteBeforeWindowEnd !== (contained[index - 1]?.source.minuteBeforeWindowEnd ?? 0) - 1,
          ))
      )
        return { presence: evidence, first: absent, last: absent }
      const indices = new Map(contained.map((bar, index) => [bar.source.id, index]))
      const window = candidates.baseWindows
        .flatMap((candidate) => {
          const first = indices.get(candidate.firstBarId)
          const last = indices.get(candidate.lastBarId)
          if (first === undefined || last === undefined || last <= first) return []
          if (isV52) {
            for (let index = first + 1; index <= last; index += 1) {
              if (
                contained[index]?.source.minuteBeforeWindowEnd !==
                (contained[index - 1]?.source.minuteBeforeWindowEnd ?? 0) - 1
              ) {
                return []
              }
            }
          }
          return [{ ...candidate, first, last }]
        })
        .toSorted((a, b) => b.last - b.first - (a.last - a.first) || b.last - a.last)[0]
      if (window === undefined) return { presence: evidence, first: absent, last: absent }
      const boxProbability = answer.confidence ?? evidence.probability
      return {
        presence: evidence,
        first: { status: 'ASSESSED' as const, barId: window.firstBarId, probability: boxProbability },
        last: { status: 'ASSESSED' as const, barId: window.lastBarId, probability: boxProbability },
      }
    }
    return {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: { presence: presence('support'), anchor: anchor('support') },
      resistance: { presence: presence('resistance'), anchor: anchor('resistance') },
      base: base(),
    } satisfies ChartAssessments
  })
