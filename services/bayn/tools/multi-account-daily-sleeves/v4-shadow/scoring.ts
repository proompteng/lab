import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { sha256 } from '@/src/hash'
import { calculateSessionFees } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { utcInstantFromEpochMillis } from '@/src/time'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import { minuteMs } from '../intraday-shadow/data'
import type { ShadowSession } from '../intraday-shadow/market'
import type { ShadowQuote } from '../intraday-shadow/quotes'
import { v4NextDueMinute } from './schedule'
import { evaluateQuoteMark } from './settlement'
import { controlPrograms, historySessionsLimit, v4ShadowPolicy, v4ShadowVariants } from './policy'
import {
  before,
  digest,
  sameTime,
  sipAuditKey,
  type V4ShadowFeedMetrics,
  type V4ShadowJournal,
  type V4ShadowSessionReceipt,
  type V4ShadowSipAuditMap,
  type V4ShadowSleeve,
  type V4ShadowTicket,
  type V4ShadowVariantConfig,
  type V4ShadowVariantSummary,
} from './types'

const scoreTicketFeed = (
  tickets: readonly V4ShadowTicket[],
  mode: 'iex' | 'sip' | 'sipUncapped',
  sipQuotes: V4ShadowSipAuditMap,
  feeAt: string,
): V4ShadowFeedMetrics => {
  let proposedLegs = 0
  let filledLegs = 0
  let closedLegs = 0
  let collarMisses = 0
  let missingQuotes = 0
  let turnoverMicros = 0n
  let grossPnlMicros = 0n
  let spreadCostMicros = 0n
  let feesMicros = 0n
  let displayed = true
  // Staggered positions in the same book can share a closing quote.
  const remaining = new Map<string, bigint>()
  const covers = (symbol: string, quote: ShadowQuote | null, buy: boolean, shares: bigint) => {
    if (quote === null) return false
    const key = `${symbol}:${quote.at}:${buy ? 'ask' : 'bid'}`
    const available = remaining.get(key) ?? BigInt(buy ? quote.askSize : quote.bidSize)
    remaining.set(key, available - shares)
    return shares <= available
  }

  for (const ticket of tickets) {
    proposedLegs += 1
    const entryMark =
      mode === 'iex'
        ? ticket.iexEntry
        : evaluateQuoteMark(ticket.direction, 'entry', sipQuotes[sipAuditKey(ticket.symbol, ticket.decidedAt)], {
            entryLimitMicros: BigInt(ticket.entryLimitMicros),
          })

    const entryAdmitted =
      mode === 'sipUncapped'
        ? entryMark.fillPriceMicros !== null
        : entryMark.status === 'filled' && entryMark.fillPriceMicros !== null

    if (!entryAdmitted || entryMark.fillPriceMicros === null) {
      if (entryMark.status === 'collar_miss') collarMisses += 1
      else missingQuotes += 1
      continue
    }
    filledLegs += 1

    const exitMark =
      ticket.exitDecidedAt === null
        ? null
        : mode === 'iex'
          ? ticket.iexExit
          : evaluateQuoteMark(
              ticket.direction,
              'exit',
              sipQuotes[sipAuditKey(ticket.symbol, ticket.exitDecidedAt)],
              ticket.exitReason === 'PROTECTIVE_STOP' ? { stopLimitMicros: BigInt(ticket.stopLimitPriceMicros) } : {},
            )

    if (exitMark === null || exitMark.fillPriceMicros === null) {
      missingQuotes += 1
      continue
    }

    closedLegs += 1
    const shares = BigInt(ticket.shares)
    const long = ticket.direction === 'LONG'
    displayed =
      displayed &&
      entryMark.status === 'filled' &&
      exitMark.stopCollarPass !== false &&
      covers(ticket.symbol, entryMark.quote, long, shares) &&
      covers(ticket.symbol, exitMark.quote, !long, shares)
    const qtyAtoms = BigInt(ticket.quantityAtoms)
    const entryPrice = BigInt(entryMark.fillPriceMicros)
    const exitPrice = BigInt(exitMark.fillPriceMicros)
    const entryNotional = shares * entryPrice
    const exitNotional = shares * exitPrice
    turnoverMicros += entryNotional + exitNotional
    grossPnlMicros +=
      ticket.direction === 'LONG' ? (exitPrice - entryPrice) * shares : (entryPrice - exitPrice) * shares
    if (entryMark.spreadCostMicros !== null) spreadCostMicros += BigInt(entryMark.spreadCostMicros) * shares
    if (exitMark.spreadCostMicros !== null) spreadCostMicros += BigInt(exitMark.spreadCostMicros) * shares

    const feeRes = calculateSessionFees(
      [
        {
          symbol: ticket.symbol,
          side: ticket.direction === 'LONG' ? 'buy' : 'sell',
          quantityAtoms: qtyAtoms,
          notionalMicros: entryNotional,
        },
        {
          symbol: ticket.symbol,
          side: ticket.direction === 'LONG' ? 'sell' : 'buy',
          quantityAtoms: qtyAtoms,
          notionalMicros: exitNotional,
        },
      ],
      intradayExecutionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      feeAt,
    )
    if (Result.isSuccess(feeRes)) {
      feesMicros += feeRes.success.cashMicros
    } else {
      displayed = false
    }
  }

  const netPnlMicros = grossPnlMicros - feesMicros
  const stressCost = (bps: bigint) => (turnoverMicros * bps + 19_999n) / 20_000n
  // turnoverMicros = entryNotional + exitNotional = 2 * single-side notional, so bps RT = turnover * bps / 20_000
  return {
    proposedLegs,
    filledLegs,
    closedLegs,
    unresolvedExits: filledLegs - closedLegs,
    collarMisses,
    missingQuotes,
    fillRateBps: proposedLegs === 0 ? null : Math.round((filledLegs * 10_000) / proposedLegs),
    turnoverMicros: turnoverMicros.toString(),
    grossPnlMicros: grossPnlMicros.toString(),
    spreadCostMicros: spreadCostMicros.toString(),
    feesMicros: feesMicros.toString(),
    netPnlMicros: netPnlMicros.toString(),
    displayedNetPnlMicros:
      displayed && missingQuotes === 0 && closedLegs === filledLegs ? netPnlMicros.toString() : null,
    stressed1bpNetMicros: (netPnlMicros - stressCost(1n)).toString(),
    stressed2bpNetMicros: (netPnlMicros - stressCost(2n)).toString(),
    stressed5bpNetMicros: (netPnlMicros - stressCost(5n)).toString(),
  }
}

