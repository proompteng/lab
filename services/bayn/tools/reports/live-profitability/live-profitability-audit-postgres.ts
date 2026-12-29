import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { PgClient } from '@effect/sql-pg'
import { Data, Effect, Fiber, Queue, Result, Schedule, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

import { BrokerEnvironment } from '@/src/broker/identity'
import { checkPinnedChartPngRuntime } from '@/src/jev/chart-runtime'
import {
  JevPositionMarkSchema,
  JevProtectionExitOriginSchema,
  RetainedAutonomousCyclePassObservationSchema,
  JevPositionMarksSchema,
  type JevPositionMark,
} from '@/src/cycle/runner/pass-observation'
import { equityClockSession } from '@/src/equity-hours'
import { OrderSide, OrderStatus, OrderType, RiskOutcome, TerminalOutcome } from '@/src/execution/contracts'
import { equityShortIsEligible } from '@/src/execution/equity-short'
import { legacyExecutionAuthorityToken } from '@/src/execution/legacy-wire'
import { CycleDecisionJsonRow } from '@/src/forward-performance/postgres/model'
import { verifyPerformanceDecisions } from '@/src/forward-performance/postgres/projection'
import { forwardPerformanceSnapshot } from '@/src/forward-performance/postgres/snapshot'
import type { V53ExitPlan } from '@/src/forward-performance/v53-ct50-shadow'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from '@/src/jev/alpha-gates'
import {
  decodeJevBatchResult,
  JevBatchPlanVersion,
  JevBatchResultSchema,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  JevSourceExclusion,
  usablePreparedJevBatchInferences,
} from '@/src/jev/batch'
import {
  decideJevEntryWithPostInferencePolicy,
  decideJevEntryWithPostInferencePolicyFromSource,
  type VerifiedJevDecisionEvidence,
} from '@/src/jev/decision'
import { entryCapacity } from '@/src/jev/entry-capacity'
import {
  compositeReversalDriftShadowCandidate,
  v59EvidenceDriftP2ReversalShadowCandidate,
} from '@/src/jev/entry-invalidation'
import { entryInferenceAvailableAt } from '@/src/jev/evidence'
import { isJevProtocolV58, isJevProtocolV59 } from '@/src/jev/protocol-features'
import { JevResolutionStatus } from '@/src/jev/resolution'
import { JevExitReason, jevMaximumHoldSchedule, type JevExitTargetMaterial } from '@/src/jev/exit'
import { JevPurpose } from '@/src/jev/portfolio'
import { portfolioRiskClusterForSymbol } from '@/src/jev/portfolio-risk-allocator'
import { usesReconciledXenonBaskets, usesXenonVetoes } from '@/src/jev/protocol-schema'
import { compareJevEntryWithEvidenceShadow, type JevEntryEvidenceShadowComparison } from '@/src/jev/runtime'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from '@/src/jev/session-stop-cooldown'
import { reproduceJevTradingSignalBatchEvidence } from '@/src/jev/trading-signals'
import {
  portfolioRiskPolicyForProtocol,
  protectiveStopLimitSlippageBps,
  shortLiquidityGatePolicyForProtocol,
  v58SafetyTakeProfitBps,
} from '@/src/jev/v47-equity-policy'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
} from '@/src/jev/v59-xenon-jev-questions'
import { fundV59Order } from '@/src/jev/xenon-basket'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrders } from '@/src/jev/xenon-signals'
import { evaluateShortLiquidityGateV2 } from '@/src/jev/short-liquidity-gate'
import { decodeIntradayBarRows } from '@/src/market-data/intraday/rows'
import { normalizeBar } from '@/src/market-data/intraday/verification'
import { isContinuousMarket, regularEquitySessions } from '@/src/market-hours'
import { quantityFromNumber, quantityScale } from '@/src/quantity'
import {
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import {
  decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence,
  isSnapshotExecutionMarketDataBinding,
  reconstructBoundIntradaySnapshot,
} from '@/src/shadow-decision-contract'
import { priceNumberToMicros } from '@/src/strategy/execution-model/fixed-point'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { isIntradayAlphaTarget, type ProtectedEntryTarget } from '@/src/strategy/runtime-decision'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '@/src/strategy/xenon-intraday-core/signals'
import {
  AuditInput,
  quoteArrival,
  before,
  EntrySkipReason,
  jevAuditSleeve,
  type AuditJevEvaluation,
  type AuditFill,
  type AuditOrder,
  type AuditSkippedEntry,
  type EntryEvidenceDriftShadow,
} from '@/tools/reports/live-profitability/evidence'
import { jevProgramForHash, xenonV59Protocols, xenonStrategyProtocols } from '@/tools/reports/scorecard/jev-cohort'

// A different deflate implementation changes chart bytes and leaves verified trades unattributed.
export const auditRuntimeIssue = (): string | null => {
  const probe = checkPinnedChartPngRuntime()
  if (Result.isFailure(probe)) return probe.failure.message
  const { runtime } = probe.success
  return runtime.bun !== undefined || runtime.sharedZlib !== true
    ? 'Run the database audit with Bayn’s pinned Nix Node and shared zlib to verify production chart receipts.'
    : null
}

const Session = AuditInput.fields.sessions.value
const Calendar = Session.fields.calendar
const Entry = Session.fields.entries.value
const TimedFill = Schema.Struct({
  ...Session.fields.fills.value.fields,
  observedAt: UtcSourceTimestampSchema,
  availableAt: Schema.NullOr(Session.fields.fills.value.fields.at),
})
const Id = StrictNonEmptyStringSchema
const nullableId = Schema.NullOr(Id)
// Runtime decision verification owns both versions; only use a verified intraday alpha target.
const auditableTargetVersions = new Set<string>(['bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3'])
const read = <S extends Schema.Constraint>(schema: S) =>
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema), strictParseOptions))

const CutRow = Schema.Struct({
  startAt: Schema.Date,
  endAt: Schema.Date,
})
const DecisionRef = Schema.Struct({
  source: Schema.Literals(['entry', 'closure', 'replan']),
  key: Id,
  cycle_id: Id,
  decision_hash: Id,
  created_at: Schema.Date,
})
const DecisionRow = Schema.Struct({ ...DecisionRef.fields, document_json: CycleDecisionJsonRow.fields.document_json })
const decodeDecisionJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const isXenonV59 = Schema.is(
  Schema.Struct({
    bindings: Schema.Struct({ strategyProtocolHash: Schema.Literals(xenonV59Protocols) }),
  }),
)

const verifyAuditDecision = ({ cycle_id, decision_hash, created_at, document_json }: typeof DecisionRow.Type) => {
  const decoded = decodeDecisionJson(document_json)
  if (Result.isFailure(decoded)) return undefined
  const document = decoded.success
  if (isXenonV59(document)) {
    const program = jevProgramForHash(document.bindings.strategyProtocolHash)
    if (program === undefined) return undefined
    const verified = decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence(document, program.protocol)
    return Result.isSuccess(verified) ? verified.success : undefined
  }
  const verified = verifyPerformanceDecisions([{ cycle_id, decision_hash, created_at, document }]).verifiedRows[0]
    ?.document
  return verified === undefined ? undefined : { document: verified, verifiedJevEvidence: undefined }
}

const ControllerRef = Schema.Struct({ id: Id, version: Id })
const ControllerPass = Session.fields.controller.value
const ControllerRow = Schema.Struct({
  ...ControllerPass.fields,
  id: nullableId,
  at: Schema.NullOr(ControllerPass.fields.at),
  observation: ControllerRef,
  positionEvidence: Schema.Unknown,
  originEvidence: Schema.Unknown,
  expectedSession: Session.fields.expectedSession,
  inWindow: Schema.Boolean,
})
const StoredOrder = Schema.Struct({
  ...Session.fields.orders.value.fields,
  intentId: nullableId,
  strategyDecisionHash: nullableId,
  protectionEntryHash: nullableId,
  intentCreatedAt: Schema.NullOr(UtcSourceTimestampSchema),
  canceledObservedAt: Schema.NullOr(UtcSourceTimestampSchema),
  submitStartedAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
  brokerAckAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
})
const { positions: PositionRows, ...reconciliationFields } = Session.fields.reconciliation.members[0].fields
const ReconciliationCut = Schema.Struct({ id: nullableId, ...reconciliationFields })
const SessionCut = Schema.Struct({
  ...ReconciliationCut.fields,
  lateReplacementAt: Schema.NullOr(UtcSourceTimestampSchema),
})
type Calendar = NonNullable<typeof Calendar.Type>

class AuditScopeError extends Data.TaggedError('AuditScopeError')<{ readonly message: string }> {}
const readBrokerKeys = read(Schema.Struct({ key: Id }))

const recoveryConflict = Schema.is(
  Schema.Struct({ code: Schema.Literal('40001'), routine: Schema.Literal('ProcessRecoveryConflictInterrupt') }),
)
const standbyCancelledRead = (error: unknown): boolean =>
  isSqlError(error) && error.reason._tag === 'SerializationError' && recoveryConflict(error.reason.cause)

