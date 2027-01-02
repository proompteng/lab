import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { decodeJevResponse, jevModel, type JevRequest } from './contract'
import {
  buildJevExitAdviceQuestions,
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicy,
} from './exit-advice-policy'
import {
  lintSingleStageQuestions,
  roundUnitToMicros,
  sameKeySet,
  shrinkScoreToMicros,
  type SingleStageJaggednessLintIssue,
  type SingleStageQuestion,
} from './single-stage-kernel'

export const V62_EXIT_ADVICE_STATE_SCHEMA_VERSION = 'bayn.jev-exit-advice-state.v3-v62' as const
export const V62_EXIT_ADVICE_POLICY_SCHEMA_VERSION = 'bayn.jev-exit-advice-policy.v3-v62' as const

export const V62ExitAdviceZoneSchema = Schema.Literals([
  'FAILED_TRADE',
  'SUSTAINED_WINNER',
  'WINNER_REVERSAL',
  'NEUTRAL',
])
export type V62ExitAdviceZone = typeof V62ExitAdviceZoneSchema.Type

export const V62ExitAdviceSubreasonSchema = Schema.Literals([
  'FAILED_THESIS',
  'PROTECT_WINNER',
  'PROTECT_WINNER_REVERSAL',
])
export type V62ExitAdviceSubreason = typeof V62ExitAdviceSubreasonSchema.Type

/**
 * Dormant `bayn.jev.protocol.v62` MANAGE exit-advice policy:
 * - Gates `classifyV62ActionableZone` on `protectWinnerMinMinutes (10)` and
 *   `protectWinnerMinPostFillBars (5)` so minute 5-9.9 paid no-ops and cooldown lockouts drop to 0.
 * - Aligns `failedThesisZoneStallMaxNetBps` with `failedThesisStallMaxNetBps` (`0 bp`) to close
 *   the `(-15 bp, 0 bp]` stall dead zone.
 * - Adds spread-guarded `WINNER_REVERSAL` (`PROTECT_WINNER_REVERSAL`) for winners reaching
 *   `MFE >= +35 bp` retracing into `(-10 bp, +6 bp]` when displayed spread is healthy (`<= 20 bp`).
 */
export const v62ExitAdvicePolicy = Object.freeze({
  ...jevExitAdvicePolicy,
  schemaVersion: V62_EXIT_ADVICE_POLICY_SCHEMA_VERSION,
  stateSchemaVersion: V62_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  failedThesisZoneStallMaxNetBps: 0 as const,
  failedThesisStallMaxNetBps: 0 as const,
  winnerReversalMinPeakNetBps: 35 as const,
  winnerReversalMinNetBpsExclusive: -10 as const,
  winnerReversalMaxNetBps: 6 as const,
  winnerReversalMaxSpreadBps: 20 as const,
  winnerReversalMinBarGivebackBps: 10 as const,
})

export const isV62ActionableExitAdviceZone = (zone: V62ExitAdviceZone): boolean =>
  zone === 'FAILED_TRADE' || zone === 'SUSTAINED_WINNER' || zone === 'WINNER_REVERSAL'

export interface V62ActionableZoneInput {
  readonly reachedSustainedWinner30bp: boolean
  readonly peakFavorableExcursionBps: number | null
  readonly sustainedPeakFavorableExcursionBps: number | null
  readonly netUnrealizedBps: number
  readonly elapsedHoldMinutes: number
  readonly postFillBarCount: number
  readonly givebackFromPeakBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly givebackShareOfPeak: number | null
  readonly spreadCondition: 'TIGHT' | 'NORMAL' | 'WIDE'
  readonly depthCondition?: 'THIN' | 'ADEQUATE' | 'DEEP'
  readonly quoteSpreadBps?: number
}

const isV62SpreadHealthyForWinnerReversal = (
  input: Pick<V62ActionableZoneInput, 'spreadCondition' | 'depthCondition' | 'quoteSpreadBps'>,
): boolean => {
  if (input.spreadCondition === 'WIDE') return false
  if (input.depthCondition === 'THIN') return false
  if (
    input.quoteSpreadBps !== undefined &&
    (!Number.isFinite(input.quoteSpreadBps) || input.quoteSpreadBps > v62ExitAdvicePolicy.winnerReversalMaxSpreadBps)
  ) {
    return false
  }
  return true
}

