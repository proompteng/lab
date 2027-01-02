import { Data, Redacted, Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonV1Result } from '@/src/hash'
import { instrumentMarket, MarketKind } from '@/src/instruments'
import { compareIntradayInstants as compareAt } from '@/src/market-data/intraday/time'
import { sipUniverse } from '@/src/market-data/sip/universe'
import { strictParseOptions } from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { afterDirectFees, isXenonAuditSleeve } from '@/tools/reports/live-profitability/evidence'
import {
  isJevConsultationUnavailable,
  mergeJevConsultationSummaries,
  mergeJevHttpStatusByPurposeSummaries,
} from '@/src/jev/exit-advice-reporting'
import {
  dollars,
  renderJevConsultationsLine,
  renderJevHttpStatusByPurposeLine,
  renderXenonTrading,
} from '@/tools/reports/live-profitability/render'
import {
  analyzeJevCohort,
  inJevScope,
  jevPrograms,
  jevSlippage,
  measuredJevTrips,
  sessionJevProgram,
  sessionProtocolHashes,
  summarizeJevProtocolCohorts,
  type JevProgram,
  type JevProtocolCohortSummary,
} from '@/tools/reports/scorecard/jev-cohort'
import {
  AuditAlert,
  auditFeeStatus,
  auditFeesUnverified,
  AuditReceipt,
  type AuditSession,
  ExecutionQualityInput,
  type ExecutionQualityFillSlippageRow,
  type ExecutionQualityOrderChurnRow,
  QualificationFile,
  SessionCalendar,
  SipReceipt,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

export const intradaySymbols = ['QQQ', 'SMH'] as const
const sessionMinimum = 20
const promotionBps = 2.5
const breakevenBps = 11.2
const microsInCent = 10_000n
const intradayCapMicros = 18_000_000n * microsInCent

export enum Gate {
  Pass = 'PASS',
  Fail = 'FAIL',
  Incomplete = 'INCOMPLETE',
}

export class ScorecardError extends Data.TaggedError('ScorecardError')<{
  readonly message: string
  readonly cause: Redacted.Redacted<unknown>
}> {}

export const scorecardError = (message: string, cause: unknown) =>
  new ScorecardError({ message, cause: Redacted.make(cause) })

const Input = Schema.Struct({
  intraday: Schema.Array(AuditReceipt),
  executionQuality: Schema.optionalKey(ExecutionQualityInput),
  sip: Schema.optionalKey(Schema.Array(SipReceipt)),
  qualification: Schema.optionalKey(QualificationFile),
})
type Session = typeof SessionCalendar.Type

const decode = Schema.decodeUnknownResult(Input, strictParseOptions)
const fail = (message: string, cause: unknown) => Result.fail(scorecardError(message, cause))
const hash = (value: unknown) =>
  canonicalHashV1Result(value).pipe(Result.mapError((cause) => scorecardError('Cannot hash scorecard evidence', cause)))

const index = <A>(rows: readonly A[], key: (row: A) => string, label: string) => {
  const byDate = new Map<string, A>()
  for (const row of rows) {
    const date = key(row)
    if (byDate.has(date)) return fail(`Duplicate ${label} session: ${date}`, { _tag: 'DuplicateSession', label, date })
    byDate.set(date, row)
  }
  return Result.succeed(byDate)
}

const matchesCalendar = (source: { readonly openAt: string; readonly closeAt: string }, calendar: Session) =>
  compareAt(source.openAt, calendar.openAt) === 0 && compareAt(source.closeAt, calendar.closeAt) === 0

const isIntraday = (symbol: string) => intradaySymbols.some((candidate) => candidate === symbol)
const nonzero = (quantity: string | null) => quantity !== null && /[1-9]/.test(quantity)

const summary = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const n = sorted.length
  const lower = sorted[Math.floor((n - 1) / 2)]
  const upper = sorted[Math.floor(n / 2)]
  return {
    samples: n,
    meanBps: n === 0 ? null : sorted.reduce((sum, value) => sum + value / n, 0),
    medianBps: lower === undefined || upper === undefined ? null : lower / 2 + upper / 2,
  }
}

const b0Slippage = (samples: readonly number[]) => {
  const slippage = summary(samples)
  return {
    ...slippage,
    promotionBps,
    breakevenBps,
    medianBelowBreakeven: slippage.medianBps === null ? null : slippage.medianBps < breakevenBps,
    meanBelowBreakeven: slippage.meanBps === null ? null : slippage.meanBps < breakevenBps,
  }
}

export const intradayLedger = (audit: AuditSession) => {
  const { calendar, asOf, evidence, positions } = audit
  const exactPostClose =
    calendar !== null &&
    compareAt(asOf, calendar.closeAt) >= 0 &&
    evidence.eodEvidence &&
    evidence.positionEvidence &&
    evidence.reconciliationExact === true &&
    evidence.positionsAt !== null &&
    compareAt(evidence.positionsAt, calendar.closeAt) >= 0 &&
    evidence.reconciliationAt !== null &&
    compareAt(evidence.reconciliationAt, evidence.positionsAt) >= 0 &&
    compareAt(asOf, evidence.reconciliationAt) >= 0 &&
    evidence.brokerPositionCount !== null &&
    positions.every((row) => row.lastBrokerQuantity !== null && row.regularCloseQuantity !== null)
  const settled =
    exactPostClose &&
    evidence.brokerPositionCount === 0 &&
    !auditFeesUnverified(audit) &&
    evidence.unresolvedOrders === 0 &&
    evidence.missingFillEvents === 0 &&
    evidence.unresolvedFills === 0 &&
    evidence.unverifiedDecisions === 0 &&
    positions.every((row) => ![row.openingQuantity, row.lastLedgerQuantity, row.lastBrokerQuantity].some(nonzero))
  return { exactPostClose, settled }
}

