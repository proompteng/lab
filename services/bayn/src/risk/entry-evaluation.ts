import { Result, Schema, pipe } from 'effect'

import {
  Authority,
  IntentSchema,
  PositionSchema,
  ReferenceIntentSchema,
  RiskDecisionSchema,
  RiskInputSchema,
  RiskOutcome,
  executionIntentSchemaVersion,
} from '../execution/contracts'
import {
  legacyRiskDecisionSchemaVersion,
  legacyRiskEvaluationInputV2SchemaVersion,
  legacyRiskEvaluationInputV3SchemaVersion,
  legacyRiskInputSchemaVersion,
} from '../execution/legacy-wire'
import { canonicalHashV1Result } from '../hash'
import { strictParseOptions as StrictParseOptions } from '../schemas'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  deriveRiskExpiry,
  deriveRiskMetrics,
  parseRiskFacts,
  type DerivedRiskMetrics,
  type RiskFacts,
} from './exposure'
import { buildRiskGates } from './gates'
import {
  PolicySchema,
  bindRiskAuthorityFailure,
  canonicalizeRiskInputFailure,
  decodeRiskInputFailure,
  decodeRiskOutputFailure,
  type GateResult,
  type Policy,
  type Reason,
  type RiskEvaluationFailure,
} from './limits'
import {
  EvaluationSchema,
  StateSchema,
  positionBookIssues,
  type Evaluation,
  type RiskIntent,
  type State,
} from './schemas'

const RiskIntentSchema = Schema.Union([IntentSchema, ReferenceIntentSchema])
const ProposedPositionsSchema = Schema.Array(PositionSchema)
const decodeRiskIntentResult = Schema.decodeUnknownResult(RiskIntentSchema, StrictParseOptions)
const decodeRiskStateResult = Schema.decodeUnknownResult(StateSchema, StrictParseOptions)
const decodeRiskPolicyResult = Schema.decodeUnknownResult(PolicySchema, StrictParseOptions)
const decodeProposedPositionsResult = Schema.decodeUnknownResult(ProposedPositionsSchema, StrictParseOptions)
const decodeRiskInputResult = Schema.decodeUnknownResult(RiskInputSchema, StrictParseOptions)
const decodeRiskDecisionResult = Schema.decodeUnknownResult(RiskDecisionSchema, StrictParseOptions)
const decodeRiskEvaluationResult = Schema.decodeUnknownResult(EvaluationSchema, StrictParseOptions)

interface RiskBindingHashes {
  readonly policyHash: string
  readonly accountSnapshotHash: string
  readonly positionsHash: string
  readonly ordersHash: string
  readonly marketDataHash: string
  readonly inputHash: string
}

const deriveReconciledHash = (facts: RiskFacts): Result.Result<string, RiskEvaluationFailure> =>
  pipe(
    reconciledStateHash({
      account: facts.state.account,
      positions: facts.state.positions,
      positionsObservedAt: facts.state.positionsObservedAt,
      orders: facts.state.orders,
      ordersObservedAt: facts.state.ordersObservedAt,
      ...(facts.state.settledOrderTail === undefined ? {} : { settledOrderTail: facts.state.settledOrderTail }),
      accountingHash: facts.state.accountingHash,
    }),
    Result.mapError((cause) =>
      canonicalizeRiskInputFailure(
        'reconciliation',
        'validated reconciled broker state is not canonicalizable',
        { intentId: facts.intent.intentId },
        cause,
      ),
    ),
  )

const riskEvidenceHash = (facts: RiskFacts, value: unknown): Result.Result<string, RiskEvaluationFailure> =>
  pipe(
    canonicalHashV1Result(value),
    Result.mapError((cause) =>
      canonicalizeRiskInputFailure(
        'evidence',
        'validated risk input evidence is not canonicalizable',
        { intentId: facts.intent.intentId },
        cause,
      ),
    ),
  )