export const finalizeV4ShadowSession = (input: {
  readonly journal: V4ShadowJournal
  readonly sipQuotes: V4ShadowSipAuditMap
  readonly auditComplete: boolean
  readonly nextOpenAt: string | null
  readonly auditedAt: string
  readonly variants?: readonly V4ShadowVariantConfig[]
}): V4ShadowSessionReceipt => {
  const { journal, sipQuotes, auditComplete, nextOpenAt, auditedAt } = input
  const variants = input.variants ?? v4ShadowVariants
  const openAt = utcInstantFromEpochMillis(journal.openMs)
  const closeAt = utcInstantFromEpochMillis(journal.openMs + journal.minutes * minuteMs)
  const sleeves: readonly V4ShadowSleeve[] = ['NOISE_AREA_TREND', 'MIDDAY_REVERSION']

  const variantSummaries: V4ShadowVariantSummary[] = variants.map((variant) => {
    const variantTickets = journal.tickets.filter((t) => t.variantId === variant.id)
    return {
      variantId: variant.id,
      kind: variant.kind,
      iex: scoreTicketFeed(variantTickets, 'iex', sipQuotes, closeAt),
      sip: scoreTicketFeed(variantTickets, 'sip', sipQuotes, closeAt),
      sipUncapped: scoreTicketFeed(variantTickets, 'sipUncapped', sipQuotes, closeAt),
      bySleeve: sleeves.map((sleeve) => {
        const sleeveTickets = variantTickets.filter((t) => t.sleeve === sleeve)
        return {
          sleeve,
          iex: scoreTicketFeed(sleeveTickets, 'iex', sipQuotes, closeAt),
          sip: scoreTicketFeed(sleeveTickets, 'sip', sipQuotes, closeAt),
          sipUncapped: scoreTicketFeed(sleeveTickets, 'sipUncapped', sipQuotes, closeAt),
        }
      }),
    }
  })

  const primary = variantSummaries[0]!
  const sortedTicketFingerprints = journal.tickets
    .map((t) => ({
      ticketId: t.ticketId,
      decidedAt: t.decidedAt,
      exitDecidedAt: t.exitDecidedAt,
      exitReason: t.exitReason,
      iexEntryStatus: t.iexEntry.status,
      iexEntryPrice: t.iexEntry.fillPriceMicros,
      iexExitPrice: t.iexExit?.fillPriceMicros ?? null,
    }))
    .toSorted((a, b) => a.ticketId.localeCompare(b.ticketId))
  const sortedSipEntries = Object.entries(sipQuotes).toSorted(([a], [b]) => a.localeCompare(b))

  const evidenceHash = digest({
    session: journal.session,
    policy: v4ShadowPolicy.hash,
    baselineHash: journal.baselineHash,
    cuts: journal.cuts,
    tickets: sortedTicketFingerprints,
    sipQuotes: sortedSipEntries,
  })

  const receiptDay: ShadowSession = {
    session: journal.session,
    openMs: journal.openMs,
    minutes: journal.minutes,
  }
  const reachedScheduleEnd = v4NextDueMinute(receiptDay, journal.lastMinute, journal, variants) === null
  const evaluationComplete =
    journal.evaluatedTicks > 0 &&
    journal.missedDecisionWindows === 0 &&
    journal.barExpected > 0 &&
    journal.barMissing < journal.barExpected &&
    reachedScheduleEnd

  return {
    schemaVersion: 'bayn.v4-shadow-session-receipt.v1',
    date: journal.session,
    openAt,
    closeAt,
    nextOpenAt,
    minutes: journal.minutes,
    policy: v4ShadowPolicy.hash,
    revision: journal.revision,
    warmedUpBeforeOpen: journal.warmedUpBeforeOpen,
    evaluatedTicks: journal.evaluatedTicks,
    missedDecisionWindows: journal.missedDecisionWindows,
    evaluationComplete,
    auditComplete,
    auditedAt,
    baselineHash: journal.baselineHash,
    evidenceHash,
    barCoverage: { expected: journal.barExpected, missing: journal.barMissing },
    primaryVariantId: primary.variantId,
    primary,
    variants: variantSummaries,
  }
}

