import { Result } from 'effect'

import { canonicalHashV1Result } from '../../../hash'
import { freezeEvidence } from '../../../immutable-evidence'
import {
  JevContractError,
  isVerifiedJevResponse,
  jevModel,
  prepareJevRequest,
  type JevRequest,
  type JevResponse,
} from '../../contract'
import { JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION } from '../../exit-advice-policy'
import {
  checkSingleStageStateValue,
  decodeSingleStageJevResponse,
  lintSingleStageQuestions,
  roundUnitToMicros,
  shrinkScoreToMicros,
  type SingleStageJaggednessLintIssue,
  type SingleStageJevResponse,
  type SingleStageQuestion,
} from '../../single-stage-kernel'
import type { JevRule, ReviewedQuestions, VerifiedAnswer } from '../types'
import type { OpeningRangeBreakoutParameters, OpeningRangeEntryFacts, OpeningRangeManagementFacts } from './breakout'

export const ORB_ENTRY_QUESTION_NAMES = Object.freeze({
  evidenceIdentifiable: 'orb_evidence_identifiable',
  breakoutStructure: 'orb_breakout_structure',
  directionalConviction: 'orb_directional_conviction',
  falseBreakoutRisk: 'orb_false_breakout_risk',
} as const)

export const ORB_ENTRY_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable,
})

export const ORB_EXIT_QUESTION_NAMES = Object.freeze({
  evidenceIdentifiable: 'orb_exit_evidence_identifiable',
  reentryPosture: 'orb_reentry_posture',
  rangeFailureConfirmed: 'orb_range_failure_confirmed',
} as const)

export const ORB_EXIT_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [ORB_EXIT_QUESTION_NAMES.reentryPosture]: ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable,
})

export type OpeningRangeJevState = Readonly<Record<string, unknown>>

export interface BuiltOpeningRangeJevRequest {
  readonly state: OpeningRangeJevState
  readonly request: JevRequest
  readonly requestHash: string
  readonly body: string
}

export type OpeningRangeEntryJudgment =
  | {
      readonly decision: 'APPROVE'
      readonly reason: 'JEV_APPROVED'
      readonly identifiableMicros: string
      readonly convictionMicros: string
      readonly structureProbMicros: string
      readonly falseBreakoutMicros: string
      readonly requestHash: string
      readonly responseHash: string
    }
  | {
      readonly decision: 'ABSTAIN'
      readonly reason:
        | 'JEV_LOW_IDENTIFIABILITY'
        | 'JEV_UNFAVORABLE_STRUCTURE'
        | 'JEV_LOW_CONVICTION'
        | 'JEV_FALSE_BREAKOUT_RISK'
        | 'UNVERIFIED_ANSWER'
        | 'REQUEST_HASH_MISMATCH'
        | 'INVALID_RESPONSE'
      readonly detail: string
      readonly requestHash: string
      readonly responseHash: string
    }

export type OpeningRangeExitJudgment =
  | {
      readonly decision: 'EXIT'
      readonly reason: 'JEV_RANGE_FAILURE_EXIT'
      readonly identifiableMicros: string
      readonly failureConfirmedMicros: string
      readonly failedBreakoutProbMicros: string
      readonly requestHash: string
      readonly responseHash: string
    }
  | {
      readonly decision: 'HOLD'
      readonly reason:
        | 'JEV_LOW_IDENTIFIABILITY_HOLD'
        | 'JEV_RETEST_HOLD'
        | 'JEV_LOW_FAILURE_CONVICTION_HOLD'
        | 'UNVERIFIED_ANSWER'
        | 'REQUEST_HASH_MISMATCH'
        | 'INVALID_RESPONSE'
      readonly detail: string
      readonly requestHash: string
      readonly responseHash: string
    }

const assertLintClean = (
  label: string,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  choiceCompanionNouls: Readonly<Record<string, string>>,
): Readonly<Record<string, SingleStageQuestion>> => {
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    questions,
    { maxQuestions: 16, boxForbiddenDetail: `${label} forbids Box questions`, choiceCompanionNouls },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(
      `${label} failed jaggedness lint: ${issues.map((issue) => `${issue.code}@${issue.path}: ${issue.detail}`).join(', ')}`,
    )
  }
  return freezeEvidence(questions)
}