const auditSnapshot =
  (sql: PgClient.PgClient) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    forwardPerformanceSnapshot(sql)
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            SELECT pg_catalog.set_config('statement_timeout', '25s', true),
                   pg_catalog.set_config('lock_timeout', '2s', true)
          `
          return yield* effect
        }),
      )
      .pipe(
        // A standby can terminate the session between statements. Retry only this read-only snapshot.
        Effect.retry({ while: standbyCancelledRead, times: 2, schedule: Schedule.exponential('100 millis') }),
      )

const readCut = (sql: PgClient.PgClient, date: string) =>
  sql`
    WITH bounds AS (
      SELECT ${date}::date::timestamp AT TIME ZONE 'America/New_York' AS start_at,
        (${date}::date + 1)::timestamp AT TIME ZONE 'America/New_York' AS day_end
    )
    SELECT start_at AS "startAt", LEAST(transaction_timestamp(),day_end) AS "endAt" FROM bounds
  `.pipe(read(CutRow))

const readDecisionRefs = (sql: PgClient.PgClient, account: string, date: string, endAt: Date) =>
  sql`
    WITH cycles AS (
      SELECT cycle_id,decision_hash,state,strategy_protocol_hash FROM autonomous_cycles
      WHERE account_id=${account} AND execution_session_date=${date}::date
        AND execution_calendar_source='alpaca-v2-calendar'
    ),
    actionable_entries AS (
      SELECT 'entry' AS source,d.cycle_id AS key,d.cycle_id,d.decision_hash,d.created_at,c.strategy_protocol_hash
      FROM cycles c JOIN autonomous_cycle_shadow_decisions d USING (cycle_id,decision_hash)
      WHERE c.state<>'NO_TRADE' AND d.created_at<${endAt}
    ),
    xenon_rejected_no_trades AS (
      SELECT 'entry' AS source,d.cycle_id AS key,d.cycle_id,d.decision_hash,d.created_at,c.strategy_protocol_hash
      FROM cycles c JOIN autonomous_cycle_shadow_decisions d USING (cycle_id,decision_hash)
      WHERE c.state='NO_TRADE' AND d.created_at<${endAt}
        AND c.strategy_protocol_hash=ANY(${xenonStrategyProtocols}::text[])
    ),
    no_trade_protocols AS (
      SELECT DISTINCT ON (c.strategy_protocol_hash)
        'entry' AS source,d.cycle_id AS key,d.cycle_id,d.decision_hash,d.created_at
      FROM cycles c JOIN autonomous_cycle_shadow_decisions d USING (cycle_id,decision_hash)
      WHERE c.state='NO_TRADE' AND d.created_at<${endAt}
        AND c.strategy_protocol_hash NOT IN (SELECT strategy_protocol_hash FROM actionable_entries)
        AND c.cycle_id NOT IN (SELECT cycle_id FROM xenon_rejected_no_trades)
      ORDER BY c.strategy_protocol_hash, d.cycle_id
    )
    SELECT source,key,cycle_id,decision_hash,created_at FROM actionable_entries
    UNION ALL
    SELECT source,key,cycle_id,decision_hash,created_at FROM xenon_rejected_no_trades
    UNION ALL
    SELECT source,key,cycle_id,decision_hash,created_at FROM no_trade_protocols
    UNION ALL
    SELECT 'closure',d.cycle_id,d.cycle_id,d.close_decision_hash,d.created_at
    FROM cycles c JOIN autonomous_cycle_paper_closures d USING (cycle_id) WHERE d.created_at<${endAt}
    UNION ALL
    SELECT 'replan',d.content_hash,d.cycle_id,d.close_decision_hash,d.created_at
    FROM cycles c JOIN autonomous_cycle_paper_close_replans d USING (cycle_id) WHERE d.created_at<${endAt}
    ORDER BY source,key
  `.pipe(read(DecisionRef))

const decisionIdentity = ({ source, key, cycle_id, decision_hash, created_at }: typeof DecisionRef.Type) =>
  JSON.stringify([source, key, cycle_id, decision_hash, created_at.toISOString()])

const readDecisionBatch = (sql: PgClient.PgClient, refs: readonly (typeof DecisionRef.Type)[]) =>
  sql`
    SELECT 'entry' AS source,cycle_id AS key,cycle_id,decision_hash,created_at,document::text AS document_json
    FROM autonomous_cycle_shadow_decisions
    WHERE cycle_id=ANY(${refs.filter(({ source }) => source === 'entry').map(({ key }) => key)}::text[])
    UNION ALL
    SELECT 'closure',cycle_id,cycle_id,close_decision_hash,created_at,(document->'document')::text
    FROM autonomous_cycle_paper_closures
    WHERE cycle_id=ANY(${refs.filter(({ source }) => source === 'closure').map(({ key }) => key)}::text[])
    UNION ALL
    SELECT 'replan',content_hash,cycle_id,close_decision_hash,created_at,(document->'document')::text
    FROM autonomous_cycle_paper_close_replans
    WHERE content_hash=ANY(${refs.filter(({ source }) => source === 'replan').map(({ key }) => key)}::text[])
  `.pipe(read(DecisionRow))

const batchSize = 4
const marketBatchSize = 16
const controllerBatchSize = 2048

const mapTargetPlanSkipReason = (reason: string | null): EntrySkipReason => {
  switch (reason) {
    case 'SUBMISSION_CUTOFF_REACHED':
      return EntrySkipReason.WindowExpiry
    case 'INSUFFICIENT_BUYING_POWER':
    case 'BELOW_MINIMUM_BUY_NOTIONAL':
      return EntrySkipReason.InsufficientHeadroom
    case 'INPUT_STALE':
    case 'INPUT_MISMATCH':
      return EntrySkipReason.QuoteDrift
    case 'INSUFFICIENT_SELL_LIQUIDITY':
      return EntrySkipReason.ShortBidDepth
    case 'INSUFFICIENT_BUY_LIQUIDITY':
      return EntrySkipReason.DisplayedSize
    case 'SHORT_POSITION_NOT_ALLOWED':
      return EntrySkipReason.ShortIneligible
    default:
      return EntrySkipReason.OtherUnfunded
  }
}

const mapBatchExclusionSkipReason = (reason: string, side: 'LONG' | 'SHORT'): EntrySkipReason => {
  switch (reason) {
    case JevSourceExclusion.Freshness:
      return EntrySkipReason.SourceStale
    case JevSourceExclusion.NotReady:
      return EntrySkipReason.SourceNotReady
    case JevEntryExclusion.Spread:
      return EntrySkipReason.SpreadGate
    case JevEntryExclusion.DisplayedSize:
      return side === 'SHORT' ? EntrySkipReason.ShortBidDepth : EntrySkipReason.DisplayedSize
    case JevEntryExclusion.PostStopCooldown:
      return EntrySkipReason.PostStopCooldown
    case JevEntryExclusion.ConcurrentPositionOccupied:
      return EntrySkipReason.AlreadyHeld
    default:
      return EntrySkipReason.OtherUnfunded
  }
}

interface V59DecisionAuditContext {
  readonly jevEvaluations: readonly AuditJevEvaluation[]
  readonly activeBySymbol: ReadonlyMap<string, V59XenonFilterDecision | null>
  readonly usableBySymbol: ReadonlySet<string>
  readonly basketDroppedReasons: Readonly<Record<string, string>>
  readonly p2SingleLegShadow: Result.Result.Success<ReturnType<typeof decideJevEntryWithPostInferencePolicy>> | null
  readonly hasFilledP2InWindow: boolean
  readonly skipCandidates: readonly XenonPlannedEnterOrder[]
  readonly observation: Result.Result.Success<ReturnType<typeof reproduceJevTradingSignalBatchEvidence>>['observation']
  readonly plan: Result.Result.Success<ReturnType<typeof reproduceJevTradingSignalBatchEvidence>>['plan']
  readonly featureContextBySymbol: ReadonlyMap<
    string,
    Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>['featureContexts'][number]
  >
}

const isP2MidTag = (tag: string | undefined): boolean => tag === 'P2_MID_SEMI' || tag === 'P2_MID_ETF'

export const evaluateRetainedEntryEvidenceDriftShadow = (
  document: NonNullable<ReturnType<typeof verifyAuditDecision>>['document'],
): JevEntryEvidenceShadowComparison | undefined => {
  if (!document.dispatchable || !('strategyDecision' in document)) {
    return undefined
  }
  const target = document.strategyDecision
  if (
    target?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
    target.selectedSymbols.length === 0 ||
    isIntradayAlphaTarget(target)
  ) {
    return undefined
  }
  const protocol = target.evidence.observation.protocol
  if (protocol.schemaVersion === 'bayn.jev.protocol.v38' || protocol.schemaVersion === 'bayn.jev.protocol.v39') {
    return undefined
  }
  const candidate = isJevProtocolV59(protocol)
    ? v59EvidenceDriftP2ReversalShadowCandidate
    : isJevProtocolV58(protocol)
      ? undefined
      : compositeReversalDriftShadowCandidate
  if (candidate === undefined) return undefined

  const pricingBinding = document.bindings.executionMarketData
  const decisionBinding = document.bindings.decisionMarketData ?? pricingBinding
  if (!isSnapshotExecutionMarketDataBinding(decisionBinding) || !isSnapshotExecutionMarketDataBinding(pricingBinding)) {
    return undefined
  }
  const hasDedicatedPricing = document.bindings.decisionMarketData !== undefined
  const decisionRows = document.decisionMarketDataRows ?? target.evidence.observation.rows
  const pricingRows = hasDedicatedPricing ? document.executionMarketDataRows : decisionRows
  if (pricingRows === undefined) return undefined

  const decisionSnapshot = reconstructBoundIntradaySnapshot(decisionBinding, decisionRows)
  const pricingSnapshot = hasDedicatedPricing
    ? reconstructBoundIntradaySnapshot(pricingBinding, pricingRows)
    : decisionSnapshot
  if (decisionSnapshot === undefined || pricingSnapshot === undefined) return undefined

  // Guarded above: v38/v39 are excluded and verifyAuditDecision binds candidate request protocols to observation.protocol.
  const compared = compareJevEntryWithEvidenceShadow(
    target as ProtectedEntryTarget,
    decisionSnapshot,
    pricingSnapshot,
    candidate,
  )
  if (Result.isFailure(compared) || compared.success.comparison.controlOutcome !== 'ADMITTED') {
    return undefined
  }
  return compared.success.comparison
}

const extractXenonV59DecisionAudit = (
  cycleId: string,
  decisionHash: string,
  target: {
    readonly selectedSymbols: readonly string[]
    readonly decidedAt: string
    readonly evidence: {
      readonly observation: unknown
      readonly batchPlan: unknown
      readonly batchResult?: unknown
    }
  },
  dispatchable: boolean,
  targetPlanStatus: string,
  verifiedJevEvidence?: VerifiedJevDecisionEvidence,
): V59DecisionAuditContext | null => {
  const reproduced =
    verifiedJevEvidence !== undefined
      ? Result.succeed({
          observation: verifiedJevEvidence.observation,
          plan: verifiedJevEvidence.plan,
          preparedPlan: verifiedJevEvidence.preparedPlan,
        })
      : reproduceJevTradingSignalBatchEvidence(target.evidence.observation, target.evidence.batchPlan)
  if (Result.isFailure(reproduced)) return null
  const { observation, plan, preparedPlan } = reproduced.success
  const evaluatedPlan = evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2 })
  if (Result.isFailure(evaluatedPlan)) return null
  const fullOrders = evaluatedPlan.success.fullOriginatingOrders.filter(
    (order): order is XenonPlannedEnterOrder => order.action === 'ENTER',
  )
  const featureContextBySymbol = new Map(evaluatedPlan.success.featureContexts.map((ctx) => [ctx.order.symbol, ctx]))
  const reconciled = usesReconciledXenonBaskets(observation.protocol)
  const admissionMode = usesXenonVetoes(observation.protocol) ? ('VETO_ONLY' as const) : ('CONVICTION' as const)
  const filledSet = new Set(observation.xenonFilledSymbols ?? [])
  const heldDirectionBySymbol = new Map<string, 'LONG' | 'SHORT'>()
  for (const position of observation.portfolio?.brokerState.positions ?? []) {
    const qty = BigInt(position.quantityAtoms)
    if (qty !== 0n) heldDirectionBySymbol.set(position.symbol, qty > 0n ? 'LONG' : 'SHORT')
  }
  const ordersForBasket = reconciled
    ? fullOrders.filter((order) => filledSet.has(order.symbol) || featureContextBySymbol.has(order.symbol))
    : fullOrders

  const inferenceBySymbol = new Map<string, Result.Result.Success<ReturnType<typeof entryInferenceAvailableAt>>>()
  if (verifiedJevEvidence !== undefined) {
    for (const entry of verifiedJevEvidence.inferences) {
      inferenceBySymbol.set(entry.symbol, entry.inference)
    }
  } else {
    const decodedResult =
      target.evidence.batchResult === undefined
        ? null
        : Schema.decodeUnknownResult(JevBatchResultSchema, strictParseOptions)(target.evidence.batchResult)
    const usableInferences =
      decodedResult !== null && Result.isSuccess(decodedResult)
        ? usablePreparedJevBatchInferences(
            preparedPlan,
            decodedResult.success,
            Date.parse(target.decidedAt),
            JevBatchPlanVersion.V8,
          )
        : null
    if (usableInferences !== null && Result.isSuccess(usableInferences)) {
      for (const entry of usableInferences.success) {
        inferenceBySymbol.set(entry.symbol, entry.inference)
      }
    } else if (decodedResult !== null && Result.isSuccess(decodedResult)) {
      const verifiedBatch = decodeJevBatchResult(plan, decodedResult.success)
      if (Result.isSuccess(verifiedBatch)) {
        const decidedAtMs = Date.parse(target.decidedAt)
        for (const [index, candidate] of verifiedBatch.success.candidates.entries()) {
          const planned = plan.candidates[index]
          if (
            planned?.status !== JevCandidatePlanStatus.Requested ||
            candidate.status !== JevCandidateResultStatus.Resolved ||
            candidate.resolution.status !== JevResolutionStatus.Recorded ||
            candidate.receipt === null
          )
            continue
          const inf = entryInferenceAvailableAt(
            planned.request,
            candidate.receipt,
            decidedAtMs,
            'bayn.entry-inference-input.v8',
          )
          if (Result.isSuccess(inf)) inferenceBySymbol.set(candidate.symbol, inf.success)
        }
      }
    }
  }
  const requestHashBySymbol = new Map<string, string>()
  for (const candidate of preparedPlan.requests) {
    if (candidate === undefined) continue
    requestHashBySymbol.set(candidate.request.symbol, candidate.input.requestHash)
  }

  const decisionStatus: AuditJevEvaluation['decisionStatus'] =
    dispatchable && targetPlanStatus === 'PLANNED' && target.selectedSymbols.length > 0
      ? 'PLANNED'
      : targetPlanStatus === 'BLOCKED'
        ? 'BLOCKED'
        : 'NO_TRADE'
  const barCloseAt = observation.snapshot.manifest.rangeEndAt
  const activeBySymbol = new Map<string, V59XenonFilterDecision | null>()
  const usableBySymbol = new Set<string>()
  const decisionsBySymbol: Record<
    string,
    Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>
  > = {}
  const convictionBySymbol = new Map<string, V59XenonFilterDecision | null>()

  for (const order of ordersForBasket) {
    const held = heldDirectionBySymbol.get(order.symbol)
    if (reconciled) {
      if (held !== undefined || filledSet.has(order.symbol)) continue
    } else if (filledSet.has(order.symbol) || held === order.side) {
      decisionsBySymbol[order.symbol] = { admitted: true, rejectionReason: null, compositeQualityMicros: 1_000_000n }
      continue
    }
    const plannedCandidate = plan.candidates.find((c) => c.symbol === order.symbol)
    if (plannedCandidate?.status === JevCandidatePlanStatus.Excluded) continue
    const inf = inferenceBySymbol.get(order.symbol)
    if (inf === undefined || inf.handoff.disposition.status !== 'READY' || inf.jev.status !== 'RECEIVED') {
      activeBySymbol.set(order.symbol, null)
      convictionBySymbol.set(order.symbol, null)
      continue
    }
    usableBySymbol.add(order.symbol)
    const activeDecision = evaluateV59XenonJevFilter({
      admission: admissionMode,
      request: inf.handoff.disposition.jevRequest as V59XenonJevRequest,
      rawResponse: inf.jev.inference.response,
      symbol: order.symbol,
      tag: order.tag,
      side: order.side,
    })
    const convictionDecision =
      admissionMode === 'CONVICTION'
        ? activeDecision
        : evaluateV59XenonJevFilter({
            admission: 'CONVICTION',
            request: inf.handoff.disposition.jevRequest as V59XenonJevRequest,
            rawResponse: inf.jev.inference.response,
            symbol: order.symbol,
            tag: order.tag,
            side: order.side,
          })
    activeBySymbol.set(order.symbol, activeDecision)
    convictionBySymbol.set(order.symbol, convictionDecision)
    decisionsBySymbol[order.symbol] = activeDecision
  }

  const equityMicros =
    observation.portfolio !== undefined ? BigInt(observation.portfolio.brokerState.account.equityMicros) : 0n
  const basketResult = applyV59BasketHedgePolicy({
    orders: ordersForBasket,
    decisionsBySymbol,
    mode: 'STRICT_HEDGE_PRESERVING',
    equityMicros,
    ...(reconciled ? { reconciledFills: filledSet } : {}),
  })
  const hasFilledP2InWindow = ordersForBasket.some(
    (order) =>
      isP2MidTag(order.tag) &&
      (reconciled
        ? filledSet.has(order.symbol) && heldDirectionBySymbol.get(order.symbol) === order.side
        : filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side),
  )
  const needsP2SingleLegShadow =
    activeBySymbol.size > 0 || (dispatchable && targetPlanStatus === 'PLANNED' && target.selectedSymbols.length > 0)
  const p2SingleLegShadowResult =
    !needsP2SingleLegShadow || target.evidence.batchResult === undefined
      ? null
      : verifiedJevEvidence !== undefined
        ? decideJevEntryWithPostInferencePolicyFromSource(verifiedJevEvidence, {
            v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
          })
        : decideJevEntryWithPostInferencePolicy(
            {
              observation: target.evidence.observation,
              batchPlan: target.evidence.batchPlan,
              batchResult: target.evidence.batchResult,
              decidedAt: target.decidedAt,
            },
            { v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW' },
          )
  const p2SingleLegShadow =
    p2SingleLegShadowResult !== null && Result.isSuccess(p2SingleLegShadowResult)
      ? p2SingleLegShadowResult.success
      : null

  const jevEvaluations: AuditJevEvaluation[] = []
  for (const order of ordersForBasket) {
    if (!activeBySymbol.has(order.symbol)) continue
    const active = activeBySymbol.get(order.symbol) ?? null
    const conviction = convictionBySymbol.get(order.symbol) ?? null
    const usable = usableBySymbol.has(order.symbol)
    const requestHash = requestHashBySymbol.get(order.symbol)
    const activeAdmitted = active?.admitted ?? false
    const basketDroppedReason = activeAdmitted ? (basketResult.droppedReasons[order.symbol] ?? null) : null
    jevEvaluations.push({
      id: `${decisionHash}:${order.symbol}:${order.tag}:jev`,
      cycleId,
      decisionHash,
      decisionStatus,
      symbol: order.symbol,
      side: order.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
      xenonTag: order.tag as NonNullable<AuditJevEvaluation['xenonTag']>,
      admissionMode,
      usable,
      activeAdmitted,
      activeReason: active === null ? 'MISSING_OR_UNUSABLE_RECEIPT' : active.rejectionReason,
      convictionAdmitted: conviction?.admitted ?? false,
      convictionReason: conviction === null ? 'MISSING_OR_UNUSABLE_RECEIPT' : conviction.rejectionReason,
      basketDroppedReason,
      barCloseAt,
      decidedAt: target.decidedAt,
      ...(requestHash === undefined ? {} : { requestHash }),
      ...(p2SingleLegShadow === null
        ? {}
        : {
            p2SingleLegShadowSelected:
              p2SingleLegShadow.selectedSymbols.includes(order.symbol) &&
              (order.side === 'LONG'
                ? (p2SingleLegShadow.targetWeights[order.symbol] ?? 0) > 0
                : (p2SingleLegShadow.targetWeights[order.symbol] ?? 0) < 0),
            ...(p2SingleLegShadow.postInferencePolicyHash === null
              ? {}
              : { p2SingleLegShadowPolicyHash: p2SingleLegShadow.postInferencePolicyHash }),
            p2SingleLegShadowRevisitedFilledWindow: isP2MidTag(order.tag) && hasFilledP2InWindow,
          }),
    })
  }

  return {
    jevEvaluations,
    activeBySymbol,
    usableBySymbol,
    basketDroppedReasons: basketResult.droppedReasons,
    p2SingleLegShadow,
    hasFilledP2InWindow,
    // Reconciled baskets can only skip a leg still eligible on this tick.
    skipCandidates: reconciled ? evaluatedPlan.success.featureContexts.map(({ order }) => order) : fullOrders,
    observation,
    plan,
    featureContextBySymbol,
  }
}

const extractXenonSkippedEntries = (
  decisionHash: string,
  target: {
    readonly selectedSymbols: readonly string[]
    readonly entryPlanRejections: Readonly<Record<string, string>>
    readonly decidedAt: string
    readonly evidence: { readonly observation: unknown; readonly batchPlan: unknown }
  },
  targetPlanStatus: string,
  targetPlanReason: string | null,
  plannedSymbols: ReadonlySet<string>,
  sleeve: 'JEV_V58' | 'JEV_V59' = 'JEV_V58',
  v59Context?: V59DecisionAuditContext | null,
): AuditSkippedEntry[] => {
  const hasRejections = Object.keys(target.entryPlanRejections).length > 0
  const isBlocked = targetPlanStatus === 'BLOCKED'
  const isNoTrade = target.selectedSymbols.length === 0
  if (!hasRejections && !isBlocked && !isNoTrade) return []

  const reproduced =
    v59Context != null
      ? Result.succeed({ observation: v59Context.observation, plan: v59Context.plan })
      : reproduceJevTradingSignalBatchEvidence(target.evidence.observation, target.evidence.batchPlan)
  if (Result.isFailure(reproduced)) return []
  const { observation, plan } = reproduced.success
  const plannedOrders =
    v59Context != null
      ? Result.succeed(v59Context.skipCandidates)
      : xenonEntryOrders(observation, { graceMinutes: sleeve === 'JEV_V59' ? 2 : 0 })
  if (Result.isFailure(plannedOrders) || plannedOrders.success.length === 0) return []

  const portfolio = observation.portfolio
  const { observedAt, rangeEndAt } = observation.snapshot.manifest
  const barCloseAt = rangeEndAt
  const riskPolicy = portfolioRiskPolicyForProtocol(observation.protocol)
  const v59Capacity = sleeve === 'JEV_V59' ? entryCapacity(observation) : null
  const shortLiquidityPolicyV2 =
    sleeve === 'JEV_V59' ? shortLiquidityGatePolicyForProtocol(observation.protocol) : undefined
  const positions =
    portfolio !== undefined ? portfolio.brokerState.positions.filter((pos) => BigInt(pos.quantityAtoms) !== 0n) : []
  const heldSymbols = new Set(positions.map((pos) => pos.symbol))
  const equityMicros = portfolio !== undefined ? BigInt(portfolio.brokerState.account.equityMicros) : 0n
  const buyingPowerMicros = portfolio !== undefined ? BigInt(portfolio.brokerState.account.buyingPowerMicros) : 0n
  let heldGrossMicros = 0n
  let heldNetMicros = 0n
  let heldOpenRiskMicros = 0n
  const heldClusterDirectionCounts = new Map<string, number>()
  const openOrders = portfolio?.brokerState.orders ?? []
  if (equityMicros > 0n) {
    for (const position of positions) {
      const mv = BigInt(position.marketValueMicros)
      const absMv = mv < 0n ? -mv : mv
      const qtyAtoms = BigInt(position.quantityAtoms)
      const absQty = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
      const direction = qtyAtoms < 0n ? 'SHORT' : 'LONG'
      const expectedExitSide = direction === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
      heldGrossMicros += absMv
      heldNetMicros += direction === 'SHORT' ? -absMv : absMv
      const avgEntryMicros = BigInt(position.averageEntryPriceMicros)
      const matchingStops = openOrders
        .filter(
          (order) =>
            order.symbol === position.symbol &&
            order.side === expectedExitSide &&
            order.orderType === OrderType.StopLimit &&
            (order.status === OrderStatus.New ||
              order.status === OrderStatus.Pending ||
              order.status === OrderStatus.PartiallyFilled),
        )
        .map((order) => {
          const stopMarkStr = order.stopPriceMicros ?? order.limitPriceMicros
          const remainingAtoms =
            order.quantityAtoms === undefined
              ? absQty
              : BigInt(order.quantityAtoms) > BigInt(order.filledQuantityAtoms)
                ? BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
                : 0n
          if (stopMarkStr === undefined || stopMarkStr === null || remainingAtoms <= 0n || avgEntryMicros <= 0n)
            return null
          const stopMarkMicros = BigInt(stopMarkStr)
          const perShareRisk =
            direction === 'SHORT'
              ? stopMarkMicros > avgEntryMicros
                ? stopMarkMicros - avgEntryMicros
                : 0n
              : avgEntryMicros > stopMarkMicros
                ? avgEntryMicros - stopMarkMicros
                : 0n
          return { remainingAtoms, perShareRisk }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .sort((left, right) =>
          right.perShareRisk > left.perShareRisk ? 1 : right.perShareRisk < left.perShareRisk ? -1 : 0,
        )
      const unrealizedPnlMicros = BigInt(position.unrealizedPnlMicros)
      const underwaterLossMicros = unrealizedPnlMicros < 0n ? -unrealizedPnlMicros : 0n
      let coveredAtoms = 0n
      let remainingCoveredRiskMicros = 0n
      for (const stop of matchingStops) {
        if (coveredAtoms >= absQty) break
        const allocAtoms = absQty - coveredAtoms < stop.remainingAtoms ? absQty - coveredAtoms : stop.remainingAtoms
        coveredAtoms += allocAtoms
        const allocEntryRiskMicros = (allocAtoms * stop.perShareRisk + 999_999_999n) / 1_000_000_000n
        const allocUnderwaterLossMicros = underwaterLossMicros > 0n ? (underwaterLossMicros * allocAtoms) / absQty : 0n
        if (allocEntryRiskMicros > allocUnderwaterLossMicros) {
          remainingCoveredRiskMicros += allocEntryRiskMicros - allocUnderwaterLossMicros
        }
      }
      const uncoveredAtoms = absQty - coveredAtoms
      const fallbackPositionRiskMicros = (equityMicros * BigInt(riskPolicy.riskBudgetBps)) / 10_000n
      const uncoveredRiskMicros =
        uncoveredAtoms > 0n ? (fallbackPositionRiskMicros * uncoveredAtoms + absQty - 1n) / absQty : 0n
      heldOpenRiskMicros += remainingCoveredRiskMicros + uncoveredRiskMicros
      const cluster = portfolioRiskClusterForSymbol(position.symbol)
      if (cluster !== undefined) {
        const key = `${cluster}:${direction}`
        heldClusterDirectionCounts.set(key, (heldClusterDirectionCounts.get(key) ?? 0) + 1)
      }
    }
  }
  const maxAggregateOpenRiskMicros = (equityMicros * BigInt(riskPolicy.maxAggregateOpenRiskBps)) / 10_000n
  const remainingOpenRiskMicros =
    maxAggregateOpenRiskMicros > heldOpenRiskMicros ? maxAggregateOpenRiskMicros - heldOpenRiskMicros : 0n
  const maxPortfolioGrossMicros = (equityMicros * BigInt(riskPolicy.maxPortfolioGrossWeightBps)) / 10_000n
  const maxPortfolioNetMicros = (equityMicros * BigInt(riskPolicy.maxPortfolioNetDirectionalWeightBps)) / 10_000n
  const remainingGrossMicros =
    maxPortfolioGrossMicros > heldGrossMicros ? maxPortfolioGrossMicros - heldGrossMicros : 0n

  const availableSharesFor = (
    direction: 'LONG' | 'SHORT',
    entryPriceMicros: bigint,
    stopPriceMicros: bigint,
  ): bigint => {
    const netHeadroomMicros =
      direction === 'LONG'
        ? maxPortfolioNetMicros > heldNetMicros
          ? maxPortfolioNetMicros - heldNetMicros
          : 0n
        : maxPortfolioNetMicros + heldNetMicros > 0n
          ? maxPortfolioNetMicros + heldNetMicros
          : 0n
    const bpNotionalHeadroomMicros =
      buyingPowerMicros <= 0n ? 0n : direction === 'SHORT' ? (buyingPowerMicros * 2n) / 3n : buyingPowerMicros
    const grossNetHeadroomMicros = remainingGrossMicros < netHeadroomMicros ? remainingGrossMicros : netHeadroomMicros
    const exposureHeadroomMicros =
      grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
    if (exposureHeadroomMicros <= 0n) return 0n
    const perShareRiskMicros =
      direction === 'SHORT' ? stopPriceMicros - entryPriceMicros : entryPriceMicros - stopPriceMicros
    if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return 0n
    const maxRiskShares = remainingOpenRiskMicros / perShareRiskMicros
    const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
    return maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
  }

  const results: AuditSkippedEntry[] = []
  for (const order of plannedOrders.success) {
    if (targetPlanStatus === 'PLANNED' && plannedSymbols.has(order.symbol)) continue
    // On a PLANNED cycle that funded another symbol, non-rejected symbols are deferred to the next cycle.
    const inRejections = Object.prototype.hasOwnProperty.call(target.entryPlanRejections, order.symbol)
    const rejectionCode = target.entryPlanRejections[order.symbol]
    const selectedAndBlocked = targetPlanStatus !== 'PLANNED' && target.selectedSymbols.includes(order.symbol)
    if (!inRejections && !selectedAndBlocked && !(isNoTrade && !isBlocked)) continue

    let reason: EntrySkipReason = EntrySkipReason.OtherUnfunded
    let detail: string | undefined
    if (selectedAndBlocked) {
      reason = mapTargetPlanSkipReason(targetPlanReason)
      detail = targetPlanReason ?? undefined
    } else if (heldSymbols.has(order.symbol)) {
      reason = EntrySkipReason.AlreadyHeld
      detail = 'Position already open'
    } else if (v59Context != null && rejectionCode === 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS') {
      const candidate = plan.candidates.find((c) => c.symbol === order.symbol)
      const activeDecision = v59Context.activeBySymbol.get(order.symbol)
      const basketDropped = v59Context.basketDroppedReasons[order.symbol]
      if (
        !v59Context.usableBySymbol.has(order.symbol) &&
        candidate?.status === JevCandidatePlanStatus.Excluded &&
        candidate.reason !== JevEntryExclusion.DeterministicSignal
      ) {
        reason = mapBatchExclusionSkipReason(candidate.reason, order.side)
        detail = candidate.message
      } else if (!v59Context.usableBySymbol.has(order.symbol)) {
        reason = EntrySkipReason.JevUnavailable
        detail = 'Missing or unusable Jev receipt'
      } else if (activeDecision !== undefined && activeDecision !== null && !activeDecision.admitted) {
        reason = EntrySkipReason.JevVeto
        detail = activeDecision.rejectionReason ?? 'JEV_REJECTED'
      } else if (basketDropped !== undefined) {
        reason = EntrySkipReason.BasketUnpaired
        detail = basketDropped
      } else {
        reason = EntrySkipReason.JevVeto
        detail = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
      }
    } else {
      const candidate = plan.candidates.find((c) => c.symbol === order.symbol)
      if (
        candidate?.status === JevCandidatePlanStatus.Excluded &&
        candidate.reason !== JevEntryExclusion.DeterministicSignal
      ) {
        reason = mapBatchExclusionSkipReason(candidate.reason, order.side)
        detail = candidate.message
      } else if (v59Context != null && rejectionCode === 'NO_FUNDED_CANDIDATES') {
        const basketDropped = v59Context.basketDroppedReasons[order.symbol]
        const ctx = v59Context.featureContextBySymbol.get(order.symbol)
        const selfFunded =
          v59Capacity !== null && ctx !== undefined ? fundV59Order(observation, v59Capacity, order, ctx) : null
        if (
          basketDropped !== undefined &&
          selfFunded !== null &&
          Result.isSuccess(selfFunded) &&
          selfFunded.success !== null
        ) {
          reason = EntrySkipReason.BasketUnpaired
          detail = basketDropped
        } else if (selfFunded !== null && Result.isSuccess(selfFunded) && selfFunded.success !== null) {
          reason = EntrySkipReason.BasketUnpaired
          detail = 'Partner leg could not be funded'
        } else {
          const cluster = portfolioRiskClusterForSymbol(order.symbol)
          if (
            cluster !== undefined &&
            (heldClusterDirectionCounts.get(`${cluster}:${order.side}`) ?? 0) >= riskPolicy.maxSameDirectionPerCluster
          ) {
            reason = EntrySkipReason.ClusterCap
            detail = `Cluster ${cluster}:${order.side} cap reached`
          } else if (
            portfolio?.purpose === JevPurpose.Entry &&
            isSideInPostStopCooldown(
              portfolio.sessionStoppedSides,
              order.symbol,
              order.side,
              postStopCooldownWindowForProtocol(observation.protocol, observedAt),
            )
          ) {
            reason = EntrySkipReason.PostStopCooldown
            detail = 'Post-stop cooldown active'
          } else {
            const quote = observation.snapshot.latestQuotes[order.symbol]
            const lastBar = observation.snapshot.bars.findLast(
              (bar) =>
                bar.symbol === order.symbol && bar.final && Date.parse(bar.eventAt) === Date.parse(rangeEndAt) - 60_000,
            )
            if (quote === undefined || lastBar === undefined) {
              reason = EntrySkipReason.QuoteDrift
              detail = quote === undefined ? 'Missing latest quote' : 'Missing completed signal bar'
            } else if (order.side === 'SHORT') {
              const accountId = portfolio?.brokerState.account.accountId ?? ''
              if (
                equityClockSession(observedAt) !== 'regular' ||
                !equityShortIsEligible(
                  observation.equityShortEligibility?.[order.symbol],
                  accountId,
                  order.symbol,
                  observedAt,
                )
              ) {
                reason = EntrySkipReason.ShortIneligible
                detail = 'Equity short ineligible'
              } else {
                const bidAtoms = quantityFromNumber(quote.bidSize)
                const refPriceMicros = usdToMicros(lastBar.close)
                const plannedNotionalMicros = usdToMicros(order.notionalUsd)
                const plannedShares = refPriceMicros > 0n ? plannedNotionalMicros / refPriceMicros : 0n
                const gateV2 =
                  shortLiquidityPolicyV2 !== undefined && plannedShares > 0n
                    ? evaluateShortLiquidityGateV2(
                        {
                          symbol: order.symbol,
                          side: 'SHORT',
                          plannedQuantityAtoms: plannedShares * quantityScale,
                          plannedNotionalMicros,
                          prior1mVolumeShares: BigInt(Math.max(0, Math.floor(lastBar.volume))),
                          displayedBidQuantityAtoms: Result.isSuccess(bidAtoms) ? bidAtoms.success : null,
                          tightFreshQuoteConfirmed: true,
                          completedBarClosePriceMicros: refPriceMicros,
                        },
                        shortLiquidityPolicyV2,
                      )
                    : null
                if (gateV2 !== null && !gateV2.admitted) {
                  reason = EntrySkipReason.ShortBidDepth
                  detail = gateV2.rejectionReasons.join(', ')
                } else {
                  reason = EntrySkipReason.QuoteDrift
                  detail = 'Trade-anchored entry or bracket check rejected candidate'
                }
              }
            } else {
              reason = EntrySkipReason.QuoteDrift
              detail = 'Trade-anchored entry or bracket check rejected candidate'
            }
          }
        }
      } else if (candidate !== undefined && candidate.status !== JevCandidatePlanStatus.Excluded) {
        // Preserve OTHER_UNFUNDED for requested candidates outside v59 NO_FUNDED_CANDIDATES.
      } else {
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        if (
          cluster !== undefined &&
          (heldClusterDirectionCounts.get(`${cluster}:${order.side}`) ?? 0) >= riskPolicy.maxSameDirectionPerCluster
        ) {
          reason = EntrySkipReason.ClusterCap
          detail = `Cluster ${cluster}:${order.side} cap reached`
        } else if (
          portfolio?.purpose === JevPurpose.Entry &&
          isSideInPostStopCooldown(
            portfolio.sessionStoppedSides,
            order.symbol,
            order.side,
            postStopCooldownWindowForProtocol(observation.protocol, observedAt),
          )
        ) {
          reason = EntrySkipReason.PostStopCooldown
          detail = 'Post-stop cooldown active'
        } else {
          const quote = observation.snapshot.latestQuotes[order.symbol]
          const lastBar = observation.snapshot.bars.findLast(
            (bar) =>
              bar.symbol === order.symbol && bar.final && Date.parse(bar.eventAt) === Date.parse(rangeEndAt) - 60_000,
          )
          if (quote === undefined || lastBar === undefined) {
            reason = EntrySkipReason.QuoteDrift
            detail = quote === undefined ? 'Missing latest quote' : 'Missing completed signal bar'
          } else {
            const bracket = planXenonProtectiveBracket({
              symbol: order.symbol,
              side: order.side,
              refPriceMicros: usdToMicros(lastBar.close),
              stopBps: order.bracketMicros.stopDistanceBps,
              stopLimitSlippageBps: protectiveStopLimitSlippageBps(observation.protocol),
              entryLimitSlippageBps: observation.protocol.maximumEntryLimitSlippageBps,
              safetyTakeProfitBps: v58SafetyTakeProfitBps,
            })
            if (
              bracket === null ||
              bracket.safetyTakeProfitPriceMicros === null ||
              bracket.stopPriceMicros !== order.bracketMicros.stopPriceMicros ||
              bracket.stopLimitPriceMicros !== order.bracketMicros.stopLimitPriceMicros
            ) {
              reason = EntrySkipReason.QuoteDrift
              detail = 'Protective bracket drift from planned bar'
            } else {
              const availableShares = availableSharesFor(
                order.side,
                bracket.entryLimitPriceMicros,
                bracket.stopLimitPriceMicros,
              )
              const requestedShares = usdToMicros(order.notionalUsd) / bracket.entryLimitPriceMicros
              const shares = requestedShares < availableShares ? requestedShares : availableShares
              if (shares <= 0n || equityMicros <= 0n) {
                reason = EntrySkipReason.InsufficientHeadroom
                detail = 'Zero affordable shares under portfolio headroom'
              } else if (order.side === 'SHORT') {
                const accountId = portfolio?.brokerState.account.accountId ?? ''
                if (
                  equityClockSession(observedAt) !== 'regular' ||
                  !equityShortIsEligible(
                    observation.equityShortEligibility?.[order.symbol],
                    accountId,
                    order.symbol,
                    observedAt,
                  )
                ) {
                  reason = EntrySkipReason.ShortIneligible
                  detail = 'Equity short ineligible'
                } else {
                  const bidAtoms = quantityFromNumber(quote.bidSize)
                  if (Result.isSuccess(bidAtoms)) {
                    const depth = evaluateShortDisplayedBidDepthGate({
                      side: AlphaGateSide.Short,
                      plannedTargetQuantityAtoms: shares * quantityScale,
                      displayedBidQuantityAtoms: bidAtoms.success,
                    })
                    if (!depth.admitted) {
                      reason = EntrySkipReason.ShortBidDepth
                      detail = `Displayed bid depth below minimum (${depth.coverageBpsFloor ?? 'null'} bps / required ${depth.requiredCoverageBps} bps)`
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    const plannedNotionalMicros = usdToMicros(order.notionalUsd)
    const entryTag = order.tag as NonNullable<AuditSkippedEntry['xenonTag']>
    results.push({
      id: `${decisionHash}:${order.symbol}:${order.tag}`,
      sleeve,
      symbol: order.symbol,
      side: order.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy,
      xenonTag: entryTag,
      reason,
      ...(plannedNotionalMicros > 0n ? { plannedNotionalMicros: plannedNotionalMicros.toString() } : {}),
      barCloseAt,
      decidedAt: target.decidedAt,
      ...(detail === undefined ? {} : { detail }),
    })
  }
  return results
}

// A multi-symbol latch cannot identify this leg unless management scoped it.
const projectRelease = (target: JevExitTargetMaterial, symbol: string, strategyProtocolHash: string) => {
  const { portfolio, protocol } = target.evidence
  if (
    target.reason !== JevExitReason.ProtectionReleased ||
    target.symbols[0] !== symbol ||
    portfolio.purpose !== JevPurpose.Manage ||
    portfolio.exitRequestedAt === null ||
    (portfolio.entryIntentIds.length !== 1 && portfolio.managedSymbol !== symbol)
  )
    return undefined
  const plan = portfolio.exitPolicy.plans[symbol]
  const first = portfolio.entryFills.find((f) => f.symbol === symbol)
  if (first?.intentId === undefined || plan === undefined) return undefined
  return {
    cycleId: target.cycleId,
    strategyProtocolHash,
    symbol,
    entryHash: target.entryDecisionHash,
    entryId: first.intentId,
    parentId: first.brokerOrderId,
    exitRequestedAt: portfolio.exitRequestedAt,
    triggerReason: portfolio.profitExitRequested ? JevExitReason.ProfitTarget : 'UNAVAILABLE',
    ordersObservedAt: portfolio.brokerState.ordersObservedAt,
    planObservedAt: target.observedAt,
    ...jevMaximumHoldSchedule(first.occurredAt, plan, protocol),
  } as const
}
type ReleasePlan = NonNullable<ReturnType<typeof projectRelease>>

interface ProjectedExit {
  readonly reference: string
  readonly release?: ReleasePlan
}

export interface ProjectedAuditDecision {
  readonly verified: boolean
  readonly calendars: readonly Calendar[]
  readonly nextOpens: readonly string[]
  readonly protocol?: string
  readonly exits: readonly (readonly [string, ProjectedExit])[]
  readonly entries: readonly (typeof Entry.Type)[]
  readonly skippedEntries: readonly AuditSkippedEntry[]
  readonly jevEvaluations: readonly AuditJevEvaluation[]
  readonly entryBindings: readonly (readonly [string, string])[]
  readonly decisions: readonly (readonly [string, string])[]
  readonly v53ExitPlans: readonly (readonly [string, V53ExitPlan])[]
  readonly unverifiedIntentCount: number
}

export const projectAuditDecisionRow = (
  row: typeof DecisionRow.Type,
  account: string,
  date: string,
): ProjectedAuditDecision => {
  const empty: ProjectedAuditDecision = {
    verified: false,
    calendars: [],
    nextOpens: [],
    exits: [],
    entries: [],
    skippedEntries: [],
    jevEvaluations: [],
    entryBindings: [],
    decisions: [],
    v53ExitPlans: [],
    unverifiedIntentCount: 0,
  }
  const verified = verifyAuditDecision(row)
  const document = verified?.document
  const verifiedJevEvidence = verified?.verifiedJevEvidence
  if (
    document?.mode !== legacyExecutionAuthorityToken ||
    document.contentHash !== row.decision_hash ||
    document.createdAt !== row.created_at.toISOString() ||
    document.bindings.cycleId !== row.cycle_id ||
    document.bindings.accountId !== account ||
    (document.executionSession !== undefined && document.executionSession.executionSession.date !== date)
  ) {
    return empty
  }
  const calendars: Calendar[] = []
  const nextOpens: string[] = []
  const calendar = document.executionSession?.calendar
  if (calendar !== undefined && !isContinuousMarket(calendar)) {
    const sessions = regularEquitySessions(calendar)
    const regular = sessions.find((day) => day.date === date)
    const next = sessions.find((day) => day.date > date)
    if (regular !== undefined && next !== undefined) nextOpens.push(next.openAt)
    if (regular !== undefined) calendars.push({ openAt: regular.openAt, closeAt: regular.closeAt })
  }

  const target = document.strategyDecision
  const protocol = row.source === 'entry' ? document.bindings.strategyProtocolHash : undefined
  const base = {
    verified: true,
    calendars,
    nextOpens,
    ...(protocol === undefined ? {} : { protocol }),
  }
  if (row.source !== 'entry') {
    const exits: (readonly [string, ProjectedExit])[] = []
    for (const [index, leg] of document.targetPlan.intentTargets.entries()) {
      const intentId = document.orderedIntentIds[index]
      const reference = document.targetPlan.targets.find(({ symbol }) => symbol === leg.symbol)
      // Replans can retain the same strategy hash but quote a new reference for a distinct intent.
      if (intentId === undefined || reference === undefined) continue
      const key = JSON.stringify([document.bindings.strategyDecisionHash, intentId, leg.symbol])
      const release =
        target?.schemaVersion === 'bayn.jev-exit-target.v5' &&
        target.sessionDate === date &&
        target.cycleId === document.bindings.cycleId
          ? projectRelease(target, leg.symbol, document.bindings.strategyProtocolHash)
          : undefined
      exits.push([key, { reference: reference.referencePriceMicros, ...(release === undefined ? {} : { release }) }])
    }
    return { ...empty, ...base, exits }
  }
  if (target === undefined || !('sessionDate' in target) || target.sessionDate !== date) {
    return { ...empty, ...base }
  }
  let sleeve: typeof Entry.fields.sleeve.Type
  if (target.schemaVersion === 'bayn.jev-entry-target.v7') {
    const version = jevAuditSleeve(target.evidence.observation.protocol.schemaVersion)
    if (version === undefined) return { ...empty, ...base }
    sleeve = version
  } else {
    if (
      !document.dispatchable ||
      !('phase' in target) ||
      !auditableTargetVersions.has(target.schemaVersion) ||
      target.phase === IntradayAlphaPhase.OutsideWindow
    )
      return { ...empty, ...base }
    sleeve = target.phase
  }
  const isXenonSleeve = sleeve === 'JEV_V58' || sleeve === 'JEV_V59'
  let v59Context: V59DecisionAuditContext | null = null
  const jevEvaluations: AuditJevEvaluation[] = []
  const skippedEntries: AuditSkippedEntry[] = []
  if ((sleeve === 'JEV_V58' || sleeve === 'JEV_V59') && target.schemaVersion === 'bayn.jev-entry-target.v7') {
    v59Context =
      sleeve === 'JEV_V59'
        ? extractXenonV59DecisionAudit(
            document.bindings.cycleId,
            document.contentHash,
            target,
            document.dispatchable,
            document.targetPlan.status,
            verifiedJevEvidence,
          )
        : null
    if (v59Context !== null) jevEvaluations.push(...v59Context.jevEvaluations)
    const plannedSymbols = new Set(document.targetPlan.intentTargets.map((leg) => leg.symbol))
    skippedEntries.push(
      ...extractXenonSkippedEntries(
        document.contentHash,
        target,
        document.targetPlan.status,
        document.targetPlan.reason,
        plannedSymbols,
        sleeve,
        v59Context,
      ),
    )
  }
  if (!document.dispatchable || document.targetPlan.intentTargets.length === 0) {
    return { ...empty, ...base, jevEvaluations, skippedEntries }
  }
  const observation = target.evidence.observation
  const end = observation.manifest['rangeEndAt']
  const bars = decodeIntradayBarRows(observation.rows.bars)
  const signal = new Map<string, string>()
  if (typeof end === 'string' && Result.isSuccess(bars)) {
    for (const raw of bars.success) {
      if (Date.parse(raw.event_at) !== Date.parse(end) - 60_000) continue
      const bar = normalizeBar(raw)
      if (Result.isFailure(bar)) continue
      const price = priceNumberToMicros(bar.success.close, 'signal close', 'NEAREST')
      if (Result.isSuccess(price)) signal.set(bar.success.symbol, price.success.toString())
    }
  }
  const driftShadowComparison =
    target.schemaVersion === 'bayn.jev-entry-target.v7' ? evaluateRetainedEntryEvidenceDriftShadow(document) : undefined
  const entries: (typeof Entry.Type)[] = []
  const entryBindings: (readonly [string, string])[] = []
  const decisions: (readonly [string, string])[] = []
  const v53ExitPlans: (readonly [string, V53ExitPlan])[] = []
  let unverifiedIntentCount = 0
  for (const [index, leg] of document.targetPlan.intentTargets.entries()) {
    const id = document.orderedIntentIds[index]
    if (id === undefined) {
      unverifiedIntentCount++
      continue
    }
    entryBindings.push([JSON.stringify([document.contentHash, leg.symbol]), id])
    decisions.push([id, document.createdAt])
    const exitPlan = target.exitPolicy.plans[leg.symbol]
    // Broker stop orders may already reflect BE20. Keep the verified, pre-fill terms outside the audit.
    if (sleeve === 'JEV_V53' && exitPlan !== undefined) {
      const { stopPriceMicros, profitLimitPriceMicros } = exitPlan.levels
      v53ExitPlans.push([
        id,
        {
          decisionHash: document.contentHash,
          symbol: leg.symbol,
          stopPriceMicros,
          profitLimitPriceMicros,
        },
      ])
    }
    const planEntryLimitMicros =
      exitPlan === undefined
        ? null
        : 'minimumEntryPriceMicros' in exitPlan.levels
          ? exitPlan.levels.minimumEntryPriceMicros
          : exitPlan.levels.maximumEntryPriceMicros
    const xenonTag =
      isXenonSleeve &&
      exitPlan !== undefined &&
      'setup' in exitPlan.levels.source &&
      exitPlan.levels.source.setup === 'XENON_V2D'
        ? exitPlan.levels.source.tag
        : undefined
    const barCloseAt = isXenonSleeve
      ? (exitPlan?.levels.sourceEndAt ?? (typeof end === 'string' ? end : undefined))
      : undefined
    const decidedAt =
      isXenonSleeve && target.schemaVersion === 'bayn.jev-entry-target.v7' ? target.decidedAt : undefined
    const risk = document.deltaRisk[index]?.evaluation.decision
    const driftShadowSymbol = driftShadowComparison?.symbols.find((s) => s.symbol === leg.symbol)
    const evidenceDriftShadow: EntryEvidenceDriftShadow | undefined =
      driftShadowComparison !== undefined && driftShadowSymbol !== undefined
        ? {
            candidateId: driftShadowComparison.candidateId,
            policyHash: driftShadowComparison.candidatePolicyHash,
            comparisonHash: driftShadowComparison.contentHash,
            admitted: driftShadowComparison.shadowOutcome === 'ADMITTED',
            rejectionKind: driftShadowComparison.shadowRejectionKind,
            rejectedSymbol: driftShadowComparison.shadowRejectedSymbol,
            observationAnchorKind: driftShadowSymbol.evaluation?.observationAnchorKind ?? null,
            pricingAnchorKind: driftShadowSymbol.evaluation?.pricingAnchorKind ?? null,
            originatingSignalMinute: driftShadowSymbol.originatingSignalMinute,
          }
        : undefined
    entries.push({
      id,
      sleeve,
      symbol: leg.symbol,
      side: leg.side,
      quantityAtoms: leg.quantityAtoms,
      signalMicros: signal.get(leg.symbol) ?? null,
      referenceMicros:
        document.targetPlan.targets.find(({ symbol }) => symbol === leg.symbol)?.referencePriceMicros ?? null,
      planEntryLimitMicros,
      holdMinutes: exitPlan?.levels.maximumHoldingMinutes ?? null,
      ...(xenonTag === undefined ? {} : { xenonTag }),
      ...(barCloseAt === undefined ? {} : { barCloseAt }),
      ...(decidedAt === undefined ? {} : { decidedAt }),
      ...(isXenonSleeve && risk?.intentId === id && risk.outcome === RiskOutcome.Approved
        ? { riskExpiresAt: risk.expiresAt }
        : {}),
      ...(v59Context?.p2SingleLegShadow == null
        ? {}
        : {
            p2SingleLegShadowSelected:
              v59Context.p2SingleLegShadow.selectedSymbols.includes(leg.symbol) &&
              (leg.side === OrderSide.Buy
                ? (v59Context.p2SingleLegShadow.targetWeights[leg.symbol] ?? 0) > 0
                : (v59Context.p2SingleLegShadow.targetWeights[leg.symbol] ?? 0) < 0),
            ...(v59Context.p2SingleLegShadow.postInferencePolicyHash === null
              ? {}
              : { p2SingleLegShadowPolicyHash: v59Context.p2SingleLegShadow.postInferencePolicyHash }),
            p2SingleLegShadowRevisitedFilledWindow: isP2MidTag(xenonTag) && v59Context.hasFilledP2InWindow,
          }),
      ...(evidenceDriftShadow === undefined ? {} : { evidenceDriftShadow }),
    })
  }
  return {
    ...base,
    exits: [],
    entries,
    skippedEntries,
    jevEvaluations,
    entryBindings,
    decisions,
    v53ExitPlans,
    unverifiedIntentCount,
  }
}

export interface DecisionWorkerJob {
  readonly id: number
  readonly row: typeof DecisionRow.Type
  readonly account: string
  readonly date: string
}

export type DecisionWorkerReply = { readonly id: number } & (
  | { readonly ok: true; readonly value: ProjectedAuditDecision }
  | { readonly ok: false; readonly message: string }
)

const minWorkerRefCount = 4
const maxDecisionWorkers = 8
const decisionWorkerLimits = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
const decisionWorkerBytes = Object.values(decisionWorkerLimits).reduce((sum, size) => sum + size, 0) * 1024 ** 2

export const auditDecisionWorkerCount = (rows: number, cpus: number, availableBytes: number): number => {
  // Leave one worker's worth of headroom for the reader, including in-flight batches and structured clones.
  const slots = Math.floor(availableBytes / decisionWorkerBytes) - 1
  const count = Math.min(cpus, maxDecisionWorkers, rows, slots)
  return rows >= minWorkerRefCount && count > 1 ? count : 0
}

const decisionWorkerUrl = new URL(
  import.meta.url.endsWith('.ts')
    ? './live-profitability-audit-decision-worker.ts'
    : './live-profitability-audit-decision-worker.js',
  import.meta.url,
)

const decisionWorkerPath = (() => {
  try {
    return fileURLToPath(decisionWorkerUrl)
  } catch {
    return null
  }
})()

interface DecisionWorkerSlot {
  readonly worker: Worker
  unhealthy: boolean
}

const makeDecisionWorkerPool = (workerCount: number) =>
  Effect.gen(function* () {
    const slots: DecisionWorkerSlot[] = []
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await Promise.allSettled(
          slots.map(async (slot) => {
            await slot.worker.terminate()
            slot.worker.removeAllListeners()
          }),
        )
      }),
    )
    const available = yield* Queue.bounded<DecisionWorkerSlot>(workerCount)
    for (let i = 0; i < workerCount; i++) {
      const worker = yield* Effect.try({
        try: () =>
          new Worker(decisionWorkerUrl, {
            name: 'bayn-audit-decision-worker',
            env: {},
            resourceLimits: decisionWorkerLimits,
          }),
        catch: (cause) =>
          new AuditScopeError({
            message: `Audit decision worker could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      })
      const slot: DecisionWorkerSlot = { worker, unhealthy: false }
      worker.on('error', () => {
        slot.unhealthy = true
      })
      slots.push(slot)
      yield* Queue.offer(available, slot)
    }
    let nextId = 0
    const run = (row: typeof DecisionRow.Type, account: string, date: string) =>
      Effect.acquireUseRelease(
        Queue.take(available),
        (slot) =>
          Effect.callback<ProjectedAuditDecision, AuditScopeError>((resume) => {
            if (slot.unhealthy || slot.worker.threadId === -1) {
              resume(
                Effect.fail(new AuditScopeError({ message: `Audit decision worker became unavailable for ${date}` })),
              )
              return
            }
            const id = ++nextId
            let settled = false
            const cleanup = () => {
              slot.worker.off('message', onMessage)
              slot.worker.off('error', onError)
              slot.worker.off('exit', onExit)
            }
            const fail = (message: string) => {
              if (settled) return
              settled = true
              slot.unhealthy = true
              cleanup()
              resume(Effect.fail(new AuditScopeError({ message })))
            }
            const onMessage = (reply: DecisionWorkerReply) => {
              if (reply.id !== id || settled) return
              settled = true
              cleanup()
              if (reply.ok) resume(Effect.succeed(reply.value))
              else resume(Effect.fail(new AuditScopeError({ message: reply.message })))
            }
            const onError = (cause: Error) => fail(`Audit decision worker failed for ${date}: ${cause.message}`)
            const onExit = (code: number) => fail(`Audit decision worker exited unexpectedly (${code}) for ${date}`)
            slot.worker.on('message', onMessage)
            slot.worker.on('error', onError)
            slot.worker.on('exit', onExit)
            const job: DecisionWorkerJob = { id, row, account, date }
            try {
              slot.worker.postMessage(job)
            } catch (cause) {
              fail(
                `Audit decision worker dispatch failed for ${date}: ${cause instanceof Error ? cause.message : String(cause)}`,
              )
            }
            return Effect.sync(cleanup)
          }),
        (slot) => Queue.offer(available, slot),
      )
    return { run }
  })