export const inspectIntradayAudit = (audit: AuditSession, calendar?: Session, jev?: JevProgram) => {
  const { evidence, metrics, slippageGate: slips, positions } = audit
  const atClose = audit.calendar?.closeAt
  const critical: string[] = [...new Set(audit.alerts)]
  const missing: string[] = []
  const mark = (alert: AuditAlert, triggered: boolean) => {
    if (triggered && !critical.includes(alert)) critical.push(alert)
  }
  const gap = Math.max(
    metrics.gapThroughIncidents,
    audit.protectiveStops.filter((row) => row.gapThrough !== null).length,
  )
  const stranded = Math.max(
    metrics.nonFlatEodPositions,
    audit.eodNonFlat.length,
    atClose !== undefined && compareAt(audit.asOf, atClose) >= 0
      ? positions.filter((row) => nonzero(row.lastLedgerQuantity) || nonzero(row.lastBrokerQuantity)).length
      : 0,
  )
  mark(AuditAlert.Gap, gap > 0)
  mark(AuditAlert.Stranded, stranded > 0)
  const window = audit.controller.window
  mark(AuditAlert.NoSessionPasses, window !== null && compareAt(audit.asOf, window.endAt) >= 0 && window.passes === 0)
  mark(AuditAlert.NoCut, audit.controller.noAdmissibleCut > 0)
  mark(AuditAlert.CloseData, audit.controller.closeMarketDataUnavailable > 0)
  mark(AuditAlert.CloseExpired, audit.controller.closeWindowExpired > 0)
  mark(
    AuditAlert.RegularClose,
    metrics.regularCloseBreaches > 0 ||
      audit.regularCloseBreaches.length > 0 ||
      positions.some((row) => nonzero(row.regularCloseQuantity)),
  )
  mark(AuditAlert.TimedExit, metrics.timedExitBreaches > 0 || audit.timedExitBreaches.length > 0)
  mark(AuditAlert.LateActivity, audit.postCloseOrderIds.length > 0 || audit.postCloseFillIds.length > 0)
  mark(
    AuditAlert.Reconciliation,
    evidence.reconciliationExact === false ||
      (evidence.positionEvidence && positions.some((row) => row.lastLedgerQuantity !== row.lastBrokerQuantity)),
  )
  mark(
    AuditAlert.Working,
    atClose !== undefined && compareAt(audit.asOf, atClose) >= 0 && evidence.unresolvedOrders > 0,
  )

  if (calendar !== undefined && audit.calendar !== null && !matchesCalendar(audit.calendar, calendar))
    critical.push('Intraday audit regular-session calendar mismatch')
  const ledger = intradayLedger(audit)
  if (!ledger.exactPostClose) missing.push('Exact, activity-bound post-close broker and ledger evidence is incomplete')
  if (positions.some((row) => nonzero(row.openingQuantity))) critical.push('Prior-session intraday inventory carry')
  const validScope = jev === undefined || inJevScope(audit, jev)
  if (jev !== undefined) {
    if (!validScope) critical.push(`${jev.label} entry terms or fill attribution conflict with the protocol`)
    if (!measuredJevTrips(audit)) missing.push(`Incomplete ${jev.label} round-trip evidence`)
  } else if (
    audit.entries.some((row) => !isIntraday(row.symbol) || row.sleeve !== IntradayAlphaPhase.NoiseAreaTrend) ||
    audit.bySleeve.some((row) => row.fills > 0 && row.sleeve !== IntradayAlphaPhase.NoiseAreaTrend) ||
    audit.bySymbol.some((row) => row.fills > 0 && !isIntraday(row.symbol))
  )
    critical.push('Intraday evidence includes fills or entries outside Pure-ETF v3')
  if (window === null || window.passes === 0) missing.push('No observed in-session controller passes')
  if (
    window !== null &&
    (window.passes > audit.controller.passes ||
      (audit.calendar !== null &&
        (window.source !== 'REGULAR_SESSION' ||
          compareAt(window.startAt, audit.calendar.openAt) !== 0 ||
          compareAt(window.endAt, audit.calendar.closeAt) !== 0)))
  )
    critical.push('Controller coverage conflicts with the session evidence')
  if (evidence.openingEquityMicros === null || evidence.openingEquityMicros === '0')
    missing.push('Positive opening equity is unverified')
  for (const [label, count] of [
    ['Pending fees', evidence.pendingFees],
    ['Unresolved orders', evidence.unresolvedOrders],
    ['Missing fill events', evidence.missingFillEvents],
    ['Unresolved fills', evidence.unresolvedFills],
    ['Unverified decisions', evidence.unverifiedDecisions],
  ] as const)
    if (count > 0) missing.push(`${label}: ${count}`)
  const feeStatus = auditFeeStatus(audit)
  if (feeStatus === 'UNVERIFIED_FEES') missing.push('Session fees are unverified because no fee estimate is available')
  if (feeStatus === 'AWAITING_POSTING') {
    const modeled =
      evidence.modeledSessionDateFeesMicros ?? audit.xenonAttribution?.fees.modeledSessionDateFeesMicros ?? null
    missing.push(
      modeled !== null
        ? `Session-dated broker fees are awaiting posting (modeled estimate: ${dollars(modeled)})`
        : 'Session-dated broker fees are awaiting posting',
    )
  }
  if (
    evidence.feeSettlementStatus !== undefined &&
    audit.xenonAttribution !== undefined &&
    evidence.feeSettlementStatus !== audit.xenonAttribution.fees.feeSettlementStatus
  )
    critical.push('Fee settlement status conflicts between evidence and Xenon attribution')
  if (audit.entries.some((row) => nonzero(row.filledQuantityAtoms) && row.holdMinutes === null))
    missing.push('Filled entry is missing its holding deadline')
  if (
    evidence.brokerPositionCount !== null &&
    evidence.brokerPositionCount !== positions.filter((row) => nonzero(row.lastBrokerQuantity)).length
  )
    critical.push('Broker position count does not match audited inventory')
  const samples = jev === undefined ? slips.roundTripBps : undefined
  const noTrips = metrics.fills === 0 && slips.samples === 0
  if (
    jev === undefined &&
    (slips.unmatchedFilledEntries > 0 ||
      slips.unmeasuredRoundTrips > 0 ||
      (samples === undefined && !noTrips) ||
      (samples !== undefined && samples.length !== slips.samples) ||
      (!noTrips &&
        (slips.samples === 0 || slips.samples !== metrics.roundTrip.samples || metrics.unmeasuredRoundTrips > 0)))
  )
    missing.push('Complete individual B0 round-trip slippage samples are unavailable')

  const net = metrics.netRealizedMicros === null ? null : BigInt(metrics.netRealizedMicros)
  const matchesFees =
    metrics.realizedMicros !== null &&
    net ===
      BigInt(metrics.realizedMicros) - BigInt(metrics.directFeesMicros) - BigInt(metrics.unallocatedPostedFeesMicros)
  if (net === null || metrics.realizedMicros === null) missing.push('Net realized P&L is unavailable')
  else if (!matchesFees) critical.push('Net realized P&L does not reconcile to realized P&L and fees')

  return {
    critical,
    missing,
    gap,
    stranded,
    net: validScope && ledger.settled && matchesFees ? net : null,
    // Outstanding debits cannot turn a losing B0 window into a profitable one.
    beforeOutstandingFees: matchesFees && ledger.exactPostClose ? net : null,
    trading: {
      entries: metrics.entries,
      fills: metrics.fills,
      grossRealizedMicros: metrics.realizedMicros,
      directFeesMicros: metrics.directFeesMicros,
      unallocatedPostedFeesMicros: metrics.unallocatedPostedFeesMicros,
      pendingFees: evidence.pendingFees,
      lastCashFeePostedAt: evidence.lastCashFeePostedAt ?? null,
      feeSettlementStatus: feeStatus,
      ...(audit.xenonAttribution?.byBasket === undefined ? {} : { byBasket: audit.xenonAttribution.byBasket }),
      ...(audit.xenonAttribution?.byPolicy === undefined ? {} : { byPolicy: audit.xenonAttribution.byPolicy }),
    },
    samples: samples ?? [],
  }
}

export const summarizeSip = (sip: SipReceipt, calendar?: Session) => {
  if (calendar !== undefined && !matchesCalendar(sip.session, calendar))
    return { gate: Gate.Fail, blockingChecks: ['SIP session calendar mismatch'] }
  const { checks, pass } = sip.gate
  const pooled = sip.pooled.sip
  const spreadSymbols = ['QQQ', 'SMH', 'XLK']
  const coverage = [...spreadSymbols, ...sipUniverse.benchmarks]
  const bySymbol = new Map(sip.bySymbol.map((row) => [row.symbol, row.sip]))
  const universePass =
    sip.universe.observedHash === sipUniverse.symbolHash &&
    sip.universe.observedCount === sipUniverse.all73.length &&
    sip.universe.mismatchedSipRows === 0 &&
    sip.universe.missing.length === 0 &&
    sip.universe.unexpected.length === 0
  const requiredChecks = new Map([
    ['sip-universe', universePass],
    ...coverage.map(
      (symbol) => [`sip-bar-coverage:${symbol}`, (bySymbol.get(symbol)?.barCoverage ?? 0) >= 0.995] as const,
    ),
    ['sip-crossed-quotes', pooled.crossedQuotes === 0],
    ['sip-quote-ingest-latency', pooled.quoteIngestLatencyMs.p95 !== null && pooled.quoteIngestLatencyMs.p95 < 2_000],
    ...spreadSymbols.map((symbol) => {
      const median = bySymbol.get(symbol)?.spreadBps.median
      return [`sip-median-spread:${symbol}`, median != null && median <= 2] as const
    }),
  ])
  const checkIds = new Set(checks.map(({ id }) => id))
  const failedChecks = checks
    .filter((row) => !row.pass)
    .map(({ id }) => id)
    .sort()
  const consistent =
    checkIds.size === requiredChecks.size &&
    checks.length === checkIds.size &&
    bySymbol.size === sip.bySymbol.length &&
    checks.every((row) => requiredChecks.get(row.id) === row.pass) &&
    pass === (failedChecks.length === 0) &&
    sip.universe.id === sipUniverse.id &&
    sip.universe.expectedHash === sipUniverse.symbolHash
  return {
    gate: !consistent || !pass ? Gate.Fail : Gate.Pass,
    blockingChecks: consistent ? failedChecks : ['SIP gate or universe evidence is inconsistent'],
    observedSymbols: sip.universe.observedCount,
    pooledBarCoverage: sip.pooled.sip.barCoverage,
    pooledQuoteIngestP95Ms: sip.pooled.sip.quoteIngestLatencyMs.p95,
    medianSpreadCompressionBps: sip.commonSymbolSpreads.medianSpreadCompressionBps,
  }
}