const deriveRiskBindingHashes = (facts: RiskFacts): Result.Result<RiskBindingHashes, RiskEvaluationFailure> => {
  const componentHashes = Result.all({
    policyHash: riskEvidenceHash(facts, facts.policy),
    accountSnapshotHash: riskEvidenceHash(facts, {
      account: facts.state.account,
      authority: facts.state.authority,
      authorityObservedAt: facts.state.authorityObservedAt,
      accountingHash: facts.state.accountingHash,
      brokerMode: facts.state.brokerMode,
      reconciliation: facts.state.reconciliation,
      dailyTradedNotionalMicros: facts.state.dailyTradedNotionalMicros,
      dayStartEquityMicros: facts.state.dayStartEquityMicros,
      peakEquityMicros: facts.state.peakEquityMicros,
    }),
    positionsHash: riskEvidenceHash(facts, {
      items: facts.proposedPositions,
      observedAt: facts.state.positionsObservedAt,
    }),
    ordersHash: riskEvidenceHash(facts, {
      items: facts.state.orders,
      observedAt: facts.state.ordersObservedAt,
      ...(facts.state.settledOrderTail === undefined ? {} : { settledOrderTail: facts.state.settledOrderTail }),
      unknownMutationCount: facts.state.unknownMutationCount,
      ...(facts.state.protectionClose === undefined ? {} : { protectionClose: facts.state.protectionClose }),
      ...(facts.state.closeOnly === true
        ? {
            closeOnly: true,
            closeOnlyExpiresAt: facts.state.closeOnlyExpiresAt,
          }
        : {}),
    }),
    marketDataHash: riskEvidenceHash(facts, {
      symbol: facts.state.marketDataSymbol,
      sourceHash: facts.state.marketDataHash,
      observedAt: facts.state.marketDataObservedAt,
      ...(facts.state.entryQuote === undefined ? {} : { entryQuote: facts.state.entryQuote }),
      referencePriceMicros: facts.state.referencePriceMicros,
      expectedExecutionPriceMicros: facts.state.expectedExecutionPriceMicros,
      executionSession: facts.state.executionSession,
    }),
  })
  return Result.flatMap(componentHashes, (hashes) =>
    Result.map(
      riskEvidenceHash(facts, {
        schemaVersion:
          facts.intent.schemaVersion === executionIntentSchemaVersion
            ? legacyRiskEvaluationInputV3SchemaVersion
            : legacyRiskEvaluationInputV2SchemaVersion,
        intent: facts.intent,
        policy: facts.policy,
        state: facts.state,
        proposedPositions: facts.proposedPositions,
        componentHashes: {
          accountSnapshotHash: hashes.accountSnapshotHash,
          positionsHash: hashes.positionsHash,
          ordersHash: hashes.ordersHash,
          marketDataHash: hashes.marketDataHash,
        },
      }),
      (inputHash) => ({ ...hashes, inputHash }),
    ),
  )
}

type DecodedRiskInput = typeof RiskInputSchema.Type
type DecodedRiskDecision = typeof RiskDecisionSchema.Type

const makeRiskInput = (
  facts: RiskFacts,
  hashes: RiskBindingHashes,
  expiresAt: string,
): Result.Result<DecodedRiskInput, RiskEvaluationFailure> =>
  Result.mapError(
    decodeRiskInputResult({
      schemaVersion: legacyRiskInputSchemaVersion,
      inputHash: hashes.inputHash,
      intentId: facts.intent.intentId,
      policyHash: hashes.policyHash,
      accountSnapshotHash: hashes.accountSnapshotHash,
      positionsHash: hashes.positionsHash,
      ordersHash: hashes.ordersHash,
      marketDataHash: hashes.marketDataHash,
      evaluatedAt: facts.state.evaluatedAt,
      freshUntil: expiresAt,
    }),
    (cause) =>
      decodeRiskOutputFailure('input', 'derived risk input is invalid', { intentId: facts.intent.intentId }, cause),
  )

const makeRiskDecision = (
  facts: RiskFacts,
  hashes: RiskBindingHashes,
  input: DecodedRiskInput,
  outcome: RiskOutcome,
  reasonCodes: ReadonlyArray<Reason>,
  expiresAt: string,
): Result.Result<DecodedRiskDecision, RiskEvaluationFailure> => {
  const material = {
    schemaVersion: legacyRiskDecisionSchemaVersion,
    inputHash: input.inputHash,
    intentId: facts.intent.intentId,
    policyHash: hashes.policyHash,
    outcome,
    reasonCodes,
    decidedAt: facts.state.evaluatedAt,
    expiresAt,
  } as const
  return Result.flatMap(riskEvidenceHash(facts, material), (decisionId) =>
    Result.mapError(decodeRiskDecisionResult({ ...material, decisionId }), (cause) =>
      decodeRiskOutputFailure(
        'decision',
        'derived risk decision is invalid',
        { intentId: facts.intent.intentId },
        cause,
      ),
    ),
  )
}

const makeRiskEvaluation = (
  hashes: RiskBindingHashes,
  input: DecodedRiskInput,
  decision: DecodedRiskDecision,
  gates: ReadonlyArray<GateResult>,
  metrics: DerivedRiskMetrics,
): Result.Result<Evaluation, RiskEvaluationFailure> =>
  Result.mapError(
    decodeRiskEvaluationResult({
      policyHash: hashes.policyHash,
      input,
      decision,
      gates,
      metrics: {
        orderNotionalMicros: metrics.orderNotionalMicros.toString(),
        postTradeSymbolExposureMicros: metrics.postTradeSymbolExposureMicros.toString(),
        postTradeGrossExposureMicros: metrics.postTradeGrossExposureMicros.toString(),
        postTradeNetExposureMicros: metrics.postTradeNetExposureMicros.toString(),
        dailyTradedNotionalMicros: metrics.dailyTradedNotionalMicros.toString(),
        dailyLossMicros: metrics.dailyLossMicros.toString(),
        drawdownMicros: metrics.drawdownMicros.toString(),
        adverseSlippageBps: metrics.adverseSlippageBps.toString(),
        aggregateBuyingPowerMicros: metrics.aggregateBuyingPowerMicros.toString(),
        unresolvedOrderCount: metrics.unresolvedOrderCount,
      },
    }),
    (cause) =>
      decodeRiskOutputFailure('evaluation', 'derived risk evaluation is invalid', { intentId: input.intentId }, cause),
  )