export const OPENING_RANGE_ENTRY_QUESTIONS = assertLintClean(
  'opening-range-breakout entry questions',
  {
    [ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]: {
      type: 'noul',
      instructions: {
        question: 'Is the opening range breakout evidence identifiable from the supplied state?',
        inspect: ['symbol_token', 'direction', 'extension_bucket', 'range_width_bucket'],
        focus: 'Check state completeness for breakout conviction.',
      },
      criteria: {
        true: 'Breakout posture shows coherent directional evidence suitable for grading',
        false: 'Breakout posture appears ambiguous with conflicting tape cues',
      },
    },
    [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: {
      type: 'choice',
      instructions: {
        question: 'Which structural class best fits this opening range breakout?',
        inspect: ['direction', 'extension_bucket', 'volume_bucket', 'spread_condition'],
        focus: 'Classify breakout quality from the semantic state fields.',
      },
      criteria: {
        clean_expansion: {
          what: 'Strong directional push supported by firm volume with tight spread',
          not_for: 'Thin tape drift or stretched whipsaw move',
          examples: ['Elevated volume paired with tight spread on moderate extension'],
        },
        orderly_followthrough: {
          what: 'Steady breakout progress supported by normal participation',
          not_for: 'Explosive spike or erratic rejection pattern',
          examples: ['Normal volume with measured extension outside the range'],
        },
        choppy_rejection: {
          what: 'Weak followthrough showing thin volume with wide spread friction',
          not_for: 'Firm institutional expansion',
          examples: ['Low volume with wide spread near the range boundary'],
        },
        exhausted_extension: {
          what: 'Stretched extension far outside the range risking sharp snapback',
          not_for: 'Fresh controlled breakout near the boundary',
          examples: ['Large extension on wide spread during repeat session entry'],
        },
      },
    },
    [ORB_ENTRY_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      instructions: {
        question: 'What conviction level does this opening range breakout merit?',
        inspect: ['extension_bucket', 'volume_bucket', 'spread_condition', 'session_window'],
        focus: 'Grade conviction along the five defined levels.',
      },
      criteria: [
        {
          what: 'Very weak conviction with severe friction against entry',
          examples: ['Low volume with wide spread on stretched move'],
        },
        {
          what: 'Weak conviction with limited participation support',
          examples: ['Low volume with normal spread during midday drift'],
        },
        {
          what: 'Neutral conviction lacking strong confirmation',
          examples: ['Normal volume with moderate spread'],
        },
        {
          what: 'Firm conviction backed by orderly participation',
          examples: ['Normal volume with tight spread during opening breakout'],
        },
        {
          what: 'High conviction backed by strong volume with tight execution',
          examples: ['Elevated volume with tight spread on measured extension'],
        },
      ],
    },
    [ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]: {
      type: 'noul',
      instructions: {
        question: 'Does this opening range breakout carry elevated false breakout risk?',
        inspect: ['extension_bucket', 'volume_bucket', 'spread_condition', 'reentry_state'],
        focus: 'Flag trap risk using execution friction with participation clues.',
      },
      criteria: {
        true: 'Weak participation with stretched extension or friction indicates trap risk',
        false: 'Firm volume with tight spread supports genuine breakout continuation',
      },
    },
  },
  ORB_ENTRY_CHOICE_COMPANION_NOULS,
)

export const OPENING_RANGE_EXIT_QUESTIONS = assertLintClean(
  'opening-range-breakout exit questions',
  {
    [ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable]: {
      type: 'noul',
      instructions: {
        question: 'Is the range reentry evidence identifiable from the supplied state?',
        inspect: ['range_posture', 'depth_bucket', 'unrealized_posture', 'spread_condition'],
        focus: 'Verify the reentry state is coherent enough to judge.',
      },
      criteria: {
        true: 'Reentry posture shows clear structural evidence inside the frozen range',
        false: 'Reentry posture lacks coherent signal due to wide friction',
      },
    },
    [ORB_EXIT_QUESTION_NAMES.reentryPosture]: {
      type: 'choice',
      instructions: {
        question: 'Which reentry class best fits this return into the frozen range?',
        inspect: ['range_posture', 'depth_bucket', 'unrealized_posture', 'hold_stage'],
        focus: 'Distinguish genuine failure from a shallow retest.',
      },
      criteria: {
        failed_breakout: {
          what: 'Deep move back into the range or through the opposite boundary with adverse posture',
          not_for: 'Brief shallow probe near the breakout boundary',
          examples: ['Deep opposite half or beyond opposite edge with adverse posture'],
        },
        shallow_retest: {
          what: 'Modest pullback near the breakout edge while preserving flat or favorable posture',
          not_for: 'Decisive breakdown deep into the opposite half',
          examples: ['Shallow edge return during early hold stage with tight spread'],
        },
        stalled_inside_band: {
          what: 'Mid band stagnation losing momentum without clean recovery',
          not_for: 'Immediate shallow retest holding the boundary',
          examples: ['Mid band return during late hold stage with flat posture'],
        },
      },
    },
    [ORB_EXIT_QUESTION_NAMES.rangeFailureConfirmed]: {
      type: 'noul',
      instructions: {
        question: 'Does the return into the frozen range confirm a failed breakout thesis?',
        inspect: ['range_posture', 'depth_bucket', 'unrealized_posture', 'hold_stage'],
        focus: 'Assess thesis failure strictly from the frozen range state.',
      },
      criteria: {
        true: 'Price penetrated deeply inside the frozen range with adverse posture confirming failure',
        false: 'Price shows only a shallow boundary retest keeping the breakout thesis alive',
      },
    },
  },
  ORB_EXIT_CHOICE_COMPANION_NOULS,
)

const ENTRY_REVIEWED_QUESTIONS: ReviewedQuestions = freezeEvidence({
  questionSetId: 'bayn.orb-entry-questions.v1',
  questionNames: Object.values(ORB_ENTRY_QUESTION_NAMES),
})

const EXIT_REVIEWED_QUESTIONS: ReviewedQuestions = freezeEvidence({
  questionSetId: 'bayn.orb-exit-questions.v1',
  questionNames: Object.values(ORB_EXIT_QUESTION_NAMES),
})

const sanitizeSymbol = (symbol: string): string => symbol.replaceAll(/[^A-Za-z_]/g, '').toLowerCase() || 'equity'

export const presentOpeningRangeEntryFacts = (facts: OpeningRangeEntryFacts): OpeningRangeJevState =>
  freezeEvidence({
    symbol_token: sanitizeSymbol(facts.symbol),
    direction: facts.direction === 'LONG' ? 'long_breakout' : 'short_breakout',
    extension_bucket:
      facts.extensionBeyondRangeBps < 10
        ? 'tight_boundary'
        : facts.extensionBeyondRangeBps <= 35
          ? 'moderate_extension'
          : 'stretched_extension',
    range_width_bucket:
      facts.rangeWidthBps < 30 ? 'narrow_range' : facts.rangeWidthBps <= 120 ? 'normal_range' : 'wide_range',
    spread_condition: facts.spreadBps <= 5 ? 'tight_spread' : facts.spreadBps <= 15 ? 'normal_spread' : 'wide_spread',
    volume_bucket:
      facts.volumeRatioBucket === 'LOW'
        ? 'low_volume'
        : facts.volumeRatioBucket === 'ELEVATED'
          ? 'elevated_volume'
          : 'normal_volume',
    session_window:
      facts.sessionWindowBucket === 'OPENING_BREAKOUT'
        ? 'opening_breakout_window'
        : facts.sessionWindowBucket === 'LATE_SESSION'
          ? 'late_session_window'
          : 'midday_window',
    reentry_state: facts.priorClosedRoundTrips > 0 ? 'repeat_session_entry' : 'fresh_session_entry',
  })

export const presentOpeningRangeManagementFacts = (facts: OpeningRangeManagementFacts): OpeningRangeJevState =>
  freezeEvidence({
    schemaVersion: JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
    symbol: facts.symbol,
    task: freezeEvidence({ decisionPurpose: 'MANAGE' as const }),
    chart: 'UNAVAILABLE' as const,
    symbol_token: sanitizeSymbol(facts.symbol),
    direction: facts.direction === 'LONG' ? 'long_breakout' : 'short_breakout',
    range_posture: facts.rangePosture === 'RETURNED_INSIDE_RANGE' ? 'returned_inside_range' : 'broken_through_range',
    depth_bucket: facts.depthInsideRangeBucket.toLowerCase(),
    unrealized_posture: `${facts.unrealizedPosture.toLowerCase()}_posture`,
    spread_condition: `${facts.spreadCondition.toLowerCase()}_spread`,
    hold_stage: `${facts.holdStage.toLowerCase()}_hold`,
  })

const buildOpeningRangeJevRequest = (
  state: OpeningRangeJevState,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  label: string,
): Result.Result<BuiltOpeningRangeJevRequest, JevContractError> => {
  const stateIssues: SingleStageJaggednessLintIssue[] = []
  checkSingleStageStateValue(state, '$.state', stateIssues, new Set<string>())
  if (stateIssues.length > 0) {
    return Result.fail(
      new JevContractError({
        message: `${label} state failed jaggedness lint: ${stateIssues.map((issue) => `${issue.code}@${issue.path}: ${issue.detail}`).join(', ')}`,
      }),
    )
  }
  const prepared = prepareJevRequest({ model: jevModel, state, questions })
  if (Result.isFailure(prepared)) return Result.fail(prepared.failure)
  return Result.succeed(
    freezeEvidence({
      state,
      request: prepared.success.request,
      requestHash: prepared.success.requestHash,
      body: prepared.success.body,
    }),
  )
}

type VerifyFailure = {
  readonly reason: 'UNVERIFIED_ANSWER' | 'REQUEST_HASH_MISMATCH' | 'INVALID_RESPONSE'
  readonly detail: string
}

const verifyAndDecode = (
  answer: VerifiedAnswer<JevRequest, unknown>,
  state: OpeningRangeJevState,
  questions: Readonly<Record<string, SingleStageQuestion>>,
  label: string,
): Result.Result<
  {
    readonly decoded: SingleStageJevResponse
    readonly requestHash: string
    readonly responseHash: string
  },
  VerifyFailure
> => {
  const expected = buildOpeningRangeJevRequest(state, questions, label)
  if (Result.isFailure(expected)) {
    return Result.fail({ reason: 'INVALID_RESPONSE' as const, detail: expected.failure.message })
  }
  const preparedAnswerRequest = prepareJevRequest(answer.request)
  if (Result.isFailure(preparedAnswerRequest)) {
    return Result.fail({
      reason: 'INVALID_RESPONSE' as const,
      detail: `${label} supplied request violates Jev contract: ${preparedAnswerRequest.failure.message}`,
    })
  }
  if (
    preparedAnswerRequest.success.requestHash !== expected.success.requestHash ||
    (answer.requestHash !== undefined && answer.requestHash !== expected.success.requestHash)
  ) {
    return Result.fail({
      reason: 'REQUEST_HASH_MISMATCH' as const,
      detail: `${label} requestHash does not match canonical request for these facts`,
    })
  }
  const computedResponseHash = canonicalHashV1Result(answer.response)
  if (Result.isFailure(computedResponseHash)) {
    return Result.fail({
      reason: 'INVALID_RESPONSE' as const,
      detail: `${label} response could not be canonically hashed`,
    })
  }
  if (answer.responseHash !== undefined && answer.responseHash !== computedResponseHash.success) {
    return Result.fail({
      reason: 'UNVERIFIED_ANSWER' as const,
      detail: `${label} responseHash does not match canonical hash of the supplied response`,
    })
  }
  if (!isVerifiedJevResponse(expected.success.requestHash, computedResponseHash.success, answer.response)) {
    return Result.fail({
      reason: 'UNVERIFIED_ANSWER' as const,
      detail: `${label} answer did not originate from an authenticated Jev dispatcher`,
    })
  }
  const decoded = decodeSingleStageJevResponse({ model: jevModel, questions }, answer.response as JevResponse, label)
  if (Result.isFailure(decoded)) {
    return Result.fail({ reason: 'INVALID_RESPONSE' as const, detail: decoded.failure.message })
  }
  return Result.succeed({
    decoded: decoded.success,
    requestHash: expected.success.requestHash,
    responseHash: computedResponseHash.success,
  })
}

export type OpeningRangeEntryJevRule = JevRule<
  OpeningRangeEntryFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeEntryFacts,
  OpeningRangeEntryJudgment,
  JevRequest
>

export type OpeningRangeExitJevRule = JevRule<
  OpeningRangeManagementFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeManagementFacts,
  OpeningRangeExitJudgment,
  JevRequest
>

export const createOpeningRangeEntryRule = (
  params: Pick<
    OpeningRangeBreakoutParameters,
    | 'minEntryIdentifiableMicros'
    | 'minEntryConvictionMicros'
    | 'minEntryStructureProbMicros'
    | 'maxEntryFalseBreakoutMicros'
  >,
): OpeningRangeEntryJevRule => {
  const minIdentifiable = BigInt(params.minEntryIdentifiableMicros)
  const minConviction = BigInt(params.minEntryConvictionMicros)
  const minStructureProb = BigInt(params.minEntryStructureProbMicros)
  const maxFalseBreakout = BigInt(params.maxEntryFalseBreakoutMicros)

  return freezeEvidence({
    questions: ENTRY_REVIEWED_QUESTIONS,
    present: (facts: OpeningRangeEntryFacts) =>
      buildOpeningRangeJevRequest(presentOpeningRangeEntryFacts(facts), OPENING_RANGE_ENTRY_QUESTIONS, 'ORB entry'),
    interpret: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeEntryFacts,
    ): OpeningRangeEntryJudgment => {
      const verified = verifyAndDecode(
        answer,
        presentOpeningRangeEntryFacts(facts),
        OPENING_RANGE_ENTRY_QUESTIONS,
        'ORB entry',
      )
      if (Result.isFailure(verified)) {
        return {
          decision: 'ABSTAIN',
          reason: verified.failure.reason,
          detail: verified.failure.detail,
          requestHash: answer.requestHash ?? '',
          responseHash: answer.responseHash ?? '',
        }
      }
      const { decoded, requestHash, responseHash } = verified.success
      const identifiable = decoded.answers[ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]
      const structure = decoded.answers[ORB_ENTRY_QUESTION_NAMES.breakoutStructure]
      const conviction = decoded.answers[ORB_ENTRY_QUESTION_NAMES.directionalConviction]
      const falseBreakout = decoded.answers[ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]
      if (
        identifiable?.type !== 'noul' ||
        structure?.type !== 'choice' ||
        conviction?.type !== 'score' ||
        falseBreakout?.type !== 'noul'
      ) {
        return {
          decision: 'ABSTAIN',
          reason: 'INVALID_RESPONSE',
          detail: 'ORB entry response missing expected answer types',
          requestHash,
          responseHash,
        }
      }
      const identifiableMicros = roundUnitToMicros(identifiable.noul)
      const convictionMicros = shrinkScoreToMicros(conviction.score, conviction.confidence)
      const structureProbMicros = roundUnitToMicros(
        (structure.probabilities['clean_expansion'] ?? 0) + (structure.probabilities['orderly_followthrough'] ?? 0),
      )
      const falseBreakoutMicros = roundUnitToMicros(falseBreakout.noul)

      if (identifiableMicros < minIdentifiable) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_LOW_IDENTIFIABILITY',
          detail: `Evidence identifiability ${identifiableMicros} < ${minIdentifiable}`,
          requestHash,
          responseHash,
        }
      }
      if (
        (structure.choice !== 'clean_expansion' && structure.choice !== 'orderly_followthrough') ||
        structureProbMicros < minStructureProb
      ) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_UNFAVORABLE_STRUCTURE',
          detail: `Breakout structure ${structure.choice} (${structureProbMicros}) below threshold`,
          requestHash,
          responseHash,
        }
      }
      if (convictionMicros < minConviction) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_LOW_CONVICTION',
          detail: `Directional conviction ${convictionMicros} < ${minConviction}`,
          requestHash,
          responseHash,
        }
      }
      if (falseBreakoutMicros > maxFalseBreakout) {
        return {
          decision: 'ABSTAIN',
          reason: 'JEV_FALSE_BREAKOUT_RISK',
          detail: `False breakout risk ${falseBreakoutMicros} > ${maxFalseBreakout}`,
          requestHash,
          responseHash,
        }
      }
      return {
        decision: 'APPROVE',
        reason: 'JEV_APPROVED',
        identifiableMicros: identifiableMicros.toString(),
        convictionMicros: convictionMicros.toString(),
        structureProbMicros: structureProbMicros.toString(),
        falseBreakoutMicros: falseBreakoutMicros.toString(),
        requestHash,
        responseHash,
      }
    },
  })
}