export const measureV4Shadow = (
  account: string,
  session: AuditSession,
  intraday: { readonly netRealizedMicros: string | null; readonly alerts: readonly string[] },
  clocks: { readonly strategyProtocol: string | null; readonly nextOpen: string | null } | null | undefined,
  receipt: V4ShadowSessionReceipt | null,
) => {
  try {
    const netRealizedMicros = intraday.netRealizedMicros
    if (
      receipt === null ||
      clocks?.nextOpen == null ||
      clocks.strategyProtocol == null ||
      session.calendar === null ||
      netRealizedMicros === null
    )
      return null
    const control = controlPrograms.find((p) => p.strategyProtocol === clocks.strategyProtocol)
    if (control === undefined) return null
    if (
      receipt.date !== session.date ||
      receipt.policy !== v4ShadowPolicy.hash ||
      !receipt.auditComplete ||
      !receipt.warmedUpBeforeOpen ||
      !receipt.evaluationComplete ||
      receipt.evaluatedTicks <= 0 ||
      receipt.missedDecisionWindows > 0 ||
      receipt.primary.sip.unresolvedExits > 0 ||
      receipt.primary.iex.unresolvedExits > 0 ||
      receipt.variants.some((variant) => variant.sip.unresolvedExits > 0 || variant.iex.unresolvedExits > 0) ||
      session.pendingFees !== 0 ||
      session.missingFillEvents !== 0 ||
      session.unverifiedDecisions !== 0 ||
      intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') ||
      intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') ||
      intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    ) {
      return null
    }
    const controlNet = BigInt(netRealizedMicros)
    const primarySipNet = BigInt(receipt.primary.sip.netPnlMicros)
    const primaryIexNet = BigInt(receipt.primary.iex.netPnlMicros)

    return {
      date: session.date,
      accountHash: sha256(account),
      controlCohort: control.cohort,
      controlProtocol: control.strategyProtocol,
      open: session.calendar.openAt,
      nextOpen: clocks.nextOpen,
      policy: v4ShadowPolicy.hash,
      baselineHash: receipt.baselineHash,
      evidenceHash: receipt.evidenceHash,
      controlNetMicros: controlNet.toString(),
      iexDeltaVsControlMicros: (primaryIexNet - controlNet).toString(),
      sipDeltaVsControlMicros: (primarySipNet - controlNet).toString(),
      primaryVariantId: receipt.primaryVariantId,
      primary: receipt.primary,
      variants: receipt.variants,
    }
  } catch {
    return null
  }
}