const readDecisions = (
  sql: PgClient.PgClient,
  account: string,
  date: string,
  refs: readonly (typeof DecisionRef.Type)[],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const entries: (typeof Entry.Type)[] = []
      const skippedEntries: AuditSkippedEntry[] = []
      const seenSkippedIds = new Set<string>()
      const jevEvaluations: AuditJevEvaluation[] = []
      const seenJevEvalIds = new Set<string>()
      const calendars: Calendar[] = []
      const decisions = new Map<string, string>()
      const v53ExitPlans = new Map<string, V53ExitPlan>()
      const nextOpens = new Set<string>()
      const protocols = new Set<string>()
      const exits = new Map<string, ProjectedExit>()
      const entryBindings = new Map<string, string | null>()
      let unverifiedDecisions = 0

      const mergeProjection = (projected: ProjectedAuditDecision) => {
        if (!projected.verified) {
          unverifiedDecisions++
          return
        }
        calendars.push(...projected.calendars)
        for (const nextOpen of projected.nextOpens) nextOpens.add(nextOpen)
        if (projected.protocol !== undefined) protocols.add(projected.protocol)
        for (const [key, value] of projected.exits)
          exits.set(key, exits.has(key) ? { reference: value.reference } : value)
        for (const evaluation of projected.jevEvaluations) {
          if (seenJevEvalIds.has(evaluation.id)) continue
          seenJevEvalIds.add(evaluation.id)
          jevEvaluations.push(evaluation)
        }
        for (const skip of projected.skippedEntries) {
          if (seenSkippedIds.has(skip.id)) continue
          seenSkippedIds.add(skip.id)
          skippedEntries.push(skip)
        }
        unverifiedDecisions += projected.unverifiedIntentCount
        for (const [key, id] of projected.entryBindings) entryBindings.set(key, entryBindings.has(key) ? null : id)
        for (const [id, createdAt] of projected.decisions) decisions.set(id, createdAt)
        for (const [id, exitPlan] of projected.v53ExitPlans) v53ExitPlans.set(id, exitPlan)
        entries.push(...projected.entries)
      }

      const workerCount =
        decisionWorkerPath !== null && existsSync(decisionWorkerPath)
          ? auditDecisionWorkerCount(refs.length, availableParallelism(), process.availableMemory())
          : 0
      const pool = workerCount > 0 ? yield* makeDecisionWorkerPool(workerCount) : null
      const maxInFlight = pool === null ? 0 : workerCount * 2
      const inFlight: Fiber.Fiber<ProjectedAuditDecision, AuditScopeError>[] = []

      const drainOldest = (count: number) =>
        Effect.gen(function* () {
          for (let i = 0; i < count && inFlight.length > 0; i++) {
            const fiber = inFlight.shift()!
            mergeProjection(yield* Fiber.join(fiber))
          }
        })

      for (let offset = 0; offset < refs.length; offset += batchSize) {
        const batch = refs.slice(offset, offset + batchSize)
        if (pool !== null && inFlight.length + batch.length > maxInFlight) {
          yield* drainOldest(inFlight.length + batch.length - maxInFlight)
        }
        const rows = yield* auditSnapshot(sql)(readDecisionBatch(sql, batch))
        const pending = new Set(batch.map(decisionIdentity))
        for (const row of rows) {
          if (!pending.delete(decisionIdentity(row)))
            return yield* new AuditScopeError({
              message: `Retained decision identity changed during audit for ${date}`,
            })
          if (pool !== null) {
            inFlight.push(yield* Effect.forkScoped(pool.run(row, account, date)))
          } else {
            mergeProjection(projectAuditDecisionRow(row, account, date))
          }
        }
        if (pending.size !== 0)
          return yield* new AuditScopeError({ message: `Retained decisions disappeared during audit for ${date}` })
      }
      if (inFlight.length > 0) yield* drainOldest(inFlight.length)
      return {
        entries,
        skippedEntries,
        jevEvaluations,
        calendars,
        exits,
        unverifiedDecisions,
        entryBindings,
        decisions,
        v53ExitPlans,
        strategyProtocol: protocols.size === 1 ? [...protocols][0]! : null,
        strategyProtocols: [...protocols].sort(),
        nextOpen: nextOpens.size === 1 ? [...nextOpens][0]! : null,
      }
    }),
  )