const isV62FailedTradeMark = (
  input: Pick<V62ActionableZoneInput, 'netUnrealizedBps' | 'elapsedHoldMinutes'>,
): boolean =>
  input.netUnrealizedBps <= v62ExitAdvicePolicy.failedThesisZoneMaxNetBps ||
  (input.elapsedHoldMinutes >= v62ExitAdvicePolicy.failedThesisZoneStallMinutes &&
    input.netUnrealizedBps <= v62ExitAdvicePolicy.failedThesisZoneStallMaxNetBps)

/**
 * Dormant `v62` actionable zone classifier ready for 5-line wire-in inside `exit-advice.ts`.
 */
export const classifyV62ActionableZone = (input: V62ActionableZoneInput): V62ExitAdviceZone => {
  if (isV62FailedTradeMark(input)) return 'FAILED_TRADE'

  // Gate winner protection and winner reversal on full maturity so min 5-9.9 / < 5-bar paid no-ops drop to 0.
  const winnerMatured =
    input.elapsedHoldMinutes >= v62ExitAdvicePolicy.protectWinnerMinMinutes &&
    input.postFillBarCount >= v62ExitAdvicePolicy.protectWinnerMinPostFillBars
  if (!winnerMatured) return 'NEUTRAL'

  const effectivePeakNetBps = input.sustainedPeakFavorableExcursionBps ?? input.peakFavorableExcursionBps
  if (
    effectivePeakNetBps !== null &&
    effectivePeakNetBps >= v62ExitAdvicePolicy.winnerReversalMinPeakNetBps &&
    input.netUnrealizedBps > v62ExitAdvicePolicy.winnerReversalMinNetBpsExclusive &&
    input.netUnrealizedBps <= v62ExitAdvicePolicy.winnerReversalMaxNetBps &&
    input.barConfirmedGivebackBps !== null &&
    input.barConfirmedGivebackBps >= v62ExitAdvicePolicy.winnerReversalMinBarGivebackBps &&
    isV62SpreadHealthyForWinnerReversal(input)
  ) {
    return 'WINNER_REVERSAL'
  }

  if (
    input.reachedSustainedWinner30bp &&
    input.netUnrealizedBps >= v62ExitAdvicePolicy.winnerZoneMinNetBps &&
    input.givebackFromPeakBps !== null &&
    input.givebackFromPeakBps >= v62ExitAdvicePolicy.winnerZoneMinGivebackBps &&
    input.barConfirmedGivebackBps !== null &&
    input.barConfirmedGivebackBps >= v62ExitAdvicePolicy.winnerZoneMinBarGivebackBps &&
    input.givebackShareOfPeak !== null &&
    input.givebackShareOfPeak >= v62ExitAdvicePolicy.winnerZoneMinGivebackShare
  ) {
    return 'SUSTAINED_WINNER'
  }

  return 'NEUTRAL'
}

const freezeDeep = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
  }
  return value
}

const buildV62QuestionsUncached = (side: 'LONG' | 'SHORT'): Record<string, SingleStageQuestion> => {
  const base = buildJevExitAdviceQuestions(side)
  const tape = '`tape`'
  const technical = '`technical`'
  const market = '`market`'
  const chart = '`chart`'
  const webullTape = '`webullTape`'
  const dirWord = side === 'LONG' ? 'upward long' : 'downward short'
  const adverse = side === 'LONG' ? 'downward' : 'upward'
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES

  const adverseReversal = base[q.adverseReversalConfirmed]
  const participation = base[q.participationQuality]

  return {
    ...base,
    [q.adverseReversalConfirmed]: {
      ...(adverseReversal as Extract<SingleStageQuestion, { readonly type: 'noul' }>),
      instructions: {
        question: `Is a real ${adverse} reversal confirmed across the current tape in ${tape}?`,
        inspect: [tape, webullTape, market, chart],
        focus: `Require corroborating adverse bar path, opposing order flow, trailing print confirmation, peer reversal, cross-venue agreement, Nasdaq Basic tape in ${webullTape}, discounting unconfirmed wide thin quotes.`,
      },
    },
    [q.participationQuality]: {
      ...(participation as Extract<SingleStageQuestion, { readonly type: 'score' }>),
      instructions: {
        question: `How supportive is current market participation in ${tape} for continuing the ${dirWord} trade?`,
        inspect: [tape, webullTape, technical, market],
        focus: `Use volume participation, spread condition, executable depth, quote depth balance, end-depth balance with its cadence, sampled flow coverage, trailing print activity, Nasdaq Basic depth in ${webullTape}.`,
      },
    },
  }
}

