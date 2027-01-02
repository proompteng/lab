import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { jevModel } from './contract'
import {
  lintSingleStageQuestions,
  type SingleStageJaggednessLintIssue,
  type SingleStageQuestion,
} from './single-stage-kernel'

export const JEV_EXIT_ADVICE_MIN_ELAPSED_MINUTES = 5
export const JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES = Object.freeze([5, 10, 15] as const)
export const JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION = 12
export const JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS = 120_000
export const JEV_EXIT_ADVICE_MAX_SPREAD_BPS = 35

export const computeExitSpreadBps = (bid: number, ask: number): number => {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) return Number.POSITIVE_INFINITY
  const mid = 0.5 * (bid + ask)
  return mid > 0 ? ((ask - bid) / mid) * 10_000 : Number.POSITIVE_INFINITY
}

export const isExitAdviceSpreadWithinCap = (quote: { readonly bidPrice: number; readonly askPrice: number }): boolean =>
  computeExitSpreadBps(quote.bidPrice, quote.askPrice) <= JEV_EXIT_ADVICE_MAX_SPREAD_BPS
export const JEV_EXIT_ADVICE_MIN_POST_FILL_BARS = 3
export const JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS = 500
export const JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS = 5_500
export const JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS = 30_000
export const JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS = 2_000
export const JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION = 'bayn.jev-exit-advice-state.v2' as const
export const JEV_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION = 'bayn.jev-exit-advice.v1' as const
export const JEV_EXIT_ADVICE_CHART_ASSET_PREFIX = 'bayn_chart_image_' as const
export const JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN = /^bayn_chart_image_[0-9a-f]{64}$/

export const JEV_EXIT_ADVICE_QUESTION_NAMES = Object.freeze({
  evidenceIdentifiable: 'exit_evidence_identifiable',
  trajectoryRegime: 'exit_trajectory_regime',
  thesisIntact: 'exit_thesis_intact',
  adverseReversalConfirmed: 'exit_adverse_reversal_confirmed',
  continuationLikely: 'exit_continuation_likely',
  participationQuality: 'exit_participation_quality',
  winnerExhaustion: 'exit_winner_exhaustion',
} as const)

export const JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [JEV_EXIT_ADVICE_QUESTION_NAMES.trajectoryRegime]: JEV_EXIT_ADVICE_QUESTION_NAMES.evidenceIdentifiable,
})

export const jevExitAdvicePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-exit-advice-policy.v2' as const,
  model: jevModel,
  stateSchemaVersion: JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  minElapsedMinutes: JEV_EXIT_ADVICE_MIN_ELAPSED_MINUTES,
  cooldownScheduleMinutes: JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES,
  maxEvaluationsPerPosition: JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  minRemainingHoldMs: JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  maxSpreadBps: JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  minPostFillBars: JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  evidenceIdentifiableAtLeastMicros: 700_000n,
  sustainedWinnerPeakMinNetBps: 30,
  failedThesisZoneMaxNetBps: -10,
  failedThesisZoneStallMinutes: 15,
  failedThesisZoneStallMaxNetBps: 0,
  winnerZoneMinNetBps: 6,
  winnerZoneMinGivebackBps: 15,
  winnerZoneMinBarGivebackBps: 10,
  winnerZoneMinGivebackShare: 0.35,
  failedThesisMaxThesisIntactMicros: 300_000n,
  failedThesisMaxContinuationMicros: 350_000n,
  failedThesisMinAdverseConfirmedMicros: 700_000n,
  failedThesisMinAdverseProbMicros: 500_000n,
  failedThesisMaxFavorableOrPullbackProbMicros: 300_000n,
  failedThesisStallMinMinutes: 15,
  failedThesisStallMaxNetBps: -15,
  failedThesisStallMinAdverseOrStalledProbMicros: 700_000n,
  failedThesisStallMaxFavorableProbMicros: 200_000n,
  failedThesisStallMaxParticipationMicros: 350_000n,
  protectWinnerMinPostFillBars: 5,
  protectWinnerMinMinutes: 10,
  protectWinnerMinNetBps: 6,
  protectWinnerMinGivebackBps: 15,
  protectWinnerMinBarGivebackBps: 10,
  protectWinnerMinGivebackShare: 0.35,
  protectWinnerMaxOrderlyPullbackProbMicros: 250_000n,
  protectWinnerMaxFavorableProbMicros: 200_000n,
  protectWinnerMaxContinuationMicros: 300_000n,
  protectWinnerMinAdverseConfirmedMicros: 700_000n,
  protectWinnerMinAdverseProbMicros: 550_000n,
  protectWinnerMinExhaustionMicros: 700_000n,
  protectWinnerMaxThesisIntactMicros: 350_000n,
  protectWinnerMaxParticipationMicros: 400_000n,
  protectWinnerMinAdverseOrStalledProbMicros: 650_000n,
})

