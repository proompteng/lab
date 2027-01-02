import { Result, Schema } from 'effect'

import { ExecutionSessionBindingSchema } from '../execution-session'
import {
  AccountSnapshotSchema,
  AuthorityStateSchema,
  OrderSchema,
  PositionSchema,
  PositiveMicrosSchema,
  ReconciliationSchema,
  RiskDecisionSchema,
  RiskInputSchema,
  RiskOutcome,
  SignedMicrosSchema,
  UnsignedMicrosSchema,
  type Intent,
  type Position,
  type ReferenceIntent,
} from '../execution/contracts'
import { EquityShortEligibilitySchema } from '../execution/equity-short'
import { legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { ProtectionCloseBasisSchema } from '../execution/protection-close-basis'
import { canonicalHashV1Result } from '../hash'
import { intradayAgeNanos } from '../market-data/intraday/time'
import { SettledOrderTailSchema } from '../reconciliation/broker-model'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  SymbolSchema as SymbolName,
  UtcInstantSchema as UtcInstant,
} from '../schemas'
import {
  BrokerMode,
  EntryQuoteFreshnessSchema,
  Gate,
  GateResultSchema,
  MutationCount,
  Reason,
  isSorted,
  orderedRiskGateDefinitions,
} from './limits'

const StateBase = Schema.Struct({
  schemaVersion: Schema.Literal(legacyRiskStateSchemaVersion),
  brokerMode: Schema.Literal(BrokerMode.Execution),
  account: AccountSnapshotSchema,
  positions: Schema.Array(PositionSchema),
  positionsObservedAt: UtcInstant,
  orders: Schema.Array(OrderSchema),
  ordersObservedAt: UtcInstant,
  settledOrderTail: Schema.optionalKey(SettledOrderTailSchema),
  reconciliation: ReconciliationSchema,
  authority: AuthorityStateSchema,
  authorityObservedAt: UtcInstant,
  unknownMutationCount: MutationCount,
  dailyTradedNotionalMicros: UnsignedMicrosSchema,
  dayStartEquityMicros: SignedMicrosSchema,
  peakEquityMicros: SignedMicrosSchema,
  accountingHash: Sha256,
  marketDataSymbol: SymbolName,
  marketDataHash: Sha256,
  executionMarketDataHash: Schema.optionalKey(Sha256),
  referencePriceMicros: PositiveMicrosSchema,
  expectedExecutionPriceMicros: PositiveMicrosSchema,
  marketDataObservedAt: UtcInstant,
  /** Absent only in legacy stored evaluations and close-only recovery. */
  entryQuote: Schema.optionalKey(EntryQuoteFreshnessSchema),
  equityShortEligibility: Schema.optionalKey(EquityShortEligibilitySchema),
  executionSession: ExecutionSessionBindingSchema,
  reservedBuyingPowerMicros: UnsignedMicrosSchema,
  evaluatedAt: UtcInstant,
  closeOnly: Schema.optional(Schema.Boolean),
  closeOnlyExpiresAt: Schema.optional(UtcInstant),
  protectionClose: Schema.optionalKey(ProtectionCloseBasisSchema),
  /** Optional protocol version bound only by dormant v62+ entries (omitted on v61 and earlier). */
  protocolSchemaVersion: Schema.optionalKey(NonEmptyString),
})

const timeDoesNotFollow = (candidate: string, boundary: string): boolean => candidate > boundary

interface PositionBook {
  readonly positions: readonly Position[]
  readonly accountId: string
  readonly observedAt: string
}

export const positionBookIssues = (book: PositionBook): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const symbols = book.positions.map((position) => position.symbol)
  if (new Set(symbols).size !== symbols.length || !isSorted(symbols)) {
    issues.push({ path: ['positions'], issue: 'must be unique and sorted by symbol' })
  }
  for (const [index, position] of book.positions.entries()) {
    if (position.accountId !== book.accountId) {
      issues.push({ path: ['positions', index, 'accountId'], issue: 'must match the account snapshot' })
    }
    if (position.observedAt !== book.observedAt) {
      issues.push({ path: ['positions', index, 'observedAt'], issue: 'must match positionsObservedAt' })
    }
    const quantity = BigInt(position.quantityAtoms)
    const marketValue = BigInt(position.marketValueMicros)
    if (
      (quantity === 0n) !== (marketValue === 0n) ||
      (quantity > 0n && marketValue <= 0n) ||
      (quantity < 0n && marketValue >= 0n)
    ) {
      issues.push({ path: ['positions', index, 'marketValueMicros'], issue: 'must have the quantity sign' })
    }
  }
  return issues
}