const decodePositionEvidence = Schema.decodeUnknownResult(
  Schema.Struct({
    result: Schema.Literal('SUCCESS'),
    observedAt: UtcInstantSchema,
    positionMarks: JevPositionMarksSchema,
  }),
  strictParseOptions,
)
const samePositionMark = Schema.toEquivalence(JevPositionMarkSchema)

// Validate only the winning copy of each receipt. A malformed diagnostic invalidates
// the day's quote sample without changing the sealed controller or ledger evidence.
const readPositionMarks = (
  passes: Iterable<{ readonly at: string; readonly positionEvidence: unknown }>,
  startAt: string,
): readonly JevPositionMark[] | null => {
  const ticks = new Map<string, JevPositionMark>()
  for (const { at, positionEvidence } of passes) {
    const decoded = decodePositionEvidence(positionEvidence)
    if (Result.isFailure(decoded) || decoded.success.observedAt > at) return null
    for (const mark of decoded.success.positionMarks) {
      if (before(mark.eventAt, startAt) || mark.observedAt > decoded.success.observedAt) return null
      const key = `${mark.observedAt}:${mark.entryId}`
      const prior = ticks.get(key)
      if (prior !== undefined && !samePositionMark(prior, mark)) return null
      ticks.set(key, mark)
    }
  }
  return [...ticks.values()].sort(
    (a, b) => a.observedAt.localeCompare(b.observedAt) || a.entryId.localeCompare(b.entryId),
  )
}