const strategySymbolKey = (strategyName: string | null, symbol: string) =>
  `${strategyName === null ? 'null' : `id:${strategyName}`}\0${symbol}`

const aggregateExecutionQualityGroup = (
  fills: readonly ExecutionQualityFillSlippageRow[],
  churns: readonly ExecutionQualityOrderChurnRow[],
  deduplicatedFilledIntents: number | null,
  allowSingleSessionFallback: boolean,
) => {
  let fillCount = 0
  let totalNotional = 0n
  let totalFee = 0n
  let limitBenchmarkFillCount = 0
  let limitPriceImprovementMicros = 0
  let limitBenchmarkNotionalMicros = 0
  let referenceBenchmarkFillCount = 0
  let referenceSlippageMicros = 0
  let referenceBenchmarkNotionalMicros = 0
  for (const row of fills) {
    fillCount += row.fillCount
    totalNotional += BigInt(row.totalNotionalMicros)
    totalFee += BigInt(row.totalFillFeeMicros)
    limitBenchmarkFillCount += row.limitBenchmarkFillCount
    limitPriceImprovementMicros += row.limitPriceImprovementMicros
    limitBenchmarkNotionalMicros += row.limitBenchmarkNotionalMicros
    referenceBenchmarkFillCount += row.referenceBenchmarkFillCount
    referenceSlippageMicros += row.referenceSlippageMicros
    referenceBenchmarkNotionalMicros += row.referenceBenchmarkNotionalMicros
  }
  let orderCount = 0
  let filledOrders = 0
  let canceledOrders = 0
  let expiredOrders = 0
  let rejectedOrders = 0
  let partiallyExecutedOrders = 0
  let intentOrderCount = 0
  let dailyFilledIntents = 0
  for (const row of churns) {
    orderCount += row.orderCount
    filledOrders += row.filledOrders
    canceledOrders += row.canceledOrders
    expiredOrders += row.expiredOrders
    rejectedOrders += row.rejectedOrders
    partiallyExecutedOrders += row.partiallyExecutedOrders
    intentOrderCount += row.intentOrderCount
    dailyFilledIntents += row.filledIntents
  }
  const filledIntents =
    deduplicatedFilledIntents !== null
      ? deduplicatedFilledIntents
      : churns.length === 0
        ? 0
        : allowSingleSessionFallback
          ? dailyFilledIntents
          : null
  const terminalFillOrCancel = filledOrders + canceledOrders
  return {
    fillCount,
    totalNotionalMicros: totalNotional.toString(),
    totalFillFeeMicros: totalFee.toString(),
    limitBenchmarkFillCount,
    avgLimitPriceImprovementBps:
      limitBenchmarkNotionalMicros > 0 ? (10_000 * limitPriceImprovementMicros) / limitBenchmarkNotionalMicros : null,
    referenceBenchmarkFillCount,
    avgReferenceSlippageBps:
      referenceBenchmarkNotionalMicros > 0
        ? (10_000 * referenceSlippageMicros) / referenceBenchmarkNotionalMicros
        : null,
    avgFillFeeBps: totalNotional > 0n ? (10_000 * Number(totalFee)) / Number(totalNotional) : null,
    orderCount,
    filledOrders,
    canceledOrders,
    expiredOrders,
    rejectedOrders,
    partiallyExecutedOrders,
    intentOrderCount,
    filledIntents,
    cancelRatio: terminalFillOrCancel > 0 ? canceledOrders / terminalFillOrCancel : null,
    partialFillRate: orderCount > 0 ? partiallyExecutedOrders / orderCount : null,
    ordersPerFilledIntent: filledIntents !== null && filledIntents > 0 ? intentOrderCount / filledIntents : null,
    replaceChurnRatio:
      filledIntents !== null && filledIntents > 0 ? (intentOrderCount - filledIntents) / filledIntents : null,
  }
}

const summarizeExecutionQuality = (
  input: ExecutionQualityInput | undefined,
  audits: ReadonlyMap<string, AuditSession>,
) => {
  if (input === undefined) return null
  const executionDates = [
    ...new Set([
      ...input.fillSlippage.map((row) => row.sessionDate),
      ...input.orderChurn.map((row) => row.sessionDate),
    ]),
  ].sort()
  const feeDates = new Set((input.postedFees ?? []).map((row) => row.sessionDate))
  const observedDates = executionDates.length > 0 ? executionDates : [...feeDates].sort()
  const allowSingleSessionFallback = executionDates.length <= 1
  const windowFilledIntentsByGroup = new Map<string, number>(
    (input.windowFilledIntents?.byStrategySymbol ?? []).map((row) => [
      strategySymbolKey(row.strategyName, row.symbol),
      row.filledIntents,
    ]),
  )
  const groups = new Map<
    string,
    {
      strategyName: string | null
      symbol: string
      sessions: Set<string>
      fills: ExecutionQualityFillSlippageRow[]
      churns: ExecutionQualityOrderChurnRow[]
    }
  >()
  const groupFor = (strategyName: string | null, symbol: string) => {
    const key = strategySymbolKey(strategyName, symbol)
    const existing = groups.get(key)
    if (existing !== undefined) return existing
    const created = {
      strategyName,
      symbol,
      sessions: new Set<string>(),
      fills: [],
      churns: [],
    }
    groups.set(key, created)
    return created
  }
  for (const row of input.fillSlippage) {
    const group = groupFor(row.strategyName, row.symbol)
    group.sessions.add(row.sessionDate)
    group.fills.push(row)
  }
  for (const row of input.orderChurn) {
    const group = groupFor(row.strategyName, row.symbol)
    group.sessions.add(row.sessionDate)
    group.churns.push(row)
  }
  const byStrategySymbol = [...groups.values()]
    .toSorted((a, b) => (a.strategyName ?? '').localeCompare(b.strategyName ?? '') || a.symbol.localeCompare(b.symbol))
    .map((group) => ({
      strategyName: group.strategyName,
      symbol: group.symbol,
      sessions: group.sessions.size,
      ...aggregateExecutionQualityGroup(
        group.fills,
        group.churns,
        windowFilledIntentsByGroup.get(strategySymbolKey(group.strategyName, group.symbol)) ?? null,
        allowSingleSessionFallback,
      ),
    }))
  const baseSummary = aggregateExecutionQualityGroup(
    input.fillSlippage,
    input.orderChurn,
    input.windowFilledIntents?.overall ?? null,
    allowSingleSessionFallback,
  )
  let postedFeeDebitMicros: string | null = null
  let postedCoinCostMicros: string | null = null
  let pendingPostedFeeCount: number | null = null
  let unverifiedFeeDateCount: number | null = null
  let observedFeeMicros: string | null = null
  let cryptoCashAccrualsUnverified: boolean | null = null
  let totalFeeMicros: string | null = null
  let avgTotalFeeBps: number | null = null
  if (input.postedFees !== undefined) {
    const postedFeeDebit = input.postedFees.reduce((sum, row) => sum + BigInt(row.postedFeeDebitMicros), 0n)
    const postedCoinCost = input.postedFees.reduce((sum, row) => sum + BigInt(row.postedCoinCostMicros), 0n)
    const pendingCount = input.postedFees.reduce((sum, row) => sum + row.pendingFeeCount, 0)
    const observedFee = BigInt(baseSummary.totalFillFeeMicros) + postedFeeDebit + postedCoinCost
    const totalNotional = BigInt(baseSummary.totalNotionalMicros)
    postedFeeDebitMicros = postedFeeDebit.toString()
    postedCoinCostMicros = postedCoinCost.toString()
    pendingPostedFeeCount = pendingCount
    // Activity counts can rule out coverage, but cannot establish a fee-to-fill link.
    // Keep all observed costs at account level, including on equity/crypto overlap days.
    const cryptoFills = new Map<ExecutionQualityFillSlippageRow['sessionDate'], number>()
    const equityFees = new Map<ExecutionQualityFillSlippageRow['sessionDate'], bigint>()
    for (const { sessionDate, symbol, fillCount, totalFillFeeMicros } of input.fillSlippage) {
      const count = instrumentMarket(symbol) === MarketKind.Crypto ? fillCount : 0
      cryptoFills.set(sessionDate, (cryptoFills.get(sessionDate) ?? 0) + count)
      if (count === 0 && fillCount > 0)
        equityFees.set(sessionDate, (equityFees.get(sessionDate) ?? 0n) + BigInt(totalFillFeeMicros))
    }
    const postedFeeByDate = new Map(input.postedFees.map((row) => [row.sessionDate, row]))
    const unverifiedFeeDates = new Set<string>()
    for (const row of input.postedFees) {
      if (row.cryptoFeeCount !== cryptoFills.get(row.sessionDate)) unverifiedFeeDates.add(row.sessionDate)
    }
    for (const [date, count] of cryptoFills) {
      if (count > 0 && !feeDates.has(date)) unverifiedFeeDates.add(date)
    }
    // The daily audit covers one date. Earlier equity fills with no recorded charges need their own zero-fee evidence.
    for (const [date, direct] of equityFees) {
      const posted = postedFeeByDate.get(date)
      if (posted !== undefined && (posted.postedFeeDebitMicros !== '0' || posted.pendingFeeCount > 0)) continue
      const audit = audits.get(date)
      if (
        audit === undefined
          ? direct === 0n
          : auditFeesUnverified(audit) ||
            audit.metrics.fills === 0 ||
            BigInt(audit.metrics.unallocatedPostedFeesMicros) !== 0n ||
            BigInt(audit.metrics.directFeesMicros) !== direct
      )
        unverifiedFeeDates.add(date)
    }
    unverifiedFeeDateCount = unverifiedFeeDates.size
    // The audit role sees statement cash and posted coin inventory, but not unmatched
    // crypto cash accruals. Even matching activity counts can conceal a partial charge.
    cryptoCashAccrualsUnverified =
      [...cryptoFills.values()].some((count) => count > 0) ||
      input.postedFees.some((row) => row.cryptoFeeCount !== 0 || row.postedCoinCostMicros !== '0')
    observedFeeMicros = observedFee.toString()
    if (!cryptoCashAccrualsUnverified && pendingCount === 0 && unverifiedFeeDateCount === 0) {
      totalFeeMicros = observedFeeMicros
      if (totalNotional > 0n) avgTotalFeeBps = (10_000 * Number(observedFee)) / Number(totalNotional)
    }
  }
  return {
    windowSessions: input.windowSessions,
    observedSessions: observedDates.length,
    firstSession: observedDates.at(0) ?? null,
    lastSession: observedDates.at(-1) ?? null,
    summary: {
      ...baseSummary,
      postedFeeDebitMicros,
      postedCoinCostMicros,
      pendingPostedFeeCount,
      unverifiedFeeDateCount,
      observedFeeMicros,
      cryptoCashAccrualsUnverified,
      totalFeeMicros,
      avgTotalFeeBps,
    },
    byStrategySymbol,
  }
}