export const createOpeningRangeExitRule = (
  params: Pick<
    OpeningRangeBreakoutParameters,
    'minExitIdentifiableMicros' | 'minExitFailureConfirmedMicros' | 'minExitFailedBreakoutProbMicros'
  >,
): OpeningRangeExitJevRule => {
  const minIdentifiable = BigInt(params.minExitIdentifiableMicros)
  const minFailureConfirmed = BigInt(params.minExitFailureConfirmedMicros)
  const minFailedProb = BigInt(params.minExitFailedBreakoutProbMicros)

  return freezeEvidence({
    questions: EXIT_REVIEWED_QUESTIONS,
    present: (facts: OpeningRangeManagementFacts) =>
      buildOpeningRangeJevRequest(presentOpeningRangeManagementFacts(facts), OPENING_RANGE_EXIT_QUESTIONS, 'ORB exit'),
    interpret: (
      answer: VerifiedAnswer<JevRequest, unknown>,
      facts: OpeningRangeManagementFacts,
    ): OpeningRangeExitJudgment => {
      const verified = verifyAndDecode(
        answer,
        presentOpeningRangeManagementFacts(facts),
        OPENING_RANGE_EXIT_QUESTIONS,
        'ORB exit',
      )
      if (Result.isFailure(verified)) {
        return {
          decision: 'HOLD',
          reason: verified.failure.reason,
          detail: verified.failure.detail,
          requestHash: answer.requestHash ?? '',
          responseHash: answer.responseHash ?? '',
        }
      }
      const { decoded, requestHash, responseHash } = verified.success
      const identifiable = decoded.answers[ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable]
      const posture = decoded.answers[ORB_EXIT_QUESTION_NAMES.reentryPosture]
      const failureConfirmed = decoded.answers[ORB_EXIT_QUESTION_NAMES.rangeFailureConfirmed]
      if (identifiable?.type !== 'noul' || posture?.type !== 'choice' || failureConfirmed?.type !== 'noul') {
        return {
          decision: 'HOLD',
          reason: 'INVALID_RESPONSE',
          detail: 'ORB exit response missing expected answer types',
          requestHash,
          responseHash,
        }
      }
      const identifiableMicros = roundUnitToMicros(identifiable.noul)
      const failureConfirmedMicros = roundUnitToMicros(failureConfirmed.noul)
      const failedProbMicros = roundUnitToMicros(posture.probabilities['failed_breakout'] ?? 0)

      if (identifiableMicros < minIdentifiable) {
        return {
          decision: 'HOLD',
          reason: 'JEV_LOW_IDENTIFIABILITY_HOLD',
          detail: `Exit evidence identifiability ${identifiableMicros} < ${minIdentifiable}`,
          requestHash,
          responseHash,
        }
      }
      if (posture.choice !== 'failed_breakout' || failedProbMicros < minFailedProb) {
        return {
          decision: 'HOLD',
          reason: 'JEV_RETEST_HOLD',
          detail: `Reentry posture ${posture.choice} (${failedProbMicros}) does not confirm exit`,
          requestHash,
          responseHash,
        }
      }
      if (failureConfirmedMicros < minFailureConfirmed) {
        return {
          decision: 'HOLD',
          reason: 'JEV_LOW_FAILURE_CONVICTION_HOLD',
          detail: `Range failure confirmation ${failureConfirmedMicros} < ${minFailureConfirmed}`,
          requestHash,
          responseHash,
        }
      }
      return {
        decision: 'EXIT',
        reason: 'JEV_RANGE_FAILURE_EXIT',
        identifiableMicros: identifiableMicros.toString(),
        failureConfirmedMicros: failureConfirmedMicros.toString(),
        failedBreakoutProbMicros: failedProbMicros.toString(),
        requestHash,
        responseHash,
      }
    },
  })
}
