import { Effect, Result } from 'effect'
import { canonicalHashV1Result, sha256 } from '../../../hash'
import type { NativeChartEvidence } from '../../../jev/chart-evidence'
import { JevClient } from '../../../jev/client'
import {
  decodeJevResponse,
  JevContractError,
  JevFailure,
  jevModel,
  prepareJevRequest,
  type JevRequest,
  type JevResponse,
} from '../../../jev/contract'
import type { ScreenedCandidate } from '../allocator/entry-evidence'

const descriptions = {
  'W81-01': 'core leader catch-up',
  'W92-06': 'sector leader catch-up',
  'W8-2': 'opening range breakout',
  'W9-1': 'gap-up VWAP continuation',
}

const state = (c: ScreenedCandidate, hasChart: boolean) => {
  const direction = c.side === 'LONG' ? 1 : -1
  const catchup = c.expectedCatchupBps
  const drive = c.openingDriveBps === null ? null : c.openingDriveBps * direction
  const extension = c.vwapExtensionBps * direction
  return {
    sleeve: descriptions[c.sleeve],
    direction: c.side,
    leaderCatchupBucket:
      catchup === null ? 'not_applicable' : catchup >= 50 ? 'large' : catchup >= 25 ? 'moderate' : 'small',
    openingDriveBucket: drive === null ? 'unknown' : drive > 25 ? 'supportive' : drive < -25 ? 'opposed' : 'muted',
    macroSpyRegimeBucket: c.macroSpyRegimeBucket,
    vwapExtensionBucket:
      extension < -10 ? 'wrong_side' : extension < 10 ? 'at_vwap' : extension < 50 ? 'extended' : 'stretched',
    rvolBucket:
      c.relativeVolume < 1
        ? 'quiet'
        : c.relativeVolume < 1.5
          ? 'normal'
          : c.relativeVolume < 3
            ? 'elevated'
            : 'surging',
    spreadQualityBucket: c.spreadQualityBucket,
    chart: hasChart ? 'attached_to_structure_question' : 'absent',
  }
}

const questions = (label: string, chartRef?: string) => {
  const focus = `For \`${label}\` only, `
  return {
    execution_structure_intact: {
      type: 'noul',
      instructions:
        focus +
        'does participation support the stated direction rather than a failed move or chaotic chop?' +
        (chartRef === undefined ? '' : ' Completed price candles above volume, oldest first: ' + chartRef),
      criteria: {
        true: 'Orderly directional participation holds.',
        false: 'A failed break or chaotic swings disrupt participation.',
      },
    },
    setup_cleanliness: {
      type: 'score',
      instructions: focus + 'judge how cleanly the setup supports the direction.',
      criteria: [
        'Overlapping whipsaw',
        'Messy structure',
        'Mixed structure',
        'Orderly structure',
        'Crisp directional structure',
      ],
    },
    momentum_conviction: {
      type: 'score',
      instructions: focus + 'judge directional follow-through and volume support.',
      criteria: [
        'Exhausted move',
        'Fading push',
        'Mixed participation',
        'Steady follow-through',
        'Sustained volume-backed follow-through',
      ],
    },
    exhaustion_trap_risk: {
      type: 'score',
      instructions: focus + 'judge the risk of exhaustion or reversal.',
      criteria: [
        'Clean room to move',
        'Little stretch',
        'Unclear exhaustion',
        'Stretched move',
        'Blow-off reversal trap',
      ],
    },
    intraday_regime: {
      type: 'choice',
      instructions: focus + 'select the best description of the current action.',
      criteria: {
        clean_trend_continuation: 'An established move continues in order.',
        leader_catchup_break: 'A laggard breaks in the direction of a clear leader impulse.',
        choppy_whipsaw: 'Participation is mixed and direction is unstable.',
        exhaustion_reversal: 'An overextended move is failing or reversing.',
      },
    },
  } satisfies JevRequest['questions']
}

const invalid = (message: string) => Result.fail(new JevContractError({ message }))
const labels = ['a', 'b', 'c', 'd', 'e', 'f'] as const
export type IntradayChart = Pick<NativeChartEvidence, 'image' | 'pngHash' | 'symbol' | 'windowEndAt'>

export const prepareIntradayJevRequest = (candidates: readonly ScreenedCandidate[], chart?: IntradayChart) =>
  Result.gen(function* () {
    const ranked = candidates.toSorted((a, b) => b.deterministicEdgeBps - a.deterministicEdgeBps || a.slot - b.slot)
    const selected = ranked.slice(0, labels.length)
    if (selected.length === 0) return yield* invalid('An empty batch has no Jev questions')
    if (!ranked.every((c) => c.cutAt === ranked[0]?.cutAt) || new Set(ranked.map((c) => c.slot)).size !== ranked.length)
      return yield* invalid('Expected unique slots at one decision cut')
    let assets: JevRequest['assets']
    let reference: string | undefined
    if (chart !== undefined) {
      if (!selected.some((c) => c.symbol === chart.symbol && c.cutAt === chart.windowEndAt))
        return yield* invalid('Chart is outside this shortlist or cut')
      const prefix = 'data:image/png;base64,'
      const data = chart.image.slice(prefix.length)
      const png = Buffer.from(data, 'base64')
      if (
        !chart.image.startsWith(prefix) ||
        !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        sha256(png) !== chart.pngHash
      )
        return yield* invalid('Chart PNG does not match its digest')
      reference = 'bayn_chart_image_' + chart.pngHash
      assets = { [reference]: { type: 'image', format: 'png', data_base64: data } }
    }
    const states: Record<string, ReturnType<typeof state>> = {}
    const prompts: Record<string, JevRequest['questions'][string]> = {}
    for (const [i, c] of selected.entries()) {
      const label = labels[i]!
      const attachment = c.symbol === chart?.symbol ? reference : undefined
      states[label] = state(c, attachment !== undefined)
      for (const [key, question] of Object.entries(questions(label, attachment))) prompts[label + '_' + key] = question
    }
    const prepared = yield* prepareJevRequest({
      model: jevModel,
      state: states,
      questions: prompts,
      ...(assets === undefined ? {} : { assets }),
    })
    return { ...prepared, candidates: selected, overflow: ranked.slice(labels.length) }
  })

