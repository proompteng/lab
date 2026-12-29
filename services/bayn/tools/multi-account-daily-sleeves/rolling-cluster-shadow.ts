import { OrderType, TerminalOutcome } from '@/src/execution/contracts'
import { portfolioRiskClusterForSymbol, type PortfolioRiskCluster } from '@/src/jev/portfolio-risk-allocator'
import { usesXenonVetoes } from '@/src/jev/protocol-schema'
import type { V59RejectionReason } from '@/src/jev/v59-xenon-features'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import { before, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  tradedNotionalMicros,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { rollingXenonProgram } from '@/tools/reports/scorecard/jev-cohort'
import { paperSettlementFailure, type PaperAudit } from './settled-paper'

// Only economic rejections are evidence for dropping a leg that already passed the active vetoes.
const convictionRejections = new Set<string>([
  'BIMODAL_SCORE_RISK',
  'THESIS_UNSUPPORTED',
  'BOTH_CORE_UNCERTAIN',
  'COMPOSITE_BELOW_FLOOR',
  'MIDDLE_BAND_UNCERTAIN',
] satisfies V59RejectionReason[])

interface Input {
  readonly strategyProtocol: string | null
  readonly session: AuditSession
  readonly audit: PaperAudit
  readonly episodes: readonly ClosedEpisode[]
  readonly clocks:
    | {
        readonly strategyProtocol: string | null
        readonly decisions: ReadonlyMap<string, string>
        readonly entryBindings: ReadonlyMap<string, string | null>
      }
    | undefined
  readonly flatToFlat: boolean
  readonly overnightCash: { readonly cashMicros: string } | null
}

// Hold the recorded path fixed after selection. An omitted intent cannot free budget, promote a runner-up
// or reprice a later fill. Only its closed episode and directly linked fees leave the ledger.
export const measureRollingClusterShadow = ({
  strategyProtocol,
  session,
  audit,
  episodes,
  clocks,
  flatToFlat,
  overnightCash,
}: Input) => {
  const rolling = audit.entries.filter((e) => e.xenonTag === 'P2_MID_ETF' || e.xenonTag === 'P2_MID_SEMI')
  const program = rollingXenonProgram(strategyProtocol)
  if (program === undefined && !rolling.some((e) => e.sleeve === 'JEV_V59')) return undefined
  const identity = {
    candidateId: 'rolling-xenon-first-intent-per-risk-cluster.v1',
    basis: 'FIXED_RECORDED_PATH',
    costPolicy: 'REMOVE_LINKED_DIRECT_FEES_HOLD_POSTED_FEES',
    grantsLiveCapitalAuthority: false,
    sessionDate: session.date,
    strategyProtocol,
    rollingIntents: rolling.length,
  } as const
  const unpriced = (reason: string) =>
    ({ status: 'UNAVAILABLE', reason, pairedDeltaMicros: null, matchedNetRealizedMicros: null }) as const
  const unavailable = (reason: string) => ({ ...identity, ...unpriced(reason) })
  if (
    program === undefined ||
    clocks?.strategyProtocol !== strategyProtocol ||
    audit.entries.some((e) => e.sleeve !== program.cohort || e.xenonTag === undefined)
  )
    return unavailable('UNVERIFIED_ROLLING_COHORT')
  const { calendar, date, controller, metrics, evidence } = audit
  if (date !== session.date || calendar === null || (controller.window?.passes ?? 0) === 0)
    return unavailable('MISSING_SESSION_EVIDENCE')
  const { netRealizedMicros, unallocatedPostedFeesMicros } = metrics
  const failure = paperSettlementFailure({ evidence, flatToFlat, overnightCash, netRealizedMicros })
  if (failure !== null || netRealizedMicros === null) return unavailable(failure ?? 'INCOMPLETE_LEDGER')

  // The durable intent binding distinguishes the selected leg from other admitted legs at the same cut.
  const orders = new Map(session.orders.map((order) => [order.id, order]))
  const vetoOnly = usesXenonVetoes(program.protocol)
  const selected = []
  for (const entry of rolling) {
    const createdAt = clocks.decisions.get(entry.id)
    const cluster = portfolioRiskClusterForSymbol(entry.symbol)
    if (
      createdAt === undefined ||
      cluster === undefined ||
      entry.decidedAt === undefined ||
      before(entry.decidedAt, calendar.openAt) ||
      before(createdAt, entry.decidedAt) ||
      !before(createdAt, calendar.closeAt)
    )
      return unavailable('INVALID_INTENT_CHRONOLOGY')
    for (const id of entry.orderIds) {
      const order = orders.get(id)
      if (
        order === undefined ||
        before(order.openedAt, createdAt) ||
        (order.submitStartedAt != null && before(order.submitStartedAt, createdAt))
      )
        return unavailable('INVALID_INTENT_CHRONOLOGY')
    }
    const bound = session.jevEvaluations?.filter(
      (e) => clocks.entryBindings.get(JSON.stringify([e.decisionHash, e.symbol])) === entry.id,
    )
    const approval = bound?.[0]
    if (
      approval === undefined ||
      bound?.length !== 1 ||
      approval.decisionStatus !== 'PLANNED' ||
      !approval.usable ||
      !approval.activeAdmitted ||
      approval.activeReason !== null ||
      approval.requestHash === undefined ||
      approval.basketDroppedReason !== null ||
      approval.symbol !== entry.symbol ||
      approval.side !== entry.side ||
      approval.xenonTag !== entry.xenonTag ||
      approval.decidedAt !== entry.decidedAt
    )
      return unavailable('UNVERIFIED_JEV_SELECTION')
    const convictionAdmitted =
      vetoOnly &&
      approval.admissionMode === 'VETO_ONLY' &&
      (approval.convictionAdmitted
        ? approval.convictionReason === null
        : convictionRejections.has(approval.convictionReason ?? ''))
        ? approval.convictionAdmitted
        : null
    selected.push({ entry, createdAt, cluster, convictionAdmitted })
  }

  const closed = new Map(episodes.map((ep) => [ep.entry.id, ep]))
  const allFills = episodes.flatMap((ep) => [...ep.entered, ...ep.exited])
  const fillIds = new Set(allFills.map((f) => f.id))
  if (
    closed.size !== episodes.length ||
    allFills.length !== metrics.fills ||
    fillIds.size !== metrics.fills ||
    session.fills.some((f) => !fillIds.has(f.id)) ||
    allFills.some((f) => f.realizedMicros === null || !before(f.at, calendar.closeAt))
  )
    return unavailable('UNATTRIBUTED_FILLS')

  let pairedDelta = 0n
  let firstOnlyDelta = 0n
  let withoutRollingDelta = 0n
  let convictionDelta = 0n
  const last = new Map<PortfolioRiskCluster, string>()
  const intents = []
  for (const { entry, createdAt, cluster, convictionAdmitted } of selected.sort((a, b) =>
    compareIntradayInstants(a.createdAt, b.createdAt),
  )) {
    const previous = last.get(cluster)
    if (previous !== undefined && !before(previous, createdAt)) return unavailable('AMBIGUOUS_INTENT_ORDER')
    last.set(cluster, createdAt)
    const outcome = entry.intentTerminalOutcome
    const episode = closed.get(entry.id)
    const filled = entry.filledQuantityAtoms !== '0'
    if (
      outcome == null ||
      (outcome === TerminalOutcome.Filled) !== entry.fullyFilled ||
      (filled && (outcome === TerminalOutcome.Rejected || outcome === TerminalOutcome.Blocked)) ||
      BigInt(entry.filledQuantityAtoms) > BigInt(entry.quantityAtoms) ||
      filled !== (episode !== undefined)
    )
      return unavailable('UNVERIFIED_TERMINAL_OUTCOME')
    if (
      episode !== undefined &&
      (episode.exited.length === 0 ||
        episode.entered.some((f) => before(f.at, createdAt) || !entry.orderIds.includes(f.orderId)) ||
        episode.exited.some((f) => {
          const order = orders.get(f.orderId)
          if (
            order === undefined ||
            order.symbol !== entry.symbol ||
            order.side === entry.side ||
            (order.entryId !== null && order.entryId !== entry.id)
          )
            return true
          if (order.parentId === null || entry.orderIds.includes(order.parentId)) return false
          // A standalone OCO stop names the protective profit limit as its parent.
          const parent = orders.get(order.parentId)
          return (
            !order.protective ||
            order.type !== OrderType.StopLimit ||
            order.entryId !== entry.id ||
            parent === undefined ||
            !parent.protective ||
            parent.type !== OrderType.Limit ||
            parent.parentId !== null ||
            parent.entryId !== entry.id ||
            parent.symbol !== order.symbol ||
            parent.side !== order.side
          )
        }) ||
        episode.exited.reduce((n, f) => n + BigInt(f.quantityAtoms), 0n) !== BigInt(entry.filledQuantityAtoms) ||
        episode.entered.reduce((n, f) => n + BigInt(f.quantityAtoms), 0n) !== BigInt(entry.filledQuantityAtoms))
    )
      return unavailable('UNVERIFIED_EPISODE')
    const fills = episode !== undefined ? [...episode.entered, ...episode.exited] : []
    const gross = fills.reduce((n, f) => n + BigInt(f.realizedMicros!), 0n)
    const directFees = fills.reduce((n, f) => n + BigInt(f.feeMicros), 0n)
    const skipped = previous !== undefined
    const avoided = directFees - gross
    withoutRollingDelta += avoided
    if (convictionAdmitted === false) convictionDelta += avoided
    if (skipped) pairedDelta += avoided
    if (intents.length > 0) firstOnlyDelta += avoided
    intents.push({
      createdAt,
      symbol: entry.symbol,
      side: entry.side,
      cluster,
      outcome,
      skipped,
      convictionAdmitted,
      filledQuantityAtoms: entry.filledQuantityAtoms,
      entryNotionalMicros: tradedNotionalMicros(episode?.entered ?? []).toString(),
      realizedMicros: gross.toString(),
      directFeesMicros: directFees.toString(),
    })
  }
  const measured = (delta: bigint) => ({
    status: 'MEASURED' as const,
    matchedNetRealizedMicros: (BigInt(netRealizedMicros) + delta).toString(),
    pairedDeltaMicros: delta.toString(),
  })
  // Only the session-wide control needs a unique first intent across clusters.
  const [first, second] = intents
  return {
    ...identity,
    ...measured(pairedDelta),
    withoutRolling: measured(withoutRollingDelta),
    // An independent filter on the same selected P2 intents. Keep unfilled attempts and opening trades.
    convictionOnly:
      vetoOnly && intents.every((i) => i.convictionAdmitted !== null)
        ? measured(convictionDelta)
        : unpriced('UNVERIFIED_VETO_TO_CONVICTION_COMPARISON'),
    firstIntentOnly:
      first !== undefined && second !== undefined && !before(first.createdAt, second.createdAt)
        ? unpriced('AMBIGUOUS_INTENT_ORDER')
        : measured(firstOnlyDelta),
    intents,
    skippedIntents: intents.filter((i) => i.skipped).length,
    skippedFilled: intents.filter((i) => i.skipped && i.filledQuantityAtoms !== '0').length,
    actualNetRealizedMicros: netRealizedMicros,
    unallocatedPostedFeesMicros,
  }
}