export const StateSchema = StateBase.check(
  Schema.makeFilter((state: typeof StateBase.Type): readonly Schema.FilterIssue[] => {
    const issues: Schema.FilterIssue[] = []
    const accountId = state.account.accountId
    if (state.entryQuote !== undefined && intradayAgeNanos(state.marketDataObservedAt, state.entryQuote.eventAt) < 0n) {
      issues.push({ path: ['entryQuote', 'eventAt'], issue: 'must not follow the pricing snapshot observation' })
    }
    const expectedMarketDataHash = state.executionMarketDataHash
    if (expectedMarketDataHash === undefined || expectedMarketDataHash !== state.marketDataHash) {
      issues.push({
        path: ['marketDataHash'],
        issue:
          state.executionMarketDataHash === undefined
            ? 'must match the finalized signal-session binding'
            : 'must match the explicit execution market-data binding',
      })
    }
    if (
      state.closeOnly !== true &&
      (state.executionSession.planningBrokerState.contentHash !== state.reconciliation.observedHash ||
        state.executionSession.planningBrokerState.observedAt !== state.reconciliation.reconciledAt)
    ) {
      issues.push({
        path: ['executionSession', 'planningBrokerState'],
        issue: 'must match the exact reconciled broker state used for planning',
      })
    }
    const timestamps = [
      ['account', 'observedAt', state.account.observedAt],
      ['positionsObservedAt', state.positionsObservedAt],
      ['ordersObservedAt', state.ordersObservedAt],
      ['reconciliation', 'reconciledAt', state.reconciliation.reconciledAt],
      ['authorityObservedAt', state.authorityObservedAt],
      ['marketDataObservedAt', state.marketDataObservedAt],
    ] as const
    for (const path of timestamps) {
      const candidate = path.at(-1)
      if (candidate === undefined) continue
      if (timeDoesNotFollow(candidate, state.evaluatedAt)) {
        issues.push({ path: path.slice(0, -1), issue: 'must not follow evaluatedAt' })
      }
    }
    if (state.reconciliation.accountId !== accountId) {
      issues.push({ path: ['reconciliation', 'accountId'], issue: 'must match the account snapshot' })
    }
    // Freshness uses the observation clock's millisecond resolution; durable authority identity retains microseconds.
    if (Date.parse(state.authority.updatedAt) > Date.parse(state.authorityObservedAt)) {
      issues.push({ path: ['authorityObservedAt'], issue: 'must not precede the authority update' })
    }
    if (state.closeOnly === true && state.closeOnlyExpiresAt === undefined) {
      issues.push({ path: ['closeOnlyExpiresAt'], issue: 'close-only risk state requires its bounded close lease' })
    }
    if (
      state.closeOnly === true &&
      state.closeOnlyExpiresAt !== undefined &&
      state.closeOnlyExpiresAt <= state.evaluatedAt
    ) {
      issues.push({
        path: ['closeOnlyExpiresAt'],
        issue: 'close-only risk state must be evaluated before its close lease expires',
      })
    }
    if (
      state.reconciliation.reconciledAt < state.account.observedAt ||
      state.reconciliation.reconciledAt < state.positionsObservedAt ||
      state.reconciliation.reconciledAt < state.ordersObservedAt
    ) {
      issues.push({ path: ['reconciliation', 'reconciledAt'], issue: 'must cover every broker snapshot' })
    }
    issues.push(
      ...positionBookIssues({
        positions: state.positions,
        accountId,
        observedAt: state.positionsObservedAt,
      }),
    )
    const brokerOrderIds = state.orders.map((order) => order.brokerOrderId)
    if (new Set(brokerOrderIds).size !== brokerOrderIds.length || !isSorted(brokerOrderIds)) {
      issues.push({ path: ['orders'], issue: 'must be unique and sorted by brokerOrderId' })
    }
    const clientOrderIds = state.orders.map((order) => order.clientOrderId)
    if (new Set(clientOrderIds).size !== clientOrderIds.length) {
      issues.push({ path: ['orders'], issue: 'must have unique clientOrderId values' })
    }
    const latestInlineObservation = state.orders.reduce(
      (latest, order) => (order.observedAt > latest ? order.observedAt : latest),
      '',
    )
    const tailLatestObservedAt = state.settledOrderTail?.latestObservedAt
    if (tailLatestObservedAt !== undefined && tailLatestObservedAt > state.ordersObservedAt) {
      issues.push({ path: ['settledOrderTail', 'latestObservedAt'], issue: 'must not follow ordersObservedAt' })
    }
    const latestOrderObservation =
      tailLatestObservedAt !== undefined && tailLatestObservedAt > latestInlineObservation
        ? tailLatestObservedAt
        : latestInlineObservation
    if (
      (state.orders.length > 0 || state.settledOrderTail !== undefined) &&
      latestOrderObservation !== state.ordersObservedAt
    ) {
      issues.push({ path: ['ordersObservedAt'], issue: 'must equal the latest paginated order observation' })
    }
    for (const [index, order] of state.orders.entries()) {
      if (order.accountId !== accountId) {
        issues.push({ path: ['orders', index, 'accountId'], issue: 'must match the account snapshot' })
      }
      if (order.observedAt > state.ordersObservedAt) {
        issues.push({ path: ['orders', index, 'observedAt'], issue: 'must not follow ordersObservedAt' })
      }
    }
    if (BigInt(state.peakEquityMicros) < BigInt(state.account.equityMicros)) {
      issues.push({ path: ['peakEquityMicros'], issue: 'must not be less than current equity' })
    }
    return issues
  }),
)
export type State = typeof StateSchema.Type