const memoizedV62Questions = new Map<'LONG' | 'SHORT', Record<string, SingleStageQuestion>>()
export const buildV62ExitAdviceQuestions = (side: 'LONG' | 'SHORT'): Record<string, SingleStageQuestion> => {
  const existing = memoizedV62Questions.get(side)
  if (existing !== undefined) return existing
  const built = buildV62QuestionsUncached(side)
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    built,
    {
      maxQuestions: 16,
      boxForbiddenDetail: 'v62 exit advice forbids Box questions',
      choiceCompanionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(
      `Static v62 exit advice question template failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
    )
  }
  const frozen = freezeDeep(built)
  memoizedV62Questions.set(side, frozen)
  return frozen
}

const TRAJECTORY_OPTIONS = Object.freeze({
  favorable_continuation: true,
  orderly_pullback: true,
  stalled_drift: true,
  adverse_reversal: true,
})

export interface V62ExitAdviceDecision {
  readonly action: 'HOLD' | 'EXIT'
  readonly subreason: V62ExitAdviceSubreason | null
  readonly evidenceIdentifiableMicros: string
  readonly thesisIntactMicros: string
  readonly adverseReversalConfirmedMicros: string
  readonly continuationLikelyMicros: string
  readonly winnerExhaustionMicros: string
  readonly participationShrunkMicros: string
  readonly adverseRegimeProbMicros: string
  readonly stalledRegimeProbMicros: string
  readonly orderlyPullbackProbMicros: string
  readonly favorableProbMicros: string
}

export interface V62ExitAdviceEvalFacts extends V62ActionableZoneInput {
  readonly actionableZone: V62ExitAdviceZone
  readonly quoteSpreadBps: number
}

const holdDecision = (fields?: Partial<V62ExitAdviceDecision>): V62ExitAdviceDecision => ({
  action: 'HOLD',
  subreason: null,
  evidenceIdentifiableMicros: '0',
  thesisIntactMicros: '0',
  adverseReversalConfirmedMicros: '0',
  continuationLikelyMicros: '0',
  winnerExhaustionMicros: '0',
  participationShrunkMicros: '0',
  adverseRegimeProbMicros: '0',
  stalledRegimeProbMicros: '0',
  orderlyPullbackProbMicros: '0',
  favorableProbMicros: '0',
  ...fields,
})

/** Pure exact-BigInt fail-closed truth table for dormant `v62` MANAGE exit advice. */
export const evaluateV62ExitAdviceResponse = (input: {
  readonly facts: V62ExitAdviceEvalFacts
  readonly request: JevRequest
  readonly rawResponse: unknown
}): V62ExitAdviceDecision => {
  const { facts, request, rawResponse } = input
  if (
    request.model !== jevModel ||
    facts.quoteSpreadBps > v62ExitAdvicePolicy.maxSpreadBps ||
    facts.postFillBarCount < v62ExitAdvicePolicy.minPostFillBars
  ) {
    return holdDecision()
  }
  const decoded = decodeJevResponse(request, rawResponse)
  if (Result.isFailure(decoded)) return holdDecision()
  const { answers } = decoded.success
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const evidenceId = answers[q.evidenceIdentifiable]
  const regime = answers[q.trajectoryRegime]
  const thesis = answers[q.thesisIntact]
  const adverseConf = answers[q.adverseReversalConfirmed]
  const cont = answers[q.continuationLikely]
  const part = answers[q.participationQuality]
  const exhaust = answers[q.winnerExhaustion]
  if (
    evidenceId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    thesis?.type !== 'noul' ||
    adverseConf?.type !== 'noul' ||
    cont?.type !== 'noul' ||
    part?.type !== 'score' ||
    exhaust?.type !== 'noul' ||
    !sameKeySet(TRAJECTORY_OPTIONS, regime.probabilities)
  ) {
    return holdDecision()
  }

  const evidenceIdentifiableMicros = roundUnitToMicros(evidenceId.noul)
  const thesisIntactMicros = roundUnitToMicros(thesis.noul)
  const adverseReversalConfirmedMicros = roundUnitToMicros(adverseConf.noul)
  const continuationLikelyMicros = roundUnitToMicros(cont.noul)
  const winnerExhaustionMicros = roundUnitToMicros(exhaust.noul)
  const participationShrunkMicros = shrinkScoreToMicros(part.score, part.confidence, 4)
  const adverseRegimeProbMicros = roundUnitToMicros(regime.probabilities['adverse_reversal'] ?? 0)
  const stalledRegimeProbMicros = roundUnitToMicros(regime.probabilities['stalled_drift'] ?? 0)
  const orderlyPullbackProbMicros = roundUnitToMicros(regime.probabilities['orderly_pullback'] ?? 0)
  const favorableProbMicros = roundUnitToMicros(regime.probabilities['favorable_continuation'] ?? 0)

  const summary = {
    evidenceIdentifiableMicros: evidenceIdentifiableMicros.toString(),
    thesisIntactMicros: thesisIntactMicros.toString(),
    adverseReversalConfirmedMicros: adverseReversalConfirmedMicros.toString(),
    continuationLikelyMicros: continuationLikelyMicros.toString(),
    winnerExhaustionMicros: winnerExhaustionMicros.toString(),
    participationShrunkMicros: participationShrunkMicros.toString(),
    adverseRegimeProbMicros: adverseRegimeProbMicros.toString(),
    stalledRegimeProbMicros: stalledRegimeProbMicros.toString(),
    orderlyPullbackProbMicros: orderlyPullbackProbMicros.toString(),
    favorableProbMicros: favorableProbMicros.toString(),
  }

  if (evidenceIdentifiableMicros < v62ExitAdvicePolicy.evidenceIdentifiableAtLeastMicros) {
    return holdDecision(summary)
  }

  // Priority 1: Failed/stalling trade with aligned `(-15 bp, 0 bp]` stall threshold (0 bp).
  if (
    facts.actionableZone === 'FAILED_TRADE' &&
    thesisIntactMicros <= v62ExitAdvicePolicy.failedThesisMaxThesisIntactMicros &&
    continuationLikelyMicros <= v62ExitAdvicePolicy.failedThesisMaxContinuationMicros
  ) {
    const confirmedReversal =
      adverseReversalConfirmedMicros >= v62ExitAdvicePolicy.failedThesisMinAdverseConfirmedMicros &&
      adverseRegimeProbMicros >= v62ExitAdvicePolicy.failedThesisMinAdverseProbMicros &&
      favorableProbMicros + orderlyPullbackProbMicros <=
        v62ExitAdvicePolicy.failedThesisMaxFavorableOrPullbackProbMicros
    const persistentWeakness =
      facts.elapsedHoldMinutes >= v62ExitAdvicePolicy.failedThesisStallMinMinutes &&
      facts.netUnrealizedBps <= v62ExitAdvicePolicy.failedThesisStallMaxNetBps &&
      adverseRegimeProbMicros + stalledRegimeProbMicros >=
        v62ExitAdvicePolicy.failedThesisStallMinAdverseOrStalledProbMicros &&
      favorableProbMicros <= v62ExitAdvicePolicy.failedThesisStallMaxFavorableProbMicros &&
      participationShrunkMicros <= v62ExitAdvicePolicy.failedThesisStallMaxParticipationMicros
    if (confirmedReversal || persistentWeakness) {
      return { action: 'EXIT', subreason: 'FAILED_THESIS', ...summary }
    }
  }

  // Priority 2: Spread-guarded winner reversal (`MFE >= +35 bp` retracing into `(-10 bp, +6 bp]`).
  const effectivePeakNetBps = facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps
  if (
    facts.actionableZone === 'WINNER_REVERSAL' &&
    effectivePeakNetBps !== null &&
    effectivePeakNetBps >= v62ExitAdvicePolicy.winnerReversalMinPeakNetBps &&
    facts.postFillBarCount >= v62ExitAdvicePolicy.protectWinnerMinPostFillBars &&
    facts.elapsedHoldMinutes >= v62ExitAdvicePolicy.protectWinnerMinMinutes &&
    facts.netUnrealizedBps > v62ExitAdvicePolicy.winnerReversalMinNetBpsExclusive &&
    facts.netUnrealizedBps <= v62ExitAdvicePolicy.winnerReversalMaxNetBps &&
    facts.barConfirmedGivebackBps !== null &&
    facts.barConfirmedGivebackBps >= v62ExitAdvicePolicy.winnerReversalMinBarGivebackBps &&
    isV62SpreadHealthyForWinnerReversal(facts) &&
    orderlyPullbackProbMicros <= v62ExitAdvicePolicy.protectWinnerMaxOrderlyPullbackProbMicros &&
    favorableProbMicros <= v62ExitAdvicePolicy.protectWinnerMaxFavorableProbMicros &&
    continuationLikelyMicros <= v62ExitAdvicePolicy.protectWinnerMaxContinuationMicros
  ) {
    const reversalExit =
      adverseReversalConfirmedMicros >= v62ExitAdvicePolicy.protectWinnerMinAdverseConfirmedMicros &&
      adverseRegimeProbMicros >= v62ExitAdvicePolicy.protectWinnerMinAdverseProbMicros
    const exhaustionExit =
      winnerExhaustionMicros >= v62ExitAdvicePolicy.protectWinnerMinExhaustionMicros &&
      thesisIntactMicros <= v62ExitAdvicePolicy.protectWinnerMaxThesisIntactMicros &&
      participationShrunkMicros <= v62ExitAdvicePolicy.protectWinnerMaxParticipationMicros &&
      adverseRegimeProbMicros + stalledRegimeProbMicros >=
        v62ExitAdvicePolicy.protectWinnerMinAdverseOrStalledProbMicros
    if (reversalExit || exhaustionExit) {
      return { action: 'EXIT', subreason: 'PROTECT_WINNER_REVERSAL', ...summary }
    }
  }

  // Priority 3: Protect sustained winner without cutting ordinary pullbacks.
  if (
    facts.actionableZone === 'SUSTAINED_WINNER' &&
    facts.reachedSustainedWinner30bp &&
    facts.postFillBarCount >= v62ExitAdvicePolicy.protectWinnerMinPostFillBars &&
    facts.elapsedHoldMinutes >= v62ExitAdvicePolicy.protectWinnerMinMinutes &&
    facts.netUnrealizedBps >= v62ExitAdvicePolicy.protectWinnerMinNetBps &&
    facts.givebackFromPeakBps !== null &&
    facts.givebackFromPeakBps >= v62ExitAdvicePolicy.protectWinnerMinGivebackBps &&
    facts.barConfirmedGivebackBps !== null &&
    facts.barConfirmedGivebackBps >= v62ExitAdvicePolicy.protectWinnerMinBarGivebackBps &&
    facts.givebackShareOfPeak !== null &&
    facts.givebackShareOfPeak >= v62ExitAdvicePolicy.protectWinnerMinGivebackShare &&
    orderlyPullbackProbMicros <= v62ExitAdvicePolicy.protectWinnerMaxOrderlyPullbackProbMicros &&
    favorableProbMicros <= v62ExitAdvicePolicy.protectWinnerMaxFavorableProbMicros &&
    continuationLikelyMicros <= v62ExitAdvicePolicy.protectWinnerMaxContinuationMicros
  ) {
    const reversalExit =
      adverseReversalConfirmedMicros >= v62ExitAdvicePolicy.protectWinnerMinAdverseConfirmedMicros &&
      adverseRegimeProbMicros >= v62ExitAdvicePolicy.protectWinnerMinAdverseProbMicros
    const exhaustionExit =
      winnerExhaustionMicros >= v62ExitAdvicePolicy.protectWinnerMinExhaustionMicros &&
      thesisIntactMicros <= v62ExitAdvicePolicy.protectWinnerMaxThesisIntactMicros &&
      participationShrunkMicros <= v62ExitAdvicePolicy.protectWinnerMaxParticipationMicros &&
      adverseRegimeProbMicros + stalledRegimeProbMicros >=
        v62ExitAdvicePolicy.protectWinnerMinAdverseOrStalledProbMicros
    if (reversalExit || exhaustionExit) {
      return { action: 'EXIT', subreason: 'PROTECT_WINNER', ...summary }
    }
  }

  return holdDecision(summary)
}

const v62PolicyHashResult = canonicalHashV1Result({
  schemaVersion: v62ExitAdvicePolicy.schemaVersion,
  model: v62ExitAdvicePolicy.model,
  stateSchemaVersion: v62ExitAdvicePolicy.stateSchemaVersion,
  minElapsedMinutes: v62ExitAdvicePolicy.minElapsedMinutes,
  cooldownScheduleMinutes: [...v62ExitAdvicePolicy.cooldownScheduleMinutes],
  maxEvaluationsPerPosition: v62ExitAdvicePolicy.maxEvaluationsPerPosition,
  minRemainingHoldMs: v62ExitAdvicePolicy.minRemainingHoldMs,
  maxSpreadBps: v62ExitAdvicePolicy.maxSpreadBps,
  minPostFillBars: v62ExitAdvicePolicy.minPostFillBars,
  thresholds: {
    evidenceIdentifiableAtLeastMicros: v62ExitAdvicePolicy.evidenceIdentifiableAtLeastMicros.toString(),
    sustainedWinnerPeakMinNetBps: v62ExitAdvicePolicy.sustainedWinnerPeakMinNetBps,
    failedThesisZoneMaxNetBps: v62ExitAdvicePolicy.failedThesisZoneMaxNetBps,
    failedThesisZoneStallMinutes: v62ExitAdvicePolicy.failedThesisZoneStallMinutes,
    failedThesisZoneStallMaxNetBps: v62ExitAdvicePolicy.failedThesisZoneStallMaxNetBps,
    failedThesisStallMinMinutes: v62ExitAdvicePolicy.failedThesisStallMinMinutes,
    failedThesisStallMaxNetBps: v62ExitAdvicePolicy.failedThesisStallMaxNetBps,
    winnerZoneMinNetBps: v62ExitAdvicePolicy.winnerZoneMinNetBps,
    winnerZoneMinGivebackBps: v62ExitAdvicePolicy.winnerZoneMinGivebackBps,
    winnerZoneMinBarGivebackBps: v62ExitAdvicePolicy.winnerZoneMinBarGivebackBps,
    winnerZoneMinGivebackShare: v62ExitAdvicePolicy.winnerZoneMinGivebackShare,
    winnerReversalMinPeakNetBps: v62ExitAdvicePolicy.winnerReversalMinPeakNetBps,
    winnerReversalMinNetBpsExclusive: v62ExitAdvicePolicy.winnerReversalMinNetBpsExclusive,
    winnerReversalMaxNetBps: v62ExitAdvicePolicy.winnerReversalMaxNetBps,
    winnerReversalMaxSpreadBps: v62ExitAdvicePolicy.winnerReversalMaxSpreadBps,
    winnerReversalMinBarGivebackBps: v62ExitAdvicePolicy.winnerReversalMinBarGivebackBps,
    protectWinnerMinPostFillBars: v62ExitAdvicePolicy.protectWinnerMinPostFillBars,
    protectWinnerMinMinutes: v62ExitAdvicePolicy.protectWinnerMinMinutes,
  },
  questions: {
    LONG: buildV62ExitAdviceQuestions('LONG'),
    SHORT: buildV62ExitAdviceQuestions('SHORT'),
  },
})
if (Result.isFailure(v62PolicyHashResult)) {
  throw new Error('Failed to compute canonical v62 Jev exit advice policy hash')
}
export const v62ExitAdvicePolicyHash: string = v62PolicyHashResult.success