const summarizeXenonDiagnostics = (audits: readonly AuditSession[]) => {
  const byTagMap = new Map<
    string,
    {
      tag: string
      sessions: number
      entries: number
      fills: number
      afterDirectFeesMicros: bigint | null
      tradedNotionalMicros: bigint
      directFeesMicros: bigint
      collarMissWeighted: number
      entryVsSignalMedians: number[]
      roundTripMedians: number[]
    }
  >()
  const skipByReason = new Map<string, number>()
  const skipByTagAndReason = new Map<
    string,
    { tag: string | null; reason: string; count: number; plannedNotionalMicros: bigint }
  >()
  let totalSkipped = 0
  const latencyStages = {
    barCloseToDecisionMs: [] as number[],
    decisionToSubmitMs: [] as number[],
    submitToAckMs: [] as number[],
    ackToFirstFillMs: [] as number[],
    fillToProtectionAckMs: [] as number[],
    barCloseToFirstFillMs: [] as number[],
  }
  const hasAny = audits.some(
    (audit) =>
      (audit.byTag !== undefined && audit.byTag.length > 0) ||
      audit.skipAttribution !== undefined ||
      audit.executionLatency !== undefined ||
      audit.xenonAttribution !== undefined,
  )
  const attributedAudits = audits.flatMap((audit) => (audit.xenonAttribution === undefined ? [] : [audit]))
  const summarizeXenonAttributionRollup = () => {
    if (attributedAudits.length === 0) return undefined
    const phaseGross = (key: 'openingBasket' | 'morningOverlay' | 'rolling') => {
      let sum = 0n
      for (const audit of attributedAudits) {
        const raw = audit.xenonAttribution!.byPhase[key].grossRealizedMicros
        if (raw === null) return null
        sum += BigInt(raw)
      }
      return sum.toString()
    }
    const symbolGross = new Map<string, bigint>()
    let symbolGrossComplete = true
    let unhedgedOpeningLegCount = 0
    let submittedEntryOrders = 0
    let filledEntryOrders = 0
    let canceledZeroFillEntryOrders = 0
    let expiredZeroFillEntryOrders = 0
    let rejectedEntryOrders = 0
    let modeled2027Complete = true
    let modeled2027Sum = 0n
    const activePolicies = new Set<'VETO_ONLY' | 'CONVICTION' | 'MIXED'>()
    let jevRaw = 0
    let jevUnique = 0
    let jevUsable = 0
    let jevUnusable = 0
    let jevActiveAdmitted = 0
    let jevActiveRejected = 0
    let jevConvictionAdmitted = 0
    let jevConvictionRejected = 0
    let jevBasketDropped = 0
    for (const audit of attributedAudits) {
      const attr = audit.xenonAttribution!
      unhedgedOpeningLegCount += attr.byPhase.openingBasket.unhedgedOpeningLegs.length
      submittedEntryOrders += attr.cancellations.submittedEntryOrders
      filledEntryOrders += attr.cancellations.filledEntryOrders
      canceledZeroFillEntryOrders += attr.cancellations.canceledZeroFillEntryOrders
      expiredZeroFillEntryOrders += attr.cancellations.expiredZeroFillEntryOrders
      rejectedEntryOrders += attr.cancellations.rejectedEntryOrders
      if (attr.fees.modeledResumedTaf2027FeesMicros === null) modeled2027Complete = false
      else modeled2027Sum += BigInt(attr.fees.modeledResumedTaf2027FeesMicros)
      if (attr.jevFilter !== null) {
        activePolicies.add(attr.jevFilter.activePolicy)
        jevRaw += attr.jevFilter.rawEvaluations
        jevUnique += attr.jevFilter.uniqueEvaluations
        jevUsable += attr.jevFilter.usableAnswers
        jevUnusable += attr.jevFilter.unusableAnswers
        jevActiveAdmitted += attr.jevFilter.activeAdmitted
        jevActiveRejected += attr.jevFilter.activeRejected
        jevConvictionAdmitted += attr.jevFilter.counterfactualConvictionAdmitted
        jevConvictionRejected += attr.jevFilter.counterfactualConvictionRejected
        jevBasketDropped += attr.jevFilter.basketDropped
      }
      for (const row of audit.bySymbol) {
        if (row.fills === 0) continue
        if (row.realizedMicros === null) {
          symbolGrossComplete = false
        } else {
          symbolGross.set(row.symbol, (symbolGross.get(row.symbol) ?? 0n) + BigInt(row.realizedMicros))
        }
      }
    }
    const rankedSymbols = symbolGrossComplete
      ? [...symbolGross.entries()].toSorted((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : a[0].localeCompare(b[0])))
      : []
    const topSymbolEntry = rankedSymbols[0] ?? null
    const totalSymbolGross = rankedSymbols.reduce((sum, [, value]) => sum + value, 0n)
    return {
      sessions: attributedAudits.length,
      phaseGrossMicros: {
        openingBasket: phaseGross('openingBasket'),
        morningOverlay: phaseGross('morningOverlay'),
        rolling: phaseGross('rolling'),
      },
      unhedgedOpeningLegCount,
      concentration: {
        topSymbol: topSymbolEntry?.[0] ?? null,
        topSymbolGrossMicros: topSymbolEntry === null ? null : topSymbolEntry[1].toString(),
        topSymbolShareOfGross:
          topSymbolEntry !== null && totalSymbolGross !== 0n
            ? Number((Number(topSymbolEntry[1]) / Number(totalSymbolGross)).toFixed(6))
            : null,
        grossExcludingTopSymbolMicros:
          topSymbolEntry === null ? null : (totalSymbolGross - topSymbolEntry[1]).toString(),
      },
      cancellations: {
        submittedEntryOrders,
        filledEntryOrders,
        canceledZeroFillEntryOrders,
        expiredZeroFillEntryOrders,
        rejectedEntryOrders,
      },
      modeledResumedTaf2027FeesMicros: modeled2027Complete ? modeled2027Sum.toString() : null,
      jevFilter:
        activePolicies.size > 0
          ? {
              activePolicy: activePolicies.size === 1 ? [...activePolicies][0]! : ('MIXED' as const),
              rawEvaluations: jevRaw,
              uniqueEvaluations: jevUnique,
              usableAnswers: jevUsable,
              unusableAnswers: jevUnusable,
              activeAdmitted: jevActiveAdmitted,
              activeRejected: jevActiveRejected,
              counterfactualConvictionAdmitted: jevConvictionAdmitted,
              counterfactualConvictionRejected: jevConvictionRejected,
              basketDropped: jevBasketDropped,
            }
          : null,
    }
  }
  const attribution = summarizeXenonAttributionRollup()
  for (const audit of audits) {
    for (const row of audit.byTag ?? []) {
      const existing = byTagMap.get(row.tag) ?? {
        tag: row.tag,
        sessions: 0,
        entries: 0,
        fills: 0,
        afterDirectFeesMicros: 0n,
        tradedNotionalMicros: 0n,
        directFeesMicros: 0n,
        collarMissWeighted: 0,
        entryVsSignalMedians: [],
        roundTripMedians: [],
      }
      existing.sessions += 1
      existing.entries += row.entries
      existing.fills += row.fills
      const contribution = afterDirectFees(row.realizedMicros, row.directFeesMicros)
      existing.afterDirectFeesMicros =
        existing.afterDirectFeesMicros === null || contribution === null
          ? null
          : existing.afterDirectFeesMicros + BigInt(contribution)
      existing.tradedNotionalMicros += BigInt(row.tradedNotionalMicros)
      existing.directFeesMicros += BigInt(row.directFeesMicros)
      if (row.collarMissRate !== null) existing.collarMissWeighted += row.collarMissRate * row.entries
      if (row.entryVsSignal.medianBps !== null) existing.entryVsSignalMedians.push(row.entryVsSignal.medianBps)
      if (row.roundTrip.medianBps !== null) existing.roundTripMedians.push(row.roundTrip.medianBps)
      byTagMap.set(row.tag, existing)
    }
    if (audit.skipAttribution !== undefined) {
      totalSkipped += audit.skipAttribution.totalSkipped
      for (const [reason, count] of Object.entries(audit.skipAttribution.byReason)) {
        skipByReason.set(reason, (skipByReason.get(reason) ?? 0) + count)
      }
      for (const row of audit.skipAttribution.byTagAndReason) {
        const key = `${row.tag ?? ''}\0${row.reason}`
        const existing = skipByTagAndReason.get(key)
        const notional = BigInt(row.plannedNotionalMicros)
        if (existing === undefined) {
          skipByTagAndReason.set(key, {
            tag: row.tag,
            reason: row.reason,
            count: row.count,
            plannedNotionalMicros: notional,
          })
        } else {
          existing.count += row.count
          existing.plannedNotionalMicros += notional
        }
      }
    }
    if (audit.executionLatency !== undefined) {
      for (const key of Object.keys(latencyStages) as (keyof typeof latencyStages)[]) {
        const stage = audit.executionLatency[key]
        if (stage.samples > 0 && stage.p95Ms !== null) {
          latencyStages[key].push(stage.p95Ms)
        }
      }
    }
  }
  const summarizeStage = (values: readonly number[]) => {
    if (values.length === 0) return { sessions: 0, maxP95Ms: null, meanP95Ms: null }
    return {
      sessions: values.length,
      maxP95Ms: Number(Math.max(...values).toFixed(3)),
      meanP95Ms: Number((values.reduce((s, v) => s + v, 0) / values.length).toFixed(3)),
    }
  }
  const avg = (values: readonly number[]) =>
    values.length === 0 ? null : Number((values.reduce((s, v) => s + v, 0) / values.length).toFixed(6))
  return {
    hasAny,
    summary: {
      byTag: [...byTagMap.values()]
        .toSorted((a, b) => a.tag.localeCompare(b.tag))
        .map((row) => ({
          tag: row.tag,
          sessions: row.sessions,
          entries: row.entries,
          fills: row.fills,
          afterDirectFeesMicros: str(row.afterDirectFeesMicros),
          tradedNotionalMicros: row.tradedNotionalMicros.toString(),
          directFeesMicros: row.directFeesMicros.toString(),
          collarMissRate: row.entries > 0 ? Number((row.collarMissWeighted / row.entries).toFixed(6)) : null,
          avgEntryVsSignalMedianBps: avg(row.entryVsSignalMedians),
          avgRoundTripMedianBps: avg(row.roundTripMedians),
        })),
      skips: {
        totalSkipped,
        byReason: Object.fromEntries([...skipByReason.entries()].toSorted(([a], [b]) => a.localeCompare(b))),
        byTagAndReason: [...skipByTagAndReason.values()]
          .toSorted((a, b) => (a.tag ?? '').localeCompare(b.tag ?? '') || a.reason.localeCompare(b.reason))
          .map((row) => ({ ...row, plannedNotionalMicros: row.plannedNotionalMicros.toString() })),
      },
      latency: {
        barCloseToDecisionMs: summarizeStage(latencyStages.barCloseToDecisionMs),
        decisionToSubmitMs: summarizeStage(latencyStages.decisionToSubmitMs),
        submitToAckMs: summarizeStage(latencyStages.submitToAckMs),
        ackToFirstFillMs: summarizeStage(latencyStages.ackToFirstFillMs),
        fillToProtectionAckMs: summarizeStage(latencyStages.fillToProtectionAckMs),
        barCloseToFirstFillMs: summarizeStage(latencyStages.barCloseToFirstFillMs),
      },
      ...(attribution === undefined ? {} : { attribution }),
    },
  }
}