const EvaluationMetricsSchema = Schema.Struct({
  orderNotionalMicros: UnsignedMicrosSchema,
  postTradeSymbolExposureMicros: SignedMicrosSchema,
  postTradeGrossExposureMicros: UnsignedMicrosSchema,
  postTradeNetExposureMicros: SignedMicrosSchema,
  dailyTradedNotionalMicros: UnsignedMicrosSchema,
  dailyLossMicros: UnsignedMicrosSchema,
  drawdownMicros: UnsignedMicrosSchema,
  adverseSlippageBps: UnsignedMicrosSchema,
  aggregateBuyingPowerMicros: UnsignedMicrosSchema,
  unresolvedOrderCount: MutationCount,
})

const EvaluationBase = Schema.Struct({
  policyHash: Sha256,
  input: RiskInputSchema,
  decision: RiskDecisionSchema,
  gates: Schema.Array(GateResultSchema),
  metrics: EvaluationMetricsSchema,
})

export const EvaluationSchema = EvaluationBase.check(
  Schema.makeFilter((evaluation: typeof EvaluationBase.Type): readonly Schema.FilterIssue[] => {
    const issues: Schema.FilterIssue[] = []
    if (
      evaluation.policyHash !== evaluation.input.policyHash ||
      evaluation.policyHash !== evaluation.decision.policyHash ||
      evaluation.input.inputHash !== evaluation.decision.inputHash ||
      evaluation.input.intentId !== evaluation.decision.intentId
    ) {
      issues.push({ path: ['decision'], issue: 'must bind the exact risk input, intent, and policy' })
    }
    if (
      evaluation.input.evaluatedAt !== evaluation.decision.decidedAt ||
      evaluation.input.freshUntil !== evaluation.decision.expiresAt
    ) {
      issues.push({ path: ['decision'], issue: 'must retain the risk input evaluation and expiry times' })
    }
    const { decisionId, ...decisionMaterial } = evaluation.decision
    const expectedDecisionId = canonicalHashV1Result(decisionMaterial)
    if (Result.isFailure(expectedDecisionId)) {
      issues.push({ path: ['decision', 'decisionId'], issue: 'risk decision material must be canonicalizable' })
    } else if (decisionId !== expectedDecisionId.success) {
      issues.push({ path: ['decision', 'decisionId'], issue: 'must match the canonical risk decision material' })
    }
    if (
      evaluation.gates.length !== orderedRiskGateDefinitions.length ||
      evaluation.gates.some((gate, index) => {
        const definition = orderedRiskGateDefinitions[index]
        return (
          definition === undefined ||
          gate.name !== definition.name ||
          (gate.reason !== definition.reason &&
            !(definition.name === Gate.Authority && gate.reason === Reason.LegacyAuthorityNotGranted))
        )
      })
    ) {
      issues.push({ path: ['gates'], issue: 'must contain every risk gate/reason pair in canonical order' })
    }
    const failedReasons = evaluation.gates.filter((gate) => !gate.passed).map((gate) => gate.reason)
    if (
      failedReasons.length !== evaluation.decision.reasonCodes.length ||
      failedReasons.some((reason, index) => reason !== evaluation.decision.reasonCodes[index])
    ) {
      issues.push({ path: ['decision', 'reasonCodes'], issue: 'must match the failed risk gates in order' })
    }
    const expectedOutcome = failedReasons.length === 0 ? RiskOutcome.Approved : RiskOutcome.Blocked
    if (evaluation.decision.outcome !== expectedOutcome) {
      issues.push({ path: ['decision', 'outcome'], issue: 'must agree with the complete risk gate set' })
    }
    return issues
  }),
)
export type Evaluation = typeof EvaluationSchema.Type
export type RiskIntent = Intent | ReferenceIntent