const freezeDeep = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
  }
  return value
}

const buildQuestionsUncached = (side: 'LONG' | 'SHORT'): Record<string, SingleStageQuestion> => {
  const position = '`position`'
  const tape = '`tape`'
  const technical = '`technical`'
  const market = '`market`'
  const chart = '`chart`'
  const dirWord = side === 'LONG' ? 'upward long' : 'downward short'
  const favorable = side === 'LONG' ? 'upward' : 'downward'
  const adverse = side === 'LONG' ? 'downward' : 'upward'

  return {
    [JEV_EXIT_ADVICE_QUESTION_NAMES.evidenceIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Does ${position} with ${tape} provide enough clear causal evidence to judge this open ${dirWord} trade?`,
        inspect: [position, tape, technical, market],
        focus:
          'Check minute bar coverage, spread, depth, trailing print confirmation, peer coverage, treating unavailable optional feeds as unknown.',
      },
      criteria: {
        true: 'Completed post-fill movement, quote quality, and participation fields give a clear coherent picture',
        false: 'Evidence is predominantly unavailable, shallow, contradictory, or distorted by wide thin quotes',
      },
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.trajectoryRegime]: {
      type: 'choice',
      instructions: {
        question: `Which trajectory regime best characterizes the open ${dirWord} trade shown in ${position}?`,
        inspect: [position, tape, technical, chart],
        focus:
          'Use directional bar path, volatility regime, trend alignment, subminute trend confirmation to distinguish calm pullbacks from forceful reversals.',
      },
      criteria: {
        favorable_continuation: {
          what: `Active ${favorable} progress holding near favorable levels with confirming momentum`,
          not_for: `Sustained ${adverse} rejection erasing prior gains on fading participation`,
          examples: [`Clean ${favorable} movement respecting favorable VWAP posture`],
        },
        orderly_pullback: {
          what: 'Shallow controlled retracement inside an intact favorable trend on light opposing pressure',
          not_for: 'Heavy multi-bar reversal breaking back through favorable structure',
          examples: ['Mild dip on calm volume holding well above entry thesis'],
        },
        stalled_drift: {
          what: 'Flat overlapping sideways movement losing momentum with weak participation',
          not_for: `Strong decisive ${favorable} breakout expanding cleanly in trade direction`,
          examples: ['Repeated choppy bars hovering flat with no follow-through'],
        },
        adverse_reversal: {
          what: `Forceful ${adverse} turn breaking thesis structure with confirming adverse pressure`,
          not_for: 'Single wide quote tick or brief calm pullback inside a winning trend',
          examples: [`Consecutive ${adverse} bars with adverse VWAP posture and reversing peers`],
        },
      },
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.thesisIntact]: {
      type: 'noul',
      instructions: {
        question: `Does the current evidence in ${position} keep the ${dirWord} entry thesis intact?`,
        inspect: [position, technical, market, chart],
        focus:
          'Use trend alignment, VWAP posture, peer group leadership, benchmark regime, benchmark VWAP alignment, treating warming readings as unknown.',
      },
      criteria: {
        true: `Trade retains favorable structure, intact ${favorable} bias, and constructive alignment`,
        false: `Trade has lost its ${favorable} structure, shows failed follow-through, and invalidates the entry premise`,
      },
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.adverseReversalConfirmed]: {
      type: 'noul',
      instructions: {
        question: `Is a real ${adverse} reversal confirmed across the current tape in ${tape}?`,
        inspect: [tape, technical, market, chart],
        focus:
          'Require corroborating adverse bar path, opposing order flow, trailing print confirmation, peer reversal, cross-venue agreement, discounting unconfirmed wide thin quotes.',
      },
      criteria: {
        true: `Multiple confirming signs show forceful ${adverse} control with deteriorating participation`,
        false: 'Price shows only minor noise, a wide quote artifact, or an ordinary shallow retracement',
      },
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.continuationLikely]: {
      type: 'noul',
      instructions: {
        question: `Is meaningful ${favorable} continuation likely from the current state in ${position}?`,
        inspect: [position, tape, technical, market],
        focus:
          'Use trend alignment, short-window VWAP posture, subminute trend, sampled order flow, peer confirmation, treating unavailable readings as unknown.',
      },
      criteria: {
        true: `Intact ${favorable} momentum, steady participation, and supportive context favor further gains`,
        false: `Exhausted or broken ${favorable} momentum leaves little constructive follow-through`,
      },
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.participationQuality]: {
      type: 'score',
      instructions: {
        question: `How supportive is current market participation in ${tape} for continuing the ${dirWord} trade?`,
        inspect: [tape, technical, market],
        focus:
          'Use volume participation, spread condition, executable depth, quote depth balance, end-depth balance with its cadence, sampled flow coverage, trailing print activity.',
      },
      criteria: [
        {
          what: 'Broken thin adverse participation with heavy opposing prints',
          examples: ['Dry erratic tape with adverse print alignment and reversing peers'],
        },
        {
          what: 'Weak fading participation failing to defend the position',
          examples: ['Light volume drifting sideways with widening spreads'],
        },
        {
          what: 'Mixed neutral participation offering no decisive confirmation',
          examples: ['Normal volume with balanced prints and flat momentum'],
        },
        {
          what: 'Steady supportive participation matching the trade direction',
          examples: ['Normal to elevated volume with favorable alignment and tight spread'],
        },
        {
          what: 'Strong institutional participation accelerating in the trade direction',
          examples: ['Surging volume, tight spread, deep book, and confirming peers'],
        },
      ],
    },
    [JEV_EXIT_ADVICE_QUESTION_NAMES.winnerExhaustion]: {
      type: 'noul',
      instructions: {
        question: `Does this sustained winning move in ${position} show clear exhaustion risk?`,
        inspect: [position, tape, technical, chart],
        focus:
          'Use oscillator stretch, subminute oscillator posture, range location, giveback posture, fading participation, treating warming readings as unknown.',
      },
      criteria: {
        true: `Substantial favorable move is stalling with meaningful giveback and fading ${favorable} pressure`,
        false: `Move remains healthy with shallow pullback, or the trade never reached sustained winner status`,
      },
    },
  }
}

const memoizedQuestions = new Map<'LONG' | 'SHORT', Record<string, SingleStageQuestion>>()
export const buildJevExitAdviceQuestions = (side: 'LONG' | 'SHORT'): Record<string, SingleStageQuestion> => {
  const existing = memoizedQuestions.get(side)
  if (existing !== undefined) return existing
  const built = buildQuestionsUncached(side)
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    built,
    {
      maxQuestions: 16,
      boxForbiddenDetail: 'exit advice forbids Box questions',
      choiceCompanionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(
      `Static exit advice question template failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
    )
  }
  const frozen = freezeDeep(built)
  memoizedQuestions.set(side, frozen)
  return frozen
}