const validateAuthorityBinding = (intent: RiskIntent, state: State): Result.Result<void, RiskEvaluationFailure> => {
  if (intent.schemaVersion === executionIntentSchemaVersion) {
    if (state.authority.maximum !== Authority.Execution) {
      return Result.fail(
        bindRiskAuthorityFailure(
          'authority-maximum',
          'authority-generation-bound risk intent requires execution maximum authority',
          { intentId: intent.intentId, maximum: state.authority.maximum },
        ),
      )
    }
    if (intent.authorityGenerationHash !== state.authority.generationHash) {
      return Result.fail(
        bindRiskAuthorityFailure(
          'authority-generation',
          'execution risk intent must bind the exact execution authority generation from risk state',
          {
            intentId: intent.intentId,
            expectedGenerationHash: state.authority.generationHash,
            observedGenerationHash: intent.authorityGenerationHash,
          },
        ),
      )
    }
  } else if (state.authority.maximum === Authority.Execution) {
    return Result.fail(
      bindRiskAuthorityFailure(
        'authority-contract',
        'execution risk evaluation requires an authority-generation-bound intent',
        { intentId: intent.intentId },
      ),
    )
  }
  return Result.succeed(undefined)
}

const evaluateDecoded = (
  intent: RiskIntent,
  state: State,
  policy: Policy,
  proposedPositions: State['positions'],
): Result.Result<Evaluation, RiskEvaluationFailure> =>
  Result.flatMap(validateAuthorityBinding(intent, state), () => {
    const facts = parseRiskFacts(intent, state, policy, proposedPositions)
    return Result.flatMap(deriveReconciledHash(facts), (reconciledHash) =>
      Result.flatMap(deriveRiskMetrics(facts), (metrics) => {
        const gates = buildRiskGates(facts, metrics, reconciledHash)
        const reasonCodes = gates.filter((gate) => !gate.passed).map((gate) => gate.reason)
        const outcome = reasonCodes.length === 0 ? RiskOutcome.Approved : RiskOutcome.Blocked
        const expiresAt = deriveRiskExpiry(
          facts,
          metrics,
          outcome,
          state.protocolSchemaVersion === undefined
            ? undefined
            : { protocolSchemaVersion: state.protocolSchemaVersion },
        )
        return Result.flatMap(deriveRiskBindingHashes(facts), (hashes) =>
          Result.flatMap(makeRiskInput(facts, hashes, expiresAt), (input) =>
            Result.flatMap(makeRiskDecision(facts, hashes, input, outcome, reasonCodes, expiresAt), (decision) =>
              makeRiskEvaluation(hashes, input, decision, gates, metrics),
            ),
          ),
        )
      }),
    )
  })

export interface RiskEvaluationInput {
  readonly intent: unknown
  readonly state: unknown
  readonly policy: unknown
  readonly proposedPositions?: unknown
}

export const evaluate = (input: RiskEvaluationInput): Result.Result<Evaluation, RiskEvaluationFailure> => {
  const intent = Result.mapError(decodeRiskIntentResult(input.intent), (cause) =>
    decodeRiskInputFailure('intent', 'risk intent is invalid', {}, cause),
  )
  if (Result.isFailure(intent)) return Result.fail(intent.failure)
  const state = Result.mapError(decodeRiskStateResult(input.state), (cause) =>
    decodeRiskInputFailure('state', 'risk state is invalid', {}, cause),
  )
  if (Result.isFailure(state)) return Result.fail(state.failure)
  const policy = Result.mapError(decodeRiskPolicyResult(input.policy), (cause) =>
    decodeRiskInputFailure('policy', 'risk policy is invalid', {}, cause),
  )
  if (Result.isFailure(policy)) return Result.fail(policy.failure)
  if (intent.success.limitPriceMicros !== state.success.expectedExecutionPriceMicros)
    return Result.fail(
      decodeRiskInputFailure('intent', 'risk execution price differs from the explicit LIMIT bound', {
        intentId: intent.success.intentId,
        limitPriceMicros: intent.success.limitPriceMicros,
        expectedExecutionPriceMicros: state.success.expectedExecutionPriceMicros,
      }),
    )
  const proposedPositions = Result.mapError(
    decodeProposedPositionsResult(input.proposedPositions ?? state.success.positions),
    (cause) => decodeRiskInputFailure('positions', 'proposed risk positions are invalid', {}, cause),
  )
  if (Result.isFailure(proposedPositions)) return Result.fail(proposedPositions.failure)
  const proposedPositionIssues = positionBookIssues({
    positions: proposedPositions.success,
    accountId: state.success.account.accountId,
    observedAt: state.success.positionsObservedAt,
  })
  if (proposedPositionIssues.length > 0) {
    return Result.fail(
      decodeRiskInputFailure(
        'positions',
        'proposed risk positions do not match the authoritative position-book context',
        { issues: proposedPositionIssues },
      ),
    )
  }
  return evaluateDecoded(intent.success, state.success, policy.success, proposedPositions.success)
}