const str = (value: bigint | null) => (value === null ? null : value.toString())
const total = (values: readonly (bigint | null)[]) =>
  values.length === 0 || values.some((value) => value === null)
    ? null
    : values.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n)

type DailyScope = {
  readonly intradayAccountId: string
  readonly date: string
  readonly strategyProtocol: string | null
}

export const buildScorecard = (input: unknown, daily?: DailyScope) =>
  Result.gen(function* () {
    const receipts = yield* decode(input).pipe(
      Result.mapError((cause) => scorecardError('Invalid scorecard receipt or qualification schema', cause)),
    )
    if (daily !== undefined && receipts.qualification !== undefined)
      return yield* fail('Daily scorecard does not accept qualification inputs', { _tag: 'InvalidDailyScope' })

    const audits = yield* index(
      receipts.intraday.flatMap((audit) => audit.sessions),
      ({ date }) => date,
      'intraday audit',
    )
    const cohortSelection = analyzeJevCohort([...audits.values()], daily?.strategyProtocol)
    if (cohortSelection === 'MIXED')
      return yield* fail('Cannot pool different Jev protocols', { _tag: 'MixedJevProtocols' })
    const jev = receipts.qualification === undefined ? cohortSelection?.program : undefined
    const mixedJevProtocols = jev !== undefined && (cohortSelection?.mixedProtocols ?? false)
    const singleProtocolHash = jev !== undefined ? (cohortSelection?.singleProtocolHash ?? null) : null
    const boundJev =
      jev !== undefined &&
      !mixedJevProtocols &&
      (daily !== undefined
        ? daily.strategyProtocol === jev.strategyProtocol &&
          (singleProtocolHash === null || singleProtocolHash === daily.strategyProtocol)
        : singleProtocolHash !== null && singleProtocolHash === jev.strategyProtocol)
    if (jev !== undefined && daily !== undefined && (audits.size !== 1 || !audits.has(daily.date)))
      return yield* fail(`${jev.label} protocol must bind one matching audit session`, { _tag: 'InvalidDailyScope' })
    const sip = yield* index(receipts.sip ?? [], (receipt) => receipt.session.date, 'SIP shadow')
    const calendar = yield* index(receipts.qualification?.calendar ?? [], ({ date }) => date, 'registered calendar')
    const proofs = yield* index(receipts.qualification?.proofs ?? [], ({ date }) => date, 'PAPER proof')
    for (const session of calendar.values()) {
      if (
        !session.openAt.startsWith(session.date) ||
        !session.closeAt.startsWith(session.date) ||
        compareAt(session.openAt, session.closeAt) >= 0
      )
        return yield* fail(`Invalid registered session calendar: ${session.date}`, {
          _tag: 'InvalidSessionCalendar',
          date: session.date,
        })
    }
    const auditHashes = new Map<string, string>()
    for (const [date, audit] of audits) auditHashes.set(date, yield* hash(audit))
    for (const [date, proof] of proofs) {
      if (!calendar.has(date))
        return yield* fail(`PAPER proof is outside the registered calendar: ${date}`, {
          _tag: 'UnregisteredPaperProof',
          date,
        })
      const auditHash = auditHashes.get(date)
      if (auditHash !== undefined && auditHash !== proof.auditSessionSha256)
        return yield* fail(`Intraday audit SHA-256 mismatch: ${date}`, {
          _tag: 'DigestMismatch',
          field: 'auditSessionSha256',
          date,
        })
    }

    const dates = [...new Set([...calendar.keys(), ...audits.keys(), ...sip.keys()])].sort()
    const qualificationSha256 = receipts.qualification === undefined ? null : yield* hash(receipts.qualification)

    const sharedEtf = jev === undefined && daily === undefined
    const rows = dates.map((date) => {
      const session = calendar.get(date)
      const proof = proofs.get(date)
      const audit = audits.get(date)
      const shadow = sip.get(date)
      const critical: string[] = []
      const missing: string[] = []
      const paperDate = session !== undefined || audit !== undefined
      if (sharedEtf && paperDate && session === undefined) missing.push('No registered PAPER session calendar binding')
      const sessionProgram = jev !== undefined && audit !== undefined ? sessionJevProgram(audit, jev) : jev
      const intraday = audit === undefined ? null : inspectIntradayAudit(audit, session, sessionProgram)
      if (intraday === null) {
        if (daily === undefined ? paperDate : date === daily.date) missing.push('Missing intraday audit')
      } else {
        critical.push(...intraday.critical)
        missing.push(...intraday.missing)
        if (jev !== undefined) {
          if (daily !== undefined && !boundJev)
            critical.push(`Missing, mixed or invalid ${jev.label} strategy protocol`)
          if (daily === undefined && !boundJev && !mixedJevProtocols)
            missing.push(`${jev.label} strategy protocol is unverified`)
        } else if (proof === undefined)
          missing.push('Receipt-bound PAPER v3 scope, peak gross and risk/cost proof is missing')
        else if (!proof.stopEvidenceComplete) missing.push('Stop-limit gap-through observation coverage is incomplete')
      }
      const peak = proof === undefined || audit === undefined ? null : BigInt(proof.intradayPeakGrossMicros)
      if (peak !== null && peak > intradayCapMicros) critical.push('Intraday peak gross exceeds $180,000')
      if (peak === 0n && audit !== undefined && audit.metrics.fills > 0)
        critical.push('Reported intraday peak gross is zero despite fills')

      const beforeOutstandingFees = intraday?.beforeOutstandingFees ?? null
      const unbound =
        jev !== undefined && !boundJev && (daily !== undefined || (audit?.strategyProtocolHashes?.length ?? 0) === 0)
      const net = unbound ? null : (intraday?.net ?? null)
      return {
        date,
        registered: session !== undefined,
        auditSessionSha256: auditHashes.get(date) ?? null,
        paperProofSha256: proof?.sourceSha256 ?? null,
        ...(intraday === null ? {} : { trading: intraday.trading }),
        ...(audit?.strategyProtocolHashes === undefined
          ? {}
          : { strategyProtocolHashes: sessionProtocolHashes(audit) }),
        critical,
        missing,
        intradayPeakGrossMicros: str(peak),
        net,
        adjusted: net === null || proof === undefined ? null : net - BigInt(proof.riskCostMicros),
        adjustedBeforeFees:
          beforeOutstandingFees === null || proof === undefined
            ? null
            : beforeOutstandingFees - BigInt(proof.riskCostMicros),
        samples: intraday?.samples ?? [],
        gapThroughCount: intraday?.gap ?? null,
        noAdmissibleCutCount: audit?.controller.noAdmissibleCut ?? null,
        eodStrandedCount: intraday?.stranded ?? null,
        sip:
          shadow === undefined
            ? { gate: Gate.Incomplete, blockingChecks: ['Missing SIP shadow parity receipt'] }
            : summarizeSip(shadow, session),
        iexSipDrift: audit?.marketDrift ?? [],
      }
    })
    const paperRows = rows.filter(({ date }) => calendar.has(date) || audits.has(date))
    const qualified = paperRows.filter((row) => row.registered)
    const clean = qualified.filter((row) => row.critical.length === 0 && row.missing.length === 0).length
    const analyzed =
      daily !== undefined
        ? paperRows.filter(({ date }) => audits.has(date))
        : receipts.qualification === undefined
          ? paperRows
          : qualified
    const adjusted = total(qualified.map((row) => row.adjusted))
    const critical = paperRows.flatMap((row) => row.critical.map((reason) => `${row.date}: ${reason}`))
    const missing = paperRows.flatMap((row) => row.missing.map((reason) => `${row.date}: ${reason}`))
    if (daily !== undefined && jev === undefined)
      missing.push('Daily isolated shadow evidence is not shared-account qualification evidence')
    if (mixedJevProtocols && daily === undefined) {
      missing.push(
        cohortSelection!.distinctProtocolHashes.length > 1
          ? `Mixed ${jev.label} strategy protocols across sessions (${cohortSelection!.distinctProtocolHashes.length} distinct hashes); pooled metrics withheld`
          : `Mixed ${jev.label} strategy protocol coverage across sessions; pooled metrics withheld`,
      )
    }
    const slippage =
      jev !== undefined
        ? mixedJevProtocols
          ? {
              samples: 0,
              meanBps: null,
              medianBps: null,
              cohort: jev.cohort,
              strategyProtocol: null,
            }
          : {
              ...jevSlippage([...audits.values()], jev),
              cohort: jev.cohort,
              strategyProtocol: boundJev ? jev.strategyProtocol : null,
            }
        : b0Slippage(analyzed.flatMap((row) => row.samples))
    if ('cohort' in slippage) {
      missing.push(
        `${jevPrograms[slippage.cohort].label} requires a registered forward system assessment covering costs, risk, controls and statistical edge`,
      )
    } else {
      if (clean < sessionMinimum) missing.push(`Need ${sessionMinimum} clean PAPER sessions; observed ${clean}`)
      if (slippage.medianBps === null) missing.push('No measured B0 round trips in the selected sessions')
      else if (slippage.medianBps > promotionBps)
        critical.push(`Pooled B0 median ${slippage.medianBps} bp exceeds ${promotionBps} bp`)
      if (adjusted === null) missing.push('Cumulative risk-adjusted net is unavailable for the registered window')
      const beforeFees = adjusted ?? total(qualified.map((row) => row.adjustedBeforeFees))
      if (beforeFees !== null && beforeFees <= 0n && qualified.length >= sessionMinimum)
        critical.push('Cumulative risk-adjusted net is not positive')
    }
    const count = (key: 'gapThroughCount' | 'noAdmissibleCutCount' | 'eodStrandedCount') =>
      analyzed.reduce((sum, row) => sum + (row[key] ?? 0), 0)
    let cumulative: bigint | null = 0n
    let rolling20NetMicros: string | null = null
    const economicsByDate = new Map(
      analyzed.map((row, i) => {
        if (mixedJevProtocols) return [row.date, { cumulativeNetMicros: null, rolling20NetMicros: null }]
        cumulative = cumulative === null || row.net === null ? null : cumulative + row.net
        if (i + 1 >= sessionMinimum)
          rolling20NetMicros = str(total(analyzed.slice(i + 1 - sessionMinimum, i + 1).map((row) => row.net)))
        return [row.date, { cumulativeNetMicros: str(cumulative), rolling20NetMicros }]
      }),
    )
    const last = analyzed.at(-1)
    const latest = last === undefined ? undefined : economicsByDate.get(last.date)
    const auditValues = [...audits.values()]
    const xenonDiag = summarizeXenonDiagnostics(auditValues)
    const includeXenonDiagnostics =
      !mixedJevProtocols && ((jev !== undefined && isXenonAuditSleeve(jev.cohort)) || xenonDiag.hasAny)
    const protocolCohorts =
      jev !== undefined && (mixedJevProtocols || (cohortSelection?.distinctProtocolHashes.length ?? 0) > 0)
        ? summarizeJevProtocolCohorts(auditValues, jev, new Map(rows.map((row) => [row.date, row.net])))
        : undefined
    const sessionConsultations = auditValues.flatMap((audit) =>
      audit.jevConsultations === undefined ? [] : [audit.jevConsultations],
    )
    const sessionHttpByPurpose = auditValues.flatMap((audit) =>
      audit.jevHttpStatusByPurpose === undefined ? [] : [audit.jevHttpStatusByPurpose],
    )
    return {
      schemaVersion: 'bayn.multi-horizon-scorecard.v1',
      QUALIFICATION_GATE: critical.length > 0 ? Gate.Fail : missing.length > 0 ? Gate.Incomplete : Gate.Pass,
      blockingReasons: [...critical, ...missing],
      qualificationSha256,
      registeredSessions: qualified.length,
      cleanPaperSessions: clean,
      observedAuditSessions: analyzed.filter((row) => row.gapThroughCount !== null).length,
      intraday: {
        cumulativeNetMicros: latest?.cumulativeNetMicros ?? null,
        rolling20NetMicros: latest?.rolling20NetMicros ?? null,
        cumulativeRiskAdjustedNetMicros: str(adjusted),
        slippage,
        gapThroughCount: count('gapThroughCount'),
        noAdmissibleCutCount: count('noAdmissibleCutCount'),
        eodStrandedCount: count('eodStrandedCount'),
      },
      executionQuality: summarizeExecutionQuality(receipts.executionQuality, audits),
      ...(includeXenonDiagnostics ? { xenonDiagnostics: xenonDiag.summary } : {}),
      ...(protocolCohorts === undefined ? {} : { protocolCohorts }),
      ...(sessionConsultations.length > 0
        ? {
            jevConsultations: sessionConsultations.some(isJevConsultationUnavailable)
              ? { status: 'UNAVAILABLE' as const, reason: 'INSUFFICIENT_PRIVILEGES' as const }
              : mergeJevConsultationSummaries(
                  sessionConsultations.flatMap((item) => (isJevConsultationUnavailable(item) ? [] : [item])),
                ),
          }
        : {}),
      ...(sessionHttpByPurpose.length > 0
        ? {
            jevHttpStatusByPurpose: sessionHttpByPurpose.some(isJevConsultationUnavailable)
              ? { status: 'UNAVAILABLE' as const, reason: 'INSUFFICIENT_PRIVILEGES' as const }
              : mergeJevHttpStatusByPurposeSummaries(
                  sessionHttpByPurpose.flatMap((item) => (isJevConsultationUnavailable(item) ? [] : [item])),
                ),
          }
        : {}),
      sessions: rows.map(({ net, adjusted, adjustedBeforeFees: _adjustedBeforeFees, samples, ...row }) => ({
        ...row,
        ...(economicsByDate.get(row.date) ?? { cumulativeNetMicros: null, rolling20NetMicros: null }),
        netMicros: str(net),
        riskAdjustedNetMicros: str(adjusted),
        slippage:
          jev !== undefined && audits.has(row.date)
            ? jevSlippage([audits.get(row.date)!], sessionJevProgram(audits.get(row.date)!, jev))
            : summary(samples),
      })),
    } as const
  })