type OriginEvidence = { readonly at: string; readonly originEvidence: unknown }
type BoundRelease = ReleasePlan & { readonly intentCreatedAt: string }
type TimedRelease = Omit<
  BoundRelease,
  'cycleId' | 'entryHash' | 'strategyProtocolHash' | 'symbol' | 'triggerReason'
> & {
  readonly triggerReason: JevExitReason | 'UNAVAILABLE'
  readonly triggerObservedAt?: string
  readonly cancelAcceptedAt?: string
}

const decodeOriginPass = Schema.decodeUnknownResult(RetainedAutonomousCyclePassObservationSchema, strictParseOptions)
const sameOrigin = Schema.toEquivalence(JevProtectionExitOriginSchema)

// The verified close contains only the request latch. Never reconstruct its original
// trigger from a schedule or from a sibling's cancellation.
export const bindReleaseOrigins = (
  releases: ReadonlyMap<string, BoundRelease>,
  passes: Iterable<OriginEvidence>,
  startAt: string,
  orders: readonly AuditOrder[],
  fills: readonly AuditFill[],
) => {
  const origins = new Map<string, { cycleId: string; origin: typeof JevProtectionExitOriginSchema.Type } | null>()
  for (const { at, originEvidence } of passes) {
    const decoded = decodeOriginPass(originEvidence)
    if (Result.isFailure(decoded)) continue
    const pass = decoded.success
    if (
      pass.result !== 'SUCCESS' ||
      pass.protectionReleaseCycleId === undefined ||
      pass.protectionExitOrigin === undefined ||
      pass.observedAt > at ||
      pass.protectionExitOrigin.observedAt < startAt
    )
      continue
    const { protectionReleaseCycleId: cycleId, protectionExitOrigin: origin } = pass
    const previous = origins.get(origin.entryId)
    if (previous === undefined) origins.set(origin.entryId, { cycleId, origin })
    else if (previous !== null && (previous.cycleId !== cycleId || !sameOrigin(previous.origin, origin)))
      origins.set(origin.entryId, null)
  }
  const timed = new Map<string, TimedRelease>()
  for (const [close, { cycleId, entryHash, strategyProtocolHash, symbol, ...plan }] of releases) {
    timed.set(close, plan)
    const candidate = origins.get(plan.entryId)
    if (candidate?.cycleId !== cycleId) continue
    const { origin } = candidate
    const child = orders.find((o) => o.id === origin.brokerOrderId)
    const entered = fills.filter((f) => f.orderId === plan.parentId)
    if (
      origin.strategyProtocolHash !== strategyProtocolHash ||
      origin.entryDecisionHash !== entryHash ||
      origin.symbol !== symbol ||
      origin.parentId !== plan.parentId ||
      origin.requestedAt !== plan.exitRequestedAt ||
      origin.acceptedAt > plan.planObservedAt ||
      (origin.reason === JevExitReason.ProfitTarget) !== (plan.triggerReason === JevExitReason.ProfitTarget) ||
      child?.protective !== true ||
      child.status !== OrderStatus.Canceled ||
      child.entryId !== plan.entryId ||
      child.parentId !== plan.parentId ||
      child.symbol !== symbol ||
      child.terminalAt === null ||
      before(child.terminalAt, origin.requestedAt) ||
      before(plan.ordersObservedAt, child.terminalAt) ||
      entered.length === 0 ||
      entered.some((f) => f.symbol !== symbol || before(origin.observedAt, f.at))
    )
      continue
    timed.set(close, {
      ...plan,
      triggerReason: origin.reason,
      triggerObservedAt: origin.observedAt,
      cancelAcceptedAt: origin.acceptedAt,
    })
  }
  return timed
}