export type V4ShadowDay = NonNullable<ReturnType<typeof measureV4Shadow>>

export interface V4ShadowTrack {
  readonly observations: readonly V4ShadowDay[]
  readonly lastFrozenAt: string
  readonly sourceRevision: string
  readonly historyHash: string
}

const sumBigInts = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n)

const aggregateRolling = (observations: readonly V4ShadowDay[]) => {
  const n = observations.length
  const controlMicros = sumBigInts(observations.map((d) => BigInt(d.controlNetMicros)))
  const iexNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.iex.netPnlMicros)))
  const sipNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.netPnlMicros)))
  const sipStressed2bpNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.stressed2bpNetMicros)))
  const sipStressed5bpNetMicros = sumBigInts(observations.map((d) => BigInt(d.primary.sip.stressed5bpNetMicros)))
  const sipDeltaVsControlMicros = sumBigInts(observations.map((d) => BigInt(d.sipDeltaVsControlMicros)))
  const bestSipDelta = observations.reduce((best, d) => {
    const v = BigInt(d.sipDeltaVsControlMicros)
    return v > best ? v : best
  }, 0n)
  const iexProposed = observations.reduce((s, d) => s + d.primary.iex.proposedLegs, 0)
  const iexFilled = observations.reduce((s, d) => s + d.primary.iex.filledLegs, 0)
  const sipProposed = observations.reduce((s, d) => s + d.primary.sip.proposedLegs, 0)
  const sipFilled = observations.reduce((s, d) => s + d.primary.sip.filledLegs, 0)

  const sleeves: readonly V4ShadowSleeve[] = ['NOISE_AREA_TREND', 'MIDDAY_REVERSION']
  const bySleeve = sleeves.map((sleeve) => {
    const items = observations.flatMap((d) => d.primary.bySleeve.filter((b) => b.sleeve === sleeve))
    return {
      sleeve,
      iexNetMicros: sumBigInts(items.map((x) => BigInt(x.iex.netPnlMicros))).toString(),
      sipNetMicros: sumBigInts(items.map((x) => BigInt(x.sip.netPnlMicros))).toString(),
      sipStressed2bpNetMicros: sumBigInts(items.map((x) => BigInt(x.sip.stressed2bpNetMicros))).toString(),
      sipFilledLegs: items.reduce((s, x) => s + x.sip.filledLegs, 0),
    }
  })

  const variantIds = [...new Set(observations.flatMap((d) => d.variants.map((v) => v.variantId)))]
  const variants = variantIds.map((variantId) => {
    const items = observations.flatMap((d) => d.variants.filter((v) => v.variantId === variantId))
    const vSipNet = sumBigInts(items.map((x) => BigInt(x.sip.netPnlMicros)))
    const vSip2bp = sumBigInts(items.map((x) => BigInt(x.sip.stressed2bpNetMicros)))
    const vIexNet = sumBigInts(items.map((x) => BigInt(x.iex.netPnlMicros)))
    const vProp = items.reduce((s, x) => s + x.sip.proposedLegs, 0)
    const vFill = items.reduce((s, x) => s + x.sip.filledLegs, 0)
    return {
      variantId,
      sessions: items.length,
      iexNetMicros: vIexNet.toString(),
      sipNetMicros: vSipNet.toString(),
      displayedSipNetMicros: items.every((item) => item.sip.displayedNetPnlMicros === item.sip.netPnlMicros)
        ? vSipNet.toString()
        : null,
      sipStressed2bpNetMicros: vSip2bp.toString(),
      avgDailySipNetMicros: items.length === 0 ? '0' : (vSipNet / BigInt(items.length)).toString(),
      sipFillRateBps: vProp === 0 ? null : Math.round((vFill * 10_000) / vProp),
    }
  })

  return {
    pairedSessions: n,
    controlMicros: controlMicros.toString(),
    iexNetMicros: iexNetMicros.toString(),
    sipNetMicros: sipNetMicros.toString(),
    sipStressed2bpNetMicros: sipStressed2bpNetMicros.toString(),
    sipStressed5bpNetMicros: sipStressed5bpNetMicros.toString(),
    sipDeltaVsControlMicros: sipDeltaVsControlMicros.toString(),
    sipDeltaExBestDayMicros: (sipDeltaVsControlMicros - bestSipDelta).toString(),
    avgDailySipNetMicros: n === 0 ? '0' : (sipNetMicros / BigInt(n)).toString(),
    iexFillRateBps: iexProposed === 0 ? null : Math.round((iexFilled * 10_000) / iexProposed),
    sipFillRateBps: sipProposed === 0 ? null : Math.round((sipFilled * 10_000) / sipProposed),
    bySleeve,
    variants,
  }
}

