import { Schema } from 'effect'
import { IsoDateSchema } from '../schemas'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from './v59-xenon-jev-questions'

const makeV59Score = (probs: Readonly<Record<string, number>>, confidence = 0.85): V59XenonAnswer => ({
  type: 'score',
  score: Number(V59_XENON_SCORE_LEVEL_KEYS.reduce((s, k) => s + Number(k) * (probs[k] ?? 0), 0).toFixed(4)),
  confidence,
  probabilities: probs,
})

export const makeV59Response = (
  request: V59XenonJevRequest,
  overrides?: {
    readonly catalyst?: number
    readonly excursion?: number
    readonly exhaustionChase?: number
    readonly adverseReversal?: number
    readonly brokenTape?: number
    readonly chartIdentifiable?: number
    readonly scoreProbs?: Readonly<Record<string, number>>
    readonly model?: string
  },
): V59XenonJevResponse => {
  const sp = overrides?.scoreProbs ?? { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 }
  const rp = {
    orderly_directional: 0.72,
    tight_compression: 0.16,
    erratic_whipsaw: 0.08,
    climactic_exhaustion: 0.04,
  }
  const vp = {
    aligned_favorable: 0.7,
    aligned_adverse: 0.06,
    pinned_neutral: 0.18,
    slicing_whipsaw: 0.06,
  }
  const rawAnswers: Record<string, V59XenonAnswer> = {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.92 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: 'orderly_directional',
      confidence: 0.88,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: 'aligned_favorable',
      confidence: 0.86,
      probabilities: vp,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.85 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.82 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.1 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.08 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.06 },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: makeV59Score(sp, 0.85),
    [V59_XENON_QUESTION_NAMES.corridorClarity]: makeV59Score(sp, 0.85),
    [V59_XENON_QUESTION_NAMES.tapeQuality]: makeV59Score(sp, 0.85),
  }
  const answers: Record<string, V59XenonAnswer> = {}
  for (const [name, answer] of Object.entries(rawAnswers)) {
    const q = request.questions[name]
    answers[name] =
      answer.type === 'score' && q?.type === 'score'
        ? { ...answer, legend: Object.fromEntries(q.criteria.map((criterion, idx) => [String(idx), criterion])) }
        : answer
  }
  return {
    model: (overrides?.model ?? V59_XENON_JEV_MODEL) as typeof V59_XENON_JEV_MODEL,
    answers,
    usage: { input_tokens: 1_100, output_tokens: 80 },
  }
}

export const v59SessionFixture = (
  symbols: readonly string[],
  accountId: string,
  observedAt: string,
  openMs: number,
  shortAllowed: boolean,
  trending = true,
) => {
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(symbols.map((symbol) => [symbol, get(symbol)]))
  const xenonHistory = Array.from({ length: 10 }, (_, i) => ({
    sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(
      new Date(openMs - (10 - i) * 86_400_000).toISOString().slice(0, 10),
    ),
    symbols: perSymbol(() => ({
      close: trending ? 90 + i : 100,
      volume: 100_000,
      rangeBps: 180,
      ...(i === 9
        ? {
            closingBars: Array.from(
              { length: 30 },
              (_, j) => [30 - j, 99, 100, 98, trending ? 99 : 100, 1000] as const,
            ),
          }
        : {}),
    })),
  }))
  const equityShortEligibility = perSymbol((symbol) => ({
    schemaVersion: 'bayn.equity-short-eligibility.v1' as const,
    accountId,
    symbol,
    accountHash: 'c'.repeat(64),
    configurationHash: 'd'.repeat(64),
    assetHash: 'e'.repeat(64),
    accountObservedAt: observedAt,
    configurationObservedAt: observedAt,
    assetObservedAt: observedAt,
    accountActive: true,
    shortingEnabled: true,
    noShorting: false,
    assetActive: true,
    tradable: true,
    marginable: true,
    shortable: true,
    easyToBorrow: shortAllowed,
  }))
  return { xenonHistory, equityShortEligibility }
}