type Scorecard = Result.Result.Success<ReturnType<typeof buildScorecard>>
export const renderScorecardJson = (scorecard: Scorecard) =>
  canonicalJsonV1Result(scorecard).pipe(Result.mapError((cause) => scorecardError('Cannot serialize scorecard', cause)))

const breakeven = (below: boolean | null) => (below === null ? 'unmeasured' : below ? 'below' : 'at or above')
const bp = (value: number | null) => (value === null ? '—' : value.toFixed(4))
const pct = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(2)}%`)
const ratio = (value: number | null) => (value === null ? '—' : value.toFixed(2))

const executionFees = (summary: NonNullable<Scorecard['executionQuality']>['summary']) => {
  if (summary.observedFeeMicros === null)
    return `avg direct fill fee ${bp(summary.avgFillFeeBps)} bp (posted fees unread)`
  const details = [`direct ${dollars(summary.totalFillFeeMicros)}`, `posted ${dollars(summary.postedFeeDebitMicros)}`]
  if (summary.postedCoinCostMicros !== null && summary.postedCoinCostMicros !== '0')
    details.push(`coin inventory ${dollars(summary.postedCoinCostMicros)}`)
  if ((summary.pendingPostedFeeCount ?? 0) > 0) details.push(`${summary.pendingPostedFeeCount} pending`)
  if ((summary.unverifiedFeeDateCount ?? 0) > 0)
    details.push(
      `${summary.unverifiedFeeDateCount} unverified fee date${summary.unverifiedFeeDateCount === 1 ? '' : 's'}`,
    )
  if (summary.cryptoCashAccrualsUnverified === true) details.push('crypto cash accruals unverified')
  const rate =
    summary.avgTotalFeeBps === null
      ? `observed fees ${dollars(summary.observedFeeMicros)}, fee rate unavailable`
      : `avg fee ${bp(summary.avgTotalFeeBps)} bp`
  return `${rate} (${details.join(', ')})`
}

const protocolLabel = (cohort: JevProtocolCohortSummary) =>
  cohort.strategyProtocol !== null
    ? cohort.strategyProtocol.slice(0, 12)
    : cohort.strategyProtocolHashes.length > 1
      ? `MIXED (${cohort.strategyProtocolHashes.map((h) => h.slice(0, 12)).join(', ')})`
      : 'UNVERIFIED'

export const renderProtocolCohorts = (cohorts: readonly JevProtocolCohortSummary[]) => [
  '| Protocol | Sessions (0-fill) | Fills | Gross | Fees | Trading net | Settled subtotal (sessions) | Traded notional | RT mean bp (n) | Dates |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ...cohorts.map(
    (row) =>
      `| ${protocolLabel(row)} | ${row.sessions} (${row.zeroFillSessions}) | ${row.fills} | ${dollars(row.grossRealizedMicros)} | ${dollars(row.feesMicros)} | ${dollars(row.netRealizedMicros)} | ${dollars(row.settledNetMicros)} (${row.settledSessions}/${row.sessions}) | ${dollars(row.tradedNotionalMicros)} | ${bp(row.slippage.meanBps)} (${row.slippage.samples}) | ${row.dates.join(', ')} |`,
  ),
]

const tradingLines = (sessions: Scorecard['sessions']) => [
  '',
  '### Session economics',
  'Trading net deducts direct fill fees and posted cash fees once, by trading date. Subtotals by leg exclude account cash fees. Operating and inference costs are not included.',
  '',
  '| Session | Protocol | Entries / fills | Gross | Direct | Posted cash | Pending | Last posting (UTC) | Status | Trading net |',
  '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |',
  ...sessions.flatMap(({ date, strategyProtocolHashes, trading, netMicros }) => {
    if (trading === undefined) return []
    const hashes = strategyProtocolHashes?.map((hash) => hash.slice(0, 12)).join(', ') ?? 'UNVERIFIED'
    const status = `${netMicros === null ? 'provisional: ' : ''}${trading.feeSettlementStatus}`
    return [
      `| ${date} | ${hashes} | ${trading.entries} / ${trading.fills} | ${dollars(trading.grossRealizedMicros)} | ${dollars(trading.directFeesMicros)} | ${dollars(trading.unallocatedPostedFeesMicros)} | ${trading.pendingFees} | ${trading.lastCashFeePostedAt ?? '—'} | ${status} | ${dollars(netMicros)} |`,
    ]
  }),
  ...sessions.flatMap(({ date, trading }) => (trading === undefined ? [] : renderXenonTrading(date, trading))),
]

export const renderScorecardMarkdown = (scorecard: Scorecard): string => {
  const { intraday, sessions, executionQuality } = scorecard
  const slips = intraday.slippage
  const eqLine =
    executionQuality === null
      ? []
      : [
          `- Execution quality (${executionQuality.observedSessions}/${executionQuality.windowSessions} sessions): ${executionQuality.summary.fillCount} fills, notional ${dollars(executionQuality.summary.totalNotionalMicros)}, avg limit improvement ${bp(executionQuality.summary.avgLimitPriceImprovementBps)} bp, avg ref slippage ${bp(executionQuality.summary.avgReferenceSlippageBps)} bp, ${executionFees(
            executionQuality.summary,
          )}, cancel ratio ${pct(executionQuality.summary.cancelRatio)}, orders/filled intent ${ratio(executionQuality.summary.ordersPerFilledIntent)}.`,
        ]
  const cohortLines =
    'protocolCohorts' in scorecard && scorecard.protocolCohorts !== undefined && scorecard.protocolCohorts.length > 0
      ? [
          '',
          '### Protocol cohorts (isolated; trading net excludes operating/inference costs)',
          '',
          ...renderProtocolCohorts(scorecard.protocolCohorts),
        ]
      : []
  const xenonDiagLines =
    'xenonDiagnostics' in scorecard && scorecard.xenonDiagnostics !== undefined
      ? [
          ...(scorecard.xenonDiagnostics.byTag.length === 0
            ? []
            : [
                `- Xenon v2d per-tag attribution: ${scorecard.xenonDiagnostics.byTag
                  .map(
                    (row) =>
                      `${row.tag} (n=${row.entries}/${row.fills} fills, after direct fees ${dollars(row.afterDirectFeesMicros)}, entry slip ${bp(row.avgEntryVsSignalMedianBps)} bp, RT ${bp(row.avgRoundTripMedianBps)} bp)`,
                  )
                  .join('; ')}.`,
              ]),
          ...(scorecard.xenonDiagnostics.skips.totalSkipped === 0
            ? []
            : [
                `- Xenon v2d skip attribution (${scorecard.xenonDiagnostics.skips.totalSkipped} legs): ${Object.entries(
                  scorecard.xenonDiagnostics.skips.byReason,
                )
                  .map(([reason, n]) => `${reason}=${n}`)
                  .join(', ')}.`,
              ]),
          ...(scorecard.xenonDiagnostics.attribution === undefined
            ? []
            : [
                `- Xenon phase gross: Opening ${dollars(scorecard.xenonDiagnostics.attribution.phaseGrossMicros.openingBasket)}, Morning overlay ${dollars(scorecard.xenonDiagnostics.attribution.phaseGrossMicros.morningOverlay)}, Rolling ${dollars(scorecard.xenonDiagnostics.attribution.phaseGrossMicros.rolling)}; unhedged opening legs: ${scorecard.xenonDiagnostics.attribution.unhedgedOpeningLegCount}; top symbol: ${scorecard.xenonDiagnostics.attribution.concentration.topSymbol ?? '—'} (${dollars(scorecard.xenonDiagnostics.attribution.concentration.topSymbolGrossMicros)}, ex-top ${dollars(scorecard.xenonDiagnostics.attribution.concentration.grossExcludingTopSymbolMicros)}); entry cancellations: ${scorecard.xenonDiagnostics.attribution.cancellations.canceledZeroFillEntryOrders}/${scorecard.xenonDiagnostics.attribution.cancellations.submittedEntryOrders}; modeled 2027 resumed-TAF fees: ${dollars(scorecard.xenonDiagnostics.attribution.modeledResumedTaf2027FeesMicros)}.`,
                ...(scorecard.xenonDiagnostics.attribution.jevFilter === null
                  ? []
                  : [
                      `- Xenon matched Jev filter: ${scorecard.xenonDiagnostics.attribution.jevFilter.uniqueEvaluations} unique (${scorecard.xenonDiagnostics.attribution.jevFilter.rawEvaluations} raw), ${scorecard.xenonDiagnostics.attribution.jevFilter.usableAnswers} usable / ${scorecard.xenonDiagnostics.attribution.jevFilter.unusableAnswers} unusable, active ${scorecard.xenonDiagnostics.attribution.jevFilter.activePolicy}: ${scorecard.xenonDiagnostics.attribution.jevFilter.activeAdmitted} admitted / ${scorecard.xenonDiagnostics.attribution.jevFilter.activeRejected} rejected, counterfactual CONVICTION on VETO_ONLY decisions: ${scorecard.xenonDiagnostics.attribution.jevFilter.counterfactualConvictionAdmitted} admitted / ${scorecard.xenonDiagnostics.attribution.jevFilter.counterfactualConvictionRejected} rejected, basket-dropped ${scorecard.xenonDiagnostics.attribution.jevFilter.basketDropped}.`,
                    ]),
              ]),
        ]
      : []
  return [
    '# Bayn multi-horizon daily paper qualification',
    '',
    'cohort' in slips
      ? `**QUALIFICATION_GATE: ${scorecard.QUALIFICATION_GATE}** · ${jevPrograms[slips.cohort].label} PAPER diagnostics`
      : `**QUALIFICATION_GATE: ${scorecard.QUALIFICATION_GATE}** · ${scorecard.cleanPaperSessions}/${sessionMinimum} required clean PAPER sessions`,
    '',
    `- Intraday net: ${dollars(intraday.cumulativeNetMicros)} cumulative / ${dollars(intraday.rolling20NetMicros)} last 20 sessions; risk-adjusted cumulative: ${dollars(intraday.cumulativeRiskAdjustedNetMicros)}.`,
    'cohort' in slips
      ? `- ${jevPrograms[slips.cohort].label} round trips measured ${bp(slips.medianBps)} median and ${bp(slips.meanBps)} mean bp (n=${slips.samples}).`
      : `- B0 round-trip slippage: ${bp(slips.medianBps)} median / ${bp(slips.meanBps)} mean bp (n=${slips.samples}); median gate ≤ ${slips.promotionBps} bp, research breakeven ${slips.breakevenBps.toFixed(2)} bp (median / mean: ${breakeven(slips.medianBelowBreakeven)} / ${breakeven(slips.meanBelowBreakeven)}).`,
    `- Observed anomalies (${scorecard.observedAuditSessions} audited sessions): ${intraday.gapThroughCount} stop-limit gap-through, ${intraday.noAdmissibleCutCount} NO_ADMISSIBLE_CUT, ${intraday.eodStrandedCount} stranded at EOD.`,
    ...eqLine,
    ...('jevConsultations' in scorecard && scorecard.jevConsultations !== undefined
      ? [renderJevConsultationsLine(scorecard.jevConsultations)]
      : []),
    ...('jevHttpStatusByPurpose' in scorecard && scorecard.jevHttpStatusByPurpose !== undefined
      ? [renderJevHttpStatusByPurposeLine(scorecard.jevHttpStatusByPurpose)]
      : []),
    ...xenonDiagLines,
    ...scorecard.blockingReasons.map((reason) => `- Blocker: ${reason}`),
    ...('cohort' in slips ? tradingLines(sessions) : []),
    ...cohortLines,
    '',
    '| Execution session | Intraday net | Cumulative | Rolling 20 | Intraday peak | SIP shadow |',
    '| --- | ---: | ---: | ---: | ---: | --- |',
    ...sessions.map(
      (row) =>
        `| ${row.date} | ${dollars(row.netMicros)} | ${dollars(row.cumulativeNetMicros)} | ${dollars(row.rolling20NetMicros)} | ${dollars(row.intradayPeakGrossMicros)} | ${row.sip.gate} |`,
    ),
    '',
    ...sessions.flatMap((row) =>
      row.sip.gate === Gate.Fail ? [`- SIP ${row.date}: ${row.sip.blockingChecks.join(', ')}.`] : [],
    ),
    'SIP shadow is a separate feed verdict. This report does not confer broker or capital authority.',
  ].join('\n')
}