const readController = (
  sql: PgClient.PgClient,
  date: string,
  { startAt, endAt }: typeof CutRow.Type,
  refs: readonly (typeof ControllerRef.Type)[],
  calendar: typeof Calendar.Type,
) =>
  Effect.gen(function* () {
    const passes = new Map<string, Omit<typeof ControllerPass.Type, 'id'> | null>()
    const origins = new Map<string, OriginEvidence>()
    const marked = new Map<string, { readonly at: string; readonly positionEvidence: unknown }>()
    let expectedSession: typeof Session.fields.expectedSession.Type = null
    for (let offset = 0; offset < refs.length; offset += controllerBatchSize) {
      const batch = refs.slice(offset, offset + controllerBatchSize)
      const expected = new Map(batch.map(({ id, version }) => [id, version]))
      const rows = yield* auditSnapshot(sql)(
        sql`
          WITH projected AS (
            SELECT e.observation_id,e.xmin::text AS version,e.controller_key,r.last_receipt_hash AS receipt,r.last_pass,
              CASE WHEN r.active AND r.expected_session->>'date'=${calendar === null ? date : null}
                THEN r.expected_session END AS "expectedSession",
              CASE WHEN e.recorded_at>=${startAt} AND r.last_receipt_hash IS NOT NULL AND jsonb_typeof(r.last_pass)='object'
                THEN r.completed_at::timestamptz END AS completed
            FROM execution_controller_observations e
            CROSS JOIN LATERAL jsonb_to_record(e.status) AS r(last_receipt_hash text,completed_at text,last_pass jsonb,active boolean,expected_session jsonb)
            WHERE e.observation_id=ANY(${batch.map(({ id }) => id)}::bigint[])
          )
          SELECT jsonb_build_object('id',observation_id::text,'version',version) AS observation,
            controller_key || ':' || receipt AS id, "expectedSession",
            to_char(completed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
            coalesce(completed>=${startAt} AND completed<${endAt},false) AS "inWindow",
            CASE WHEN last_pass->'positionMarks' IS NOT NULL THEN jsonb_build_object(
              'result',last_pass->'result','observedAt',last_pass->'observedAt','positionMarks',last_pass->'positionMarks'
            ) END AS "positionEvidence",
            CASE WHEN last_pass->'protectionExitOrigin' IS NOT NULL THEN jsonb_build_object(
              'result',last_pass->'result','observedAt',last_pass->'observedAt','outcome',last_pass->'outcome',
              'recoveryAction',last_pass->'recoveryAction','waitReason',last_pass->'waitReason',
              'protectionReleaseCycleId',last_pass->'protectionReleaseCycleId','protectionExitOrigin',last_pass->'protectionExitOrigin'
            ) END AS "originEvidence",
            coalesce(last_pass->>'brokerObservationFailure'='NO_ADMISSIBLE_CUT',false) AS "noAdmissibleCut",
            coalesce(last_pass->>'waitReason'='CLOSE_MARKET_DATA_UNAVAILABLE',false) AS "closeMarketDataUnavailable",
            coalesce(last_pass->>'waitReason'='CLOSE_WINDOW_EXPIRED',false) AS "closeWindowExpired"
          FROM projected ORDER BY observation_id
        `.pipe(read(ControllerRow)),
      )
      for (const {
        observation,
        id,
        at,
        inWindow,
        positionEvidence,
        originEvidence,
        expectedSession: schedule,
        ...pass
      } of rows) {
        if (expected.get(observation.id) !== observation.version)
          return yield* new AuditScopeError({ message: `Controller observation changed during audit for ${date}` })
        expected.delete(observation.id)
        if (schedule !== null) {
          if (
            expectedSession !== null &&
            (expectedSession.firstObservationAt !== schedule.firstObservationAt ||
              expectedSession.submissionCutoffAt !== schedule.submissionCutoffAt ||
              expectedSession.submissionOpenAt !== schedule.submissionOpenAt)
          )
            return yield* new AuditScopeError({ message: `Conflicting controller schedules for ${date}` })
          expectedSession = schedule
        }
        if (id === null || at === null) continue
        // Later copies take precedence, including a copy whose completion is outside the session cut.
        passes.set(id, inWindow ? { at, ...pass } : null)
        if (inWindow && positionEvidence !== null) marked.set(id, { at, positionEvidence })
        else marked.delete(id)
        if (inWindow && originEvidence !== null) origins.set(id, { at, originEvidence })
        else origins.delete(id)
      }
      if (expected.size > 0)
        return yield* new AuditScopeError({ message: `Controller observations disappeared during audit for ${date}` })
    }
    return {
      expectedSession,
      controller: [...passes].flatMap(([id, pass]) => (pass === null ? [] : [{ id, ...pass }])),
      positionMarks: readPositionMarks(marked.values(), startAt.toISOString()),
      origins: origins.values(),
    }
  })