export const learnV4Shadow = (
  previous: V4ShadowTrack | null,
  day: V4ShadowDay,
  frozenAt: string,
  sourceRevision: string,
) => {
  if (
    day.policy !== v4ShadowPolicy.hash ||
    !before(day.open, frozenAt) ||
    !before(frozenAt, day.nextOpen) ||
    !before(day.open, day.nextOpen)
  ) {
    return null
  }
  const prior = previous?.observations ?? []
  if (
    previous !== null &&
    (prior.length === 0 ||
      previous.historyHash !== digest(prior) ||
      prior.some(
        (d, i) =>
          d.policy !== v4ShadowPolicy.hash ||
          (i > 0 &&
            (d.accountHash !== prior[i - 1]!.accountHash ||
              d.controlProtocol !== prior[i - 1]!.controlProtocol ||
              !sameTime(d.open, prior[i - 1]!.nextOpen))),
      ))
  ) {
    return null
  }
  const last = prior.at(-1)
  if (last !== undefined && (day.accountHash !== last.accountHash || !before(last.open, day.open))) return null
  if (previous !== null && !before(previous.lastFrozenAt, frozenAt)) return null

  const rotatedControlFrom =
    last !== undefined && day.controlProtocol !== last.controlProtocol ? last.controlProtocol : null
  const missedOpen = last !== undefined && rotatedControlFrom === null && !sameTime(day.open, last.nextOpen)
  const observations = (missedOpen || rotatedControlFrom !== null ? [day] : [...prior, day]).slice(
    -historySessionsLimit,
  )
  const track: V4ShadowTrack = {
    observations,
    lastFrozenAt: frozenAt,
    sourceRevision,
    historyHash: digest(observations),
  }

  return {
    track,
    report: {
      mode: 'shadow' as const,
      session: day.date,
      frozenAt,
      sourceRevision,
      policyHash: v4ShadowPolicy.hash,
      candidateSchemaVersion: v4ShadowPolicy.candidateSchemaVersion,
      candidateProtocol: v4ShadowPolicy.candidateProtocol,
      controlCohort: day.controlCohort,
      controlProtocol: day.controlProtocol,
      evaluationScope: v4ShadowPolicy.evaluationScope,
      continuity: missedOpen
        ? ('reset' as const)
        : rotatedControlFrom !== null
          ? ('rotated' as const)
          : ('continuous' as const),
      rotatedControlFrom,
      evidenceHash: day.evidenceHash,
      baselineHash: day.baselineHash,
      day: {
        controlNetMicros: day.controlNetMicros,
        iexDeltaVsControlMicros: day.iexDeltaVsControlMicros,
        sipDeltaVsControlMicros: day.sipDeltaVsControlMicros,
        primaryVariantId: day.primaryVariantId,
        primary: day.primary,
        variants: day.variants,
      },
      rolling: aggregateRolling(observations),
    },
  }
}