type Batch = Result.Result.Success<ReturnType<typeof prepareIntradayJevRequest>>
export type UnavailablePolicy = 'neutral' | 'abstain'
export interface IntradayDecision {
  readonly candidate: ScreenedCandidate
  readonly verdict: 'admit' | 'veto' | UnavailablePolicy
  readonly qualityBps: number | null
  readonly jevMultiplierBps: number
  readonly compositePriority: number
}

export const convictionMultiplierBps = (qualityBps: number) => {
  if (!Number.isInteger(qualityBps) || qualityBps < 0 || qualityBps > 10_000)
    throw new RangeError('Invalid Jev quality')
  return qualityBps < 5_000 ? Math.max(5_000, 2 * qualityBps) : Math.min(12_500, 5_000 + qualityBps)
}

const judge = (
  candidate: ScreenedCandidate,
  answers: JevResponse['answers'],
  label: string,
): Result.Result<IntradayDecision, JevContractError> => {
  const structure = answers[label + '_execution_structure_intact']
  const setup = answers[label + '_setup_cleanliness']
  const momentum = answers[label + '_momentum_conviction']
  const risk = answers[label + '_exhaustion_trap_risk']
  const regime = answers[label + '_intraday_regime']
  if (
    structure?.type !== 'noul' ||
    setup?.type !== 'score' ||
    momentum?.type !== 'score' ||
    risk?.type !== 'score' ||
    regime?.type !== 'choice'
  )
    return invalid('Incomplete Jev candidate assessment')
  const toxic =
    structure.noul <= 0.3 ||
    (risk.score >= 3.2 && risk.confidence >= 0.7) ||
    (regime.choice === 'exhaustion_reversal' && regime.confidence >= 0.75)
  // Quantize each observation once. The five-way mean and piecewise tilt use integer basis points.
  const favorable = regime.probabilities['clean_trend_continuation']! + regime.probabilities['leader_catchup_break']!
  const sum =
    Math.round(structure.noul * 10_000) +
    Math.round(setup.score * 2500) +
    Math.round(momentum.score * 2500) +
    (10_000 - Math.round(risk.score * 2500)) +
    Math.min(10_000, Math.round(favorable * 10_000))
  const qualityBps = Math.floor((sum + 2) / 5)
  const jevMultiplierBps = convictionMultiplierBps(qualityBps)
  return Result.succeed({
    candidate,
    verdict: toxic ? 'veto' : 'admit',
    qualityBps,
    jevMultiplierBps,
    compositePriority: candidate.deterministicEdgeBps * jevMultiplierBps,
  })
}

export const applyJevDecisionImprovement = (batch: Batch, input: unknown) =>
  Result.gen(function* () {
    const { answers } = yield* decodeJevResponse(batch.request, input)
    const decisions: IntradayDecision[] = []
    for (const [i, candidate] of batch.candidates.entries())
      decisions.push(yield* judge(candidate, answers, labels[i]!))
    return decisions.sort((a, b) => b.compositePriority - a.compositePriority || a.candidate.slot - b.candidate.slot)
  })

// Use Bayn's one budgeted dispatch. Never reinterpret malformed evidence as a provider outage.
export const evaluateIntradayJev = (batch: Batch, budgetMs: number, fallback: UnavailablePolicy = 'neutral') =>
  Effect.gen(function* () {
    const client = yield* JevClient
    const outcome = yield* Effect.result(client.evaluate(batch.request, budgetMs))
    if (Result.isFailure(outcome)) {
      const error = outcome.failure
      if (
        error.failure !== JevFailure.Timeout &&
        error.failure !== JevFailure.Transport &&
        !(error.failure === JevFailure.Status && (error.status === 429 || (error.status ?? 0) >= 500))
      )
        return yield* error
      const decisions = batch.candidates.map(
        (candidate): IntradayDecision => ({
          candidate,
          verdict: fallback,
          qualityBps: null,
          jevMultiplierBps: 10_000,
          compositePriority: candidate.deterministicEdgeBps * 10_000,
        }),
      )
      return { decisions, inference: null, unavailable: error.failure }
    }
    const inference = outcome.success
    const digest = canonicalHashV1Result(inference.response)
    if (
      inference.requestHash !== batch.requestHash ||
      Result.isFailure(digest) ||
      digest.success !== inference.responseHash
    )
      return yield* new JevContractError({ message: 'Jev inference is not bound to this batch' })
    const cut = Date.parse(batch.candidates[0]!.cutAt)
    const start = Date.parse(inference.startedAt)
    const finish = Date.parse(inference.completedAt)
    if (!(start >= cut && finish >= start && finish < cut + 60_000 && finish - start < budgetMs))
      return yield* new JevContractError({ message: 'Jev inference outside the entry decision window' })
    const decisions = yield* Effect.fromResult(applyJevDecisionImprovement(batch, inference.response))
    return { decisions, inference, unavailable: null }
  })