const readReconciliationCut = (
  sql: PgClient.PgClient,
  account: string,
  date: string,
  { startAt, endAt }: typeof CutRow.Type,
  closeAt: string | undefined,
) =>
  Effect.gen(function* () {
    const [cut] = yield* sql`
      WITH latest AS (
        SELECT account_id, account_event_id, position_snapshot_id, reconciled_at, status, discrepancies
        FROM reconciliations WHERE account_id=${account} AND reconciled_at>=${startAt} AND reconciled_at<${endAt}
        ORDER BY reconciled_at DESC,reconciliation_id COLLATE "C" DESC LIMIT 1
      )
      SELECT p.snapshot_id AS id,to_char(r.reconciled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
        to_char(p.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "positionsAt",
        (r.status='EXACT' AND jsonb_array_length(r.discrepancies)=0) AS exact,
        p.position_count AS "positionCount",
        (r.account_event_id IS NOT NULL AND gap.covered) AS "coversActivity",
        CASE WHEN r.account_event_id IS NOT NULL AND gap.only_replacements
          THEN to_char(gap.last_seen AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS "lateReplacementAt"
      FROM latest r LEFT JOIN position_snapshots p
        ON p.account_id=r.account_id AND p.snapshot_id=r.position_snapshot_id
      CROSS JOIN LATERAL (
        SELECT count(*)=0 AS covered, max(e.observed_at) AS last_seen,
          bool_and((e.event_kind='ORDER' AND e.observed_at>=${endAt}
            AND o.status='REPLACED' AND o.filled_quantity_atoms=0) IS TRUE) AS only_replacements
        FROM broker_events e
        LEFT JOIN accounting_receipts receipt ON receipt.broker_event_id=e.event_id
        LEFT JOIN orders o USING (account_id,event_id)
        WHERE e.account_id=r.account_id AND e.occurred_at>=${startAt} AND e.occurred_at<${endAt}
          AND (
            (e.event_kind='FILL' AND (e.observed_at>r.reconciled_at OR e.occurred_at>p.observed_at OR receipt.recorded_at>r.reconciled_at))
            OR (e.event_kind='ORDER' AND e.observed_at>r.reconciled_at AND NOT EXISTS (
              SELECT 1 FROM orders late_o
              JOIN orders prior_o ON prior_o.account_id=late_o.account_id AND prior_o.broker_order_id=late_o.broker_order_id
              JOIN broker_events prior_e ON prior_e.event_id=prior_o.event_id
              WHERE late_o.event_id=e.event_id
                AND prior_e.account_id=e.account_id AND prior_e.event_kind='ORDER' AND prior_e.observed_at<=r.reconciled_at
                AND right(late_o.broker_updated_at, 4)='000Z' AND right(prior_o.broker_updated_at, 4)<>'000Z'
                AND (prior_o.broker_updated_at::timestamptz=late_o.broker_updated_at::timestamptz
                  OR left(prior_o.broker_updated_at, 26)=left(late_o.broker_updated_at, 26))
                AND prior_o.schema_version=late_o.schema_version
                AND prior_o.client_order_id=late_o.client_order_id
                AND prior_o.intent_id IS NOT DISTINCT FROM late_o.intent_id
                AND prior_o.symbol=late_o.symbol
                AND prior_o.side=late_o.side
                AND prior_o.order_type=late_o.order_type
                AND prior_o.time_in_force=late_o.time_in_force
                AND prior_o.quantity_atoms IS NOT DISTINCT FROM late_o.quantity_atoms
                AND prior_o.notional_micros IS NOT DISTINCT FROM late_o.notional_micros
                AND prior_o.filled_quantity_atoms=late_o.filled_quantity_atoms
                AND prior_o.limit_price_micros IS NOT DISTINCT FROM late_o.limit_price_micros
                AND prior_o.stop_price_micros IS NOT DISTINCT FROM late_o.stop_price_micros
                AND prior_o.parent_broker_order_id IS NOT DISTINCT FROM late_o.parent_broker_order_id
                AND prior_o.status=late_o.status
            ))
          )
      ) gap
    `.pipe(read(SessionCut))
    if (cut === undefined) return undefined
    const { lateReplacementAt, ...day } = cut
    if (
      lateReplacementAt === null ||
      !day.exact ||
      day.positionCount !== 0 ||
      closeAt === undefined ||
      day.positionsAt === null ||
      day.positionsAt < closeAt ||
      day.positionsAt > day.at
    )
      return day

    const [proof] = yield* sql`
      WITH latest AS (
        SELECT account_id, account_event_id, position_snapshot_id, reconciled_at, status, discrepancies
        FROM reconciliations WHERE account_id=${account}
          AND reconciled_at >= ((${date}::date + 1)::timestamp AT TIME ZONE 'America/New_York')
          AND reconciled_at < ((${date}::date + 1 + TIME '09:30') AT TIME ZONE 'America/New_York')
          AND reconciled_at <= transaction_timestamp()
        ORDER BY reconciled_at DESC,reconciliation_id COLLATE "C" DESC LIMIT 1
      )
      SELECT p.snapshot_id AS id,to_char(r.reconciled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
        to_char(p.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "positionsAt",
        (r.status='EXACT' AND jsonb_array_length(r.discrepancies)=0) AS exact,
        p.position_count AS "positionCount",
        (p.observed_at BETWEEN ${lateReplacementAt}::timestamptz AND r.reconciled_at
          AND NOT EXISTS (
            SELECT 1 FROM broker_events e WHERE e.account_id=r.account_id AND e.event_kind IN ('ORDER','FILL')
              AND e.occurred_at BETWEEN ${endAt} AND r.reconciled_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM broker_fee_accounting f WHERE f.account_id=r.account_id AND f.fee_date=${date}::date
              AND (f.posted_at IS NULL OR f.posted_at>r.reconciled_at OR f.first_observed_at>r.reconciled_at)
          )) AS "coversActivity"
      FROM latest r
      JOIN account_snapshots a ON a.account_id=r.account_id AND a.event_id=r.account_event_id
      JOIN position_snapshots p ON p.account_id=r.account_id AND p.snapshot_id=r.position_snapshot_id
      WHERE a.cash_micros=a.equity_micros AND p.position_count=0
    `.pipe(read(ReconciliationCut))
    return proof?.exact && proof.coversActivity ? proof : day
  })

const readSession = (
  sql: PgClient.PgClient,
  account: string,
  date: string,
  controllerKeys: readonly string[],
  { startAt, endAt }: typeof CutRow.Type,
  refs: readonly (typeof DecisionRef.Type)[],
  {
    entries,
    skippedEntries,
    jevEvaluations,
    calendars,
    exits,
    unverifiedDecisions,
    entryBindings,
    strategyProtocols,
  }: Effect.Success<ReturnType<typeof readDecisions>>,
) =>
  Effect.gen(function* () {
    // A delayed commit can add a decision stamped before the frozen cut. Do not mix that ledger with an older inventory.
    const confirmedRefs = yield* readDecisionRefs(sql, account, date, endAt)
    if (JSON.stringify(confirmedRefs.map(decisionIdentity)) !== JSON.stringify(refs.map(decisionIdentity)))
      return yield* new AuditScopeError({ message: `Retained decision inventory changed during audit for ${date}` })

    const [missing] = yield* sql`
      SELECT count(*)::integer AS count FROM broker_events e LEFT JOIN fills f USING (event_id)
      WHERE e.account_id=${account} AND e.event_kind='FILL' AND e.occurred_at>=${startAt}
        AND e.occurred_at<${endAt} AND f.event_id IS NULL
    `.pipe(read(Schema.Struct({ count: Session.fields.missingFillEvents })))
    if (missing === undefined)
      return yield* new AuditScopeError({ message: `Fill coverage was unavailable for ${date}` })

    const preparation = yield* sql`
      SELECT DISTINCT scope_text::jsonb #>> '{providerSession,regularOpenAt}' AS "openAt",
        scope_text::jsonb #>> '{providerSession,regularCloseAt}' AS "closeAt"
      FROM intraday_alpha_baseline_preparations
      WHERE account_id=${account} AND session_date=${date}::date AND recorded_at<${endAt}
    `.pipe(read(Calendar))
    const calendar = [...calendars, ...preparation].find((item) => item !== null)
    if (
      calendar !== undefined &&
      [...calendars, ...preparation].some(
        (item) => item?.openAt !== calendar.openAt || item.closeAt !== calendar.closeAt,
      )
    )
      return yield* new AuditScopeError({ message: `Conflicting provider regular-session bounds for ${date}` })

    const timedFills = yield* sql`
      SELECT f.fill_id AS id,f.broker_order_id AS "orderId",f.symbol,f.side,
        f.source_timestamp AS at,
        to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt",
        CASE WHEN r.recorded_at IS NOT NULL AND e.observed_at IS NOT NULL
          THEN to_char(greatest(r.recorded_at,e.observed_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "availableAt",
        f.quantity_atoms::text AS "quantityAtoms",f.price_atoms::text AS "priceAtoms",f.fee_micros::text AS "feeMicros",
        CASE WHEN r.receipt_id IS NOT NULL AND t.account_id=f.account_id AND t.symbol=f.symbol
          AND t.side=f.side AND t.quantity_atoms=f.quantity_atoms AND t.price_atoms=f.price_atoms
          AND t.fee_micros=f.fee_micros AND t.occurred_at=e.occurred_at
          AND r.intent_id IS NOT DISTINCT FROM t.intent_id
          AND (f.intent_id IS NULL OR t.intent_id IS NOT DISTINCT FROM f.intent_id)
          THEN t.realized_pnl_micros::text END AS "realizedMicros"
      FROM fills f JOIN broker_events e USING (event_id)
      LEFT JOIN accounting_transactions t ON t.broker_event_id=f.event_id
      LEFT JOIN accounting_receipts r ON r.broker_event_id=f.event_id
      WHERE f.account_id=${account} AND e.occurred_at>=${startAt} AND e.occurred_at<${endAt}
        AND f.symbol NOT LIKE '%/%'
    `.pipe(read(TimedFill))
    const available = new Map(timedFills.map((f) => [f.id, f.availableAt]))
    const fillObserved = new Map(timedFills.map((f) => [f.id, f.observedAt]))
    const fills = timedFills.map(({ availableAt: _, observedAt: _observedAt, ...fill }) => fill)

    const storedOrders = yield* sql`
      WITH history AS MATERIALIZED (
        SELECT o.*,e.occurred_at,e.observed_at,e.source_sequence
        FROM orders o JOIN broker_events e USING (event_id)
        WHERE o.account_id=${account} AND e.occurred_at<${endAt} AND o.symbol NOT LIKE '%/%'
      ), latest AS (
        SELECT DISTINCT ON (broker_order_id) *,
          min(observed_at) OVER (PARTITION BY broker_order_id,broker_updated_at COLLATE "C",status) AS first_seen
        FROM history ORDER BY broker_order_id,broker_updated_at COLLATE "C" DESC,source_sequence DESC
      ), first AS (
        SELECT DISTINCT ON (broker_order_id) * FROM history
        ORDER BY broker_order_id,broker_updated_at COLLATE "C",source_sequence
      )
      SELECT o.broker_order_id AS id, o.parent_broker_order_id AS "parentId", o.symbol,o.side,o.order_type AS type,
        o.status,o.quantity_atoms::text AS "quantityAtoms",f.limit_price_micros::text AS "limitMicros",
        o.stop_price_micros::text AS "stopMicros",NULL::text AS "exitReferenceMicros",NULL::text AS "entryId",
        coalesce(to_char(submission.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),f.broker_updated_at) AS "openedAt",
        to_char(submission.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submitStartedAt",
        to_char(submission.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "brokerAckAt",
        CASE WHEN o.status NOT IN ('NEW','PENDING','PARTIALLY_FILLED')
          THEN o.broker_updated_at END AS "terminalAt",
        (o.parent_broker_order_id IS NOT NULL OR coalesce(m.protection->>'_tag','') IN
          ('Oco','EquityShortOco','StopLimit','EquityShortStopLimit')) AS protective,
        to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "intentCreatedAt",
        CASE WHEN o.status='CANCELED'
          THEN to_char(o.first_seen AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS "canceledObservedAt",
        m.intent_id AS "intentId",m.decision_hash AS "strategyDecisionHash",
        m.protection->>'entryDecisionHash' AS "protectionEntryHash"
      FROM latest o JOIN first f USING (broker_order_id)
      LEFT JOIN latest parent ON parent.broker_order_id=o.parent_broker_order_id
      LEFT JOIN intents m ON m.account_id=o.account_id AND m.intent_id=coalesce(o.intent_id,parent.intent_id)
      LEFT JOIN LATERAL (
        SELECT min(occurred_at) FILTER (WHERE event_type='SUBMIT_STARTED' AND occurred_at<=f.occurred_at) AS started_at,
          min(occurred_at) FILTER (WHERE event_type='SUBMIT_ACCEPTED' AND occurred_at<${endAt}) AS accepted_at
        FROM mutation_events
        WHERE intent_id=m.intent_id AND event_type IN ('SUBMIT_STARTED','SUBMIT_ACCEPTED')
          AND occurred_at<${endAt} AND o.parent_broker_order_id IS NULL
      ) submission ON true
      WHERE o.occurred_at>=${startAt} OR o.status IN ('NEW','PENDING','PARTIALLY_FILLED')
        OR o.broker_order_id=ANY(${fills.map(({ orderId }) => orderId)}::text[])
    `.pipe(read(StoredOrder))
    const entriesById = new Set(entries.map(({ id }) => id))
    const canceledObserved = new Map<string, string>()
    const releases = new Map<string, BoundRelease>()
    const orders = storedOrders.map(
      ({
        intentId,
        strategyDecisionHash,
        protectionEntryHash,
        submitStartedAt,
        brokerAckAt,
        intentCreatedAt,
        canceledObservedAt,
        ...order
      }) => {
        if (canceledObservedAt !== null) canceledObserved.set(order.id, canceledObservedAt)
        const exit = exits.get(JSON.stringify([strategyDecisionHash, intentId, order.symbol]))
        if (!order.protective && exit?.release !== undefined && intentCreatedAt !== null) {
          const plan = exit.release
          const entryId = entryBindings.get(JSON.stringify([plan.entryHash, order.symbol]))
          if (entryId === plan.entryId) releases.set(order.id, { ...plan, intentCreatedAt })
        }
        return {
          ...order,
          ...(submitStartedAt === undefined || submitStartedAt === null ? {} : { submitStartedAt }),
          ...(brokerAckAt === undefined || brokerAckAt === null ? {} : { brokerAckAt }),
          entryId:
            intentId !== null && entriesById.has(intentId)
              ? intentId
              : (entryBindings.get(JSON.stringify([protectionEntryHash, order.symbol])) ?? null),
          // A child's trigger or profit limit is a precommitted exit benchmark, not its execution price.
          exitReferenceMicros: order.protective ? (order.stopMicros ?? order.limitMicros) : (exit?.reference ?? null),
        }
      },
    )

    const stopSymbols = [
      ...new Set(
        orders.filter((row) => row.protective && row.type === OrderType.StopLimit).map(({ symbol }) => symbol),
      ),
    ]
    const positionMarks =
      stopSymbols.length === 0
        ? []
        : yield* sql`
      SELECT p.symbol,
        to_char(s.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        p.quantity_atoms::text AS "quantityAtoms",p.market_price_micros::text AS "priceMicros"
      FROM position_snapshots s JOIN positions p USING (snapshot_id,account_id)
      WHERE s.account_id=${account} AND s.observed_at>=${startAt} AND s.observed_at<${endAt}
        AND p.symbol=ANY(${stopSymbols}::text[]) AND p.quantity_atoms<>0 AND p.market_price_micros>0
    `.pipe(read(Session.fields.positionMarks.value))

    const openingPositions = yield* sql`
      WITH movements AS (
        SELECT symbol,quantity_delta_atoms AS quantity FROM accounting_transactions
        WHERE account_id=${account} AND occurred_at<${startAt}
        UNION ALL SELECT symbol,-quantity_atoms FROM broker_inventory_debits
        WHERE account_id=${account} AND posted AND effective_at<${startAt}
      )
      SELECT symbol,sum(quantity)::text AS "quantityAtoms"
      FROM movements WHERE symbol NOT LIKE '%/%' GROUP BY symbol HAVING sum(quantity)<>0
    `.pipe(read(Session.fields.openingPositions.value))
    const [equity] = yield* sql`
      SELECT CASE WHEN a.equity_micros>0 THEN a.equity_micros::text END AS equity
      FROM account_snapshots a JOIN broker_events e USING (event_id)
      WHERE a.account_id=${account} AND e.occurred_at<=${calendar?.openAt ?? startAt}::timestamptz
        AND e.occurred_at>=${startAt}::timestamptz - interval '4 days'
      ORDER BY e.occurred_at DESC,e.source_sequence DESC LIMIT 1
    `.pipe(read(Schema.Struct({ equity: Session.fields.openingEquityMicros })))
    const reconciliationCut = yield* readReconciliationCut(sql, account, date, { startAt, endAt }, calendar?.closeAt)
    let reconciliation: typeof Session.fields.reconciliation.Type = null
    if (reconciliationCut !== undefined) {
      const { id, ...bound } = reconciliationCut
      const positions =
        id === null
          ? []
          : yield* sql`
        SELECT symbol,quantity_atoms::text AS "quantityAtoms",unrealized_pnl_micros::text AS "unrealizedMicros"
        FROM positions WHERE snapshot_id=${id} AND account_id=${account}
      `.pipe(read(PositionRows.value))
      reconciliation = { ...bound, positions }
    }

    // Controller payloads are large. Capture their row identities with the ledger before reading the payloads in batches.
    const controllerRefs = yield* sql`
      WITH retained AS (
        SELECT observation_id,xmin FROM execution_controller_observations
        WHERE controller_key=ANY(${controllerKeys}::text[]) AND recorded_at>=${startAt} AND recorded_at<${endAt}
        UNION ALL
        -- A complete outage can leave the final prediction from the preceding day as the sole schedule.
        SELECT prior.* FROM unnest(${calendar === undefined ? controllerKeys : []}::text[]) AS owner(key)
        CROSS JOIN LATERAL (
          SELECT observation_id,xmin FROM execution_controller_observations
          WHERE controller_key=owner.key AND recorded_at<${startAt}
          ORDER BY recorded_at DESC, observation_id DESC LIMIT 1
        ) AS prior
      )
      SELECT observation_id::text AS id,xmin::text AS version FROM retained ORDER BY observation_id
    `.pipe(read(ControllerRef))

    const [fees] = yield* sql`
      SELECT coalesce(-sum(net_amount_micros) FILTER (WHERE posted_at IS NOT NULL),0)::text AS "postedFeeDebitMicros",
        count(*) FILTER (WHERE posted_at IS NULL)::integer AS "pendingFees"
      FROM broker_fee_accounting WHERE account_id=${account} AND fee_date=${date}::date
        AND NOT (data ? 'coinDebit') AND data->>'cryptoCashFee' IS DISTINCT FROM 'true'
    `.pipe(
      read(
        Schema.Struct({
          postedFeeDebitMicros: Session.fields.postedFeeDebitMicros,
          pendingFees: Session.fields.pendingFees,
        }),
      ),
    )

    const observations = yield* sql`
      SELECT o.content_hash AS key
      FROM autonomous_cycles c JOIN intraday_candidate_observations o USING (cycle_id)
      WHERE c.account_id=${account} AND c.execution_session_date=${date}::date AND o.observed_at<${endAt}
      ORDER BY o.content_hash
    `.pipe(readBrokerKeys)

    const entryIds = entries.map(({ id }) => id)
    const intentOutcomes =
      entryIds.length === 0
        ? []
        : yield* sql`
      SELECT intent_id AS id, terminal_outcome AS "terminalOutcome"
      FROM intents
      WHERE account_id=${account} AND intent_id=ANY(${entryIds}::text[])
        AND terminal_outcome IS NOT NULL AND updated_at<${endAt}
    `.pipe(
            read(
              Schema.Struct({
                id: Entry.fields.id,
                terminalOutcome: Schema.NullOr(Schema.Enum(TerminalOutcome)),
              }),
            ),
          )
    const outcomeByIntentId = new Map(intentOutcomes.map((row) => [row.id, row.terminalOutcome]))
    const attributedEntries = entries.map((entry) => {
      const outcome = outcomeByIntentId.get(entry.id)
      return outcome === undefined || outcome === null ? entry : { ...entry, intentTerminalOutcome: outcome }
    })

    const sessionEnd = endAt.toISOString()
    return {
      date,
      dayStartAt: startAt.toISOString(),
      asOf: reconciliation !== null && reconciliation.at > sessionEnd ? reconciliation.at : sessionEnd,
      calendar: calendar ?? null,
      openingEquityMicros: equity?.equity ?? null,
      openingPositions,
      positionMarks,
      reconciliation,
      entries: attributedEntries,
      ...(skippedEntries.length > 0 ? { skippedEntries } : {}),
      ...(jevEvaluations.length > 0 ? { jevEvaluations } : {}),
      orders,
      fills,
      available,
      exitTiming: { releases, fillObserved, canceledObserved },
      controllerRefs,
      observations: observations.map(({ key }) => key),
      postedFeeDebitMicros: fees?.postedFeeDebitMicros ?? '0',
      pendingFees: fees?.pendingFees ?? 0,
      missingFillEvents: missing.count,
      unverifiedDecisions,
      ...(strategyProtocols.length > 0 ? { strategyProtocolHashes: strategyProtocols } : {}),
    }
  })