const policyHashResult = canonicalHashV1Result({
  schemaVersion: jevExitAdvicePolicy.schemaVersion,
  model: jevExitAdvicePolicy.model,
  stateSchemaVersion: jevExitAdvicePolicy.stateSchemaVersion,
  minElapsedMinutes: jevExitAdvicePolicy.minElapsedMinutes,
  cooldownScheduleMinutes: [...jevExitAdvicePolicy.cooldownScheduleMinutes],
  maxEvaluationsPerPosition: jevExitAdvicePolicy.maxEvaluationsPerPosition,
  minRemainingHoldMs: jevExitAdvicePolicy.minRemainingHoldMs,
  maxSpreadBps: jevExitAdvicePolicy.maxSpreadBps,
  minPostFillBars: jevExitAdvicePolicy.minPostFillBars,
  thresholds: {
    evidenceIdentifiableAtLeastMicros: jevExitAdvicePolicy.evidenceIdentifiableAtLeastMicros.toString(),
    sustainedWinnerPeakMinNetBps: jevExitAdvicePolicy.sustainedWinnerPeakMinNetBps,
    failedThesisZoneMaxNetBps: jevExitAdvicePolicy.failedThesisZoneMaxNetBps,
    failedThesisZoneStallMinutes: jevExitAdvicePolicy.failedThesisZoneStallMinutes,
    failedThesisZoneStallMaxNetBps: jevExitAdvicePolicy.failedThesisZoneStallMaxNetBps,
    winnerZoneMinNetBps: jevExitAdvicePolicy.winnerZoneMinNetBps,
    winnerZoneMinGivebackBps: jevExitAdvicePolicy.winnerZoneMinGivebackBps,
    winnerZoneMinBarGivebackBps: jevExitAdvicePolicy.winnerZoneMinBarGivebackBps,
    winnerZoneMinGivebackShare: jevExitAdvicePolicy.winnerZoneMinGivebackShare,
    failedThesisMaxThesisIntactMicros: jevExitAdvicePolicy.failedThesisMaxThesisIntactMicros.toString(),
    failedThesisMaxContinuationMicros: jevExitAdvicePolicy.failedThesisMaxContinuationMicros.toString(),
    failedThesisMinAdverseConfirmedMicros: jevExitAdvicePolicy.failedThesisMinAdverseConfirmedMicros.toString(),
    failedThesisMinAdverseProbMicros: jevExitAdvicePolicy.failedThesisMinAdverseProbMicros.toString(),
    failedThesisMaxFavorableOrPullbackProbMicros:
      jevExitAdvicePolicy.failedThesisMaxFavorableOrPullbackProbMicros.toString(),
    failedThesisStallMinMinutes: jevExitAdvicePolicy.failedThesisStallMinMinutes,
    failedThesisStallMaxNetBps: jevExitAdvicePolicy.failedThesisStallMaxNetBps,
    failedThesisStallMinAdverseOrStalledProbMicros:
      jevExitAdvicePolicy.failedThesisStallMinAdverseOrStalledProbMicros.toString(),
    failedThesisStallMaxFavorableProbMicros: jevExitAdvicePolicy.failedThesisStallMaxFavorableProbMicros.toString(),
    failedThesisStallMaxParticipationMicros: jevExitAdvicePolicy.failedThesisStallMaxParticipationMicros.toString(),
    protectWinnerMinPostFillBars: jevExitAdvicePolicy.protectWinnerMinPostFillBars,
    protectWinnerMinMinutes: jevExitAdvicePolicy.protectWinnerMinMinutes,
    protectWinnerMinNetBps: jevExitAdvicePolicy.protectWinnerMinNetBps,
    protectWinnerMinGivebackBps: jevExitAdvicePolicy.protectWinnerMinGivebackBps,
    protectWinnerMinBarGivebackBps: jevExitAdvicePolicy.protectWinnerMinBarGivebackBps,
    protectWinnerMinGivebackShare: jevExitAdvicePolicy.protectWinnerMinGivebackShare,
    protectWinnerMaxOrderlyPullbackProbMicros: jevExitAdvicePolicy.protectWinnerMaxOrderlyPullbackProbMicros.toString(),
    protectWinnerMaxFavorableProbMicros: jevExitAdvicePolicy.protectWinnerMaxFavorableProbMicros.toString(),
    protectWinnerMaxContinuationMicros: jevExitAdvicePolicy.protectWinnerMaxContinuationMicros.toString(),
    protectWinnerMinAdverseConfirmedMicros: jevExitAdvicePolicy.protectWinnerMinAdverseConfirmedMicros.toString(),
    protectWinnerMinAdverseProbMicros: jevExitAdvicePolicy.protectWinnerMinAdverseProbMicros.toString(),
    protectWinnerMinExhaustionMicros: jevExitAdvicePolicy.protectWinnerMinExhaustionMicros.toString(),
    protectWinnerMaxThesisIntactMicros: jevExitAdvicePolicy.protectWinnerMaxThesisIntactMicros.toString(),
    protectWinnerMaxParticipationMicros: jevExitAdvicePolicy.protectWinnerMaxParticipationMicros.toString(),
    protectWinnerMinAdverseOrStalledProbMicros:
      jevExitAdvicePolicy.protectWinnerMinAdverseOrStalledProbMicros.toString(),
  },
  questions: {
    LONG: buildJevExitAdviceQuestions('LONG'),
    SHORT: buildJevExitAdviceQuestions('SHORT'),
  },
})
if (Result.isFailure(policyHashResult)) {
  throw new Error('Failed to compute canonical Jev exit advice policy hash')
}
export const jevExitAdvicePolicyHash: string = policyHashResult.success