const Market = Session.fields.market

const readMarket = (
  sql: PgClient.PgClient,
  date: string,
  { startAt, endAt }: typeof CutRow.Type,
  observations: readonly string[],
  symbols: readonly string[],
  includeQuotes: boolean,
) =>
  Effect.gen(function* () {
    const bars = new Map<string, typeof Market.fields.bars.value.Type>()
    const quotes = new Map<string, typeof Market.fields.quotes.value.Type>()
    for (let offset = 0; offset < observations.length; offset += marketBatchSize) {
      const batch = observations.slice(offset, offset + marketBatchSize)
      const market = yield* auditSnapshot(sql)(
        Effect.gen(function* () {
          const [observed] = yield* sql`
            SELECT count(*)::integer AS count FROM intraday_candidate_observations
            WHERE content_hash=ANY(${batch}::text[])
          `.pipe(read(Schema.Struct({ count: Schema.Int })))
          if (observed?.count !== batch.length)
            return yield* new AuditScopeError({ message: `Retained market observations disappeared for ${date}` })
          // Observation payloads are append-only. Read the exact inventory captured with the ledger.
          const bars = yield* sql`
      SELECT DISTINCT raw->>'symbol' AS symbol,
        to_char((raw->>'event_at')::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
        raw->>'feed' AS feed, round((raw->>'close')::numeric * 1000000)::text AS "closeMicros"
      FROM intraday_candidate_observations o
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.payload #> '{rows,bars}','[]'::jsonb)) raw
      WHERE o.content_hash=ANY(${batch}::text[])
        AND raw->>'symbol'=ANY(${symbols}::text[]) AND raw->>'feed' IN ('iex','sip')
        AND raw->>'market_session'='regular' AND raw->>'is_final' IN ('1','true')
    `.pipe(read(Market.fields.bars.value))
          const quotes = includeQuotes
            ? yield* sql`
      SELECT DISTINCT raw->>'symbol' AS symbol,raw->>'event_at' AS at,raw->>'feed' AS feed,
        raw->>'ingested_at' AS "ingestedAt", (raw->>'bid_size')::double precision AS "bidShares",
        (raw->>'ask_size')::double precision AS "askShares",
        CASE WHEN (raw->>'bid_size')::numeric>0 THEN round((raw->>'bid_price')::numeric * 1000000)::text END AS "bidMicros",
        CASE WHEN (raw->>'ask_size')::numeric>0 THEN round((raw->>'ask_price')::numeric * 1000000)::text END AS "askMicros"
      FROM intraday_candidate_observations o
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.payload #> '{rows,quotes}','[]'::jsonb)) raw
      WHERE o.content_hash=ANY(${batch}::text[])
        AND raw->>'symbol'=ANY(${symbols}::text[]) AND raw->>'feed' IN ('iex','sip')
        AND (raw->>'event_at')::timestamptz>=${startAt} AND (raw->>'event_at')::timestamptz<${endAt}
    `.pipe(read(Market.fields.quotes.value))
            : []
          return { bars, quotes }
        }),
      )
      for (const row of market.bars) bars.set(JSON.stringify([row.symbol, row.at, row.feed, row.closeMicros]), row)
      for (const row of market.quotes) {
        // Repeated snapshots of the same market event must preserve its earliest valid arrival.
        const { symbol, at, feed, bidMicros, askMicros, bidShares, askShares } = row
        const key = JSON.stringify([symbol, at, feed, bidMicros, askMicros, bidShares, askShares])
        const prior = quoteArrival(quotes.get(key))
        const arrival = quoteArrival(row)
        if (prior === null || (arrival !== null && before(arrival, prior))) quotes.set(key, row)
      }
    }
    return { bars: [...bars.values()], quotes: [...quotes.values()] }
  })

const readControllerKeys = (sql: PgClient.PgClient, account: string, environment: BrokerEnvironment) =>
  auditSnapshot(sql)(
    Effect.gen(function* () {
      const retained = yield* sql`
        SELECT DISTINCT broker_identity_hash AS key FROM authority_generations
        WHERE account_id=${account} AND broker_environment=${environment} AND broker_identity_hash IS NOT NULL
      `.pipe(readBrokerKeys)
      const grants =
        environment === BrokerEnvironment.Live
          ? yield* sql`
            SELECT DISTINCT broker_identity_hash AS key FROM live_capital_grants
            WHERE account_id=${account} AND broker_environment='live' AND schema_version='bayn.live-capital-grant.v1'
          `.pipe(readBrokerKeys)
          : []
      const keys = [...new Set([...retained, ...grants].map(({ key }) => key))]
      if (keys.length === 0)
        return yield* new AuditScopeError({
          message: `No retained ${environment} broker binding for the configured account`,
        })
      return keys
    }),
  )

export const readTimedProfitability = (
  sql: PgClient.PgClient,
  account: string,
  dates: readonly string[],
  environment: BrokerEnvironment,
) =>
  Effect.gen(function* () {
    const keys = yield* readControllerKeys(sql, account, environment)
    const sessions = yield* Effect.forEach(dates, (date) =>
      Effect.gen(function* () {
        const initial = yield* auditSnapshot(sql)(
          Effect.gen(function* () {
            const [cut] = yield* readCut(sql, date)
            if (cut === undefined || cut.endAt < cut.startAt) return null
            const refs = yield* readDecisionRefs(sql, account, date, cut.endAt)
            return { cut, refs }
          }),
        )
        if (initial === null) return null
        const { cut, refs } = initial
        const decisions = yield* readDecisions(sql, account, date, refs)
        const { observations, controllerRefs, available, exitTiming, ...session } = yield* auditSnapshot(sql)(
          readSession(sql, account, date, keys, cut, refs, decisions),
        )
        const { positionMarks, origins, ...timing } = yield* readController(
          sql,
          date,
          cut,
          controllerRefs,
          session.calendar,
        )
        const marketSymbols = [
          ...new Set([
            'QQQ',
            'SMH',
            ...session.entries.map(({ symbol }) => symbol),
            ...session.orders.map(({ symbol }) => symbol),
          ]),
        ]
        const market = yield* readMarket(sql, date, cut, observations, marketSymbols, session.orders.length > 0)
        return {
          session: { ...session, ...timing, market },
          clocks: {
            // Absence means no retained quotes. Null flags invalid evidence.
            ...(positionMarks?.length === 0 ? {} : { positionMarks }),
            available,
            ...(exitTiming.releases.size > 0 && {
              exitTiming: {
                ...exitTiming,
                releases: bindReleaseOrigins(
                  exitTiming.releases,
                  origins,
                  cut.startAt.toISOString(),
                  session.orders,
                  session.fills,
                ),
              },
            }),
            decisions: decisions.decisions,
            entryBindings: decisions.entryBindings,
            v53ExitPlans: decisions.v53ExitPlans,
            nextOpen: decisions.nextOpen,
            strategyProtocol: decisions.strategyProtocol,
          },
        }
      }),
    )
    const rows = sessions.filter((row) => row !== null)
    return {
      input: {
        schemaVersion: 'bayn.live-profitability-evidence.v3' as const,
        sessions: rows.map((row) => row.session),
      },
      clocks: new Map(rows.map((row) => [row.session.date, row.clocks])),
    }
  })

export type AuditClocks = NonNullable<
  ReturnType<Effect.Success<ReturnType<typeof readTimedProfitability>>['clocks']['get']>
>

// Keep the sidecar out of the immutable v3 audit evidence and qualification hashes.
export const readProfitability = (...args: Parameters<typeof readTimedProfitability>) =>
  readTimedProfitability(...args).pipe(Effect.map(({ input }) => input))
