import { Result, Schema } from 'effect'

import { GitSourceRevisionSchema, IsoDateSchema, strictParseOptions } from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import {
  analyzeJevCohort,
  inJevScope,
  jevPrograms,
  jevSlippage,
  sessionJevProgram,
  summarizeJevProtocolCohorts,
  xenonSystemOneProtocols,
  type JevProgram,
} from '@/tools/reports/scorecard/jev-cohort'
import {
  intradayLedger,
  intradaySymbols,
  renderProtocolCohorts,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import {
  AuditReceipt,
  AuditVerdict,
  type AuditSession,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'
import {
  attributionError,
  receiptHash,
  WeeklyAttributionInput,
} from '@/tools/reports/weekly-attribution/weekly-attribution-receipts'

export enum AttributionStatus {
  Qualifying = 'QUALIFYING',
  Watch = 'WATCH',
  Breach = 'BREACH',
}

const liveBudgetBps = AuditReceipt.fields.sessions.value.fields.slippageGate.fields.promotionBps.literal
const tradingDaysPerYear = 252
const minimumSharpeSessions = 5
const micros = 1_000_000
const oneDayMs = 86_400_000
const mean = (values: readonly number[]) => values.reduce((total, value) => total + value, 0) / values.length
const nz = (quantity: string | null) => quantity !== null && /[1-9]/.test(quantity)
const reject = (message: string, kind: string) => Result.fail(attributionError(message, { kind }))
const decode = Schema.decodeUnknownResult(WeeklyAttributionInput, strictParseOptions)
const money = (value: string | null) => (value === null ? null : BigInt(value))

type Day = {
  readonly openingEquity: bigint | null
  readonly net: bigint | null
  readonly turnover: bigint | null
  readonly hasExternalFlow: boolean
}
const missingDay: Day = { openingEquity: null, net: null, turnover: null, hasExternalFlow: false }
const sumKnown = (values: readonly (bigint | null)[]) =>
  values.reduce<bigint | null>((sum, value) => (sum === null || value === null ? null : sum + value), 0n)

const performance = (days: readonly Day[]) => {
  const net = sumKnown(days.map((day) => day.net))
  const turnover = sumKnown(days.map((day) => day.turnover))
  const start = days[0]?.openingEquity ?? null
  const returns = days.flatMap(({ openingEquity, net, hasExternalFlow }) =>
    openingEquity === null || openingEquity <= 0n || net === null || net < -openingEquity || hasExternalFlow
      ? []
      : [Number(net) / Number(openingEquity)],
  )
  let sharpe: number | null = null
  let maxDrawdown: number | null = null
  if (returns.length > 0 && returns.length === days.length) {
    let equity = 1
    let peak = 1
    maxDrawdown = 0
    for (const dailyReturn of returns) {
      equity *= 1 + dailyReturn
      peak = Math.max(peak, equity)
      maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak)
    }
    if (returns.length >= minimumSharpeSessions && returns.some((value) => value !== returns[0])) {
      const average = mean(returns)
      const sampleVariance = returns.reduce((sum, value) => sum + (value - average) ** 2, 0) / (returns.length - 1)
      sharpe = (Math.sqrt(tradingDaysPerYear) * average) / Math.sqrt(sampleVariance)
    }
  }
  return {
    netPnlMicros: net?.toString() ?? null,
    annualizedSharpe: sharpe,
    maxDrawdown,
    tradedNotionalMicros: turnover?.toString() ?? null,
    turnover: turnover === null || start === null || start <= 0n ? null : Number(turnover) / Number(start),
    sessionsWithNetPnl: days.filter((day) => day.net !== null).length,
    sessionsWithReturns: returns.length,
  }
}

const scopeIsV3 = (audit: AuditSession) => {
  const allowed = (symbol: string) => intradaySymbols.some((candidate) => candidate === symbol)
  return !(
    audit.entries.some(({ symbol, sleeve }) => !allowed(symbol) || sleeve !== IntradayAlphaPhase.NoiseAreaTrend) ||
    audit.bySymbol.some(({ symbol, fills }) => fills > 0 && !allowed(symbol)) ||
    audit.bySleeve.some(({ sleeve, fills }) => fills > 0 && sleeve !== IntradayAlphaPhase.NoiseAreaTrend) ||
    audit.positions.some(
      (position) =>
        !allowed(position.symbol) &&
        [position.openingQuantity, position.lastLedgerQuantity, position.lastBrokerQuantity].some(nz),
    )
  )
}

const intradayObservation = (audit: AuditSession, jev: JevProgram | undefined, protocolBound: boolean) => {
  const { evidence: e, metrics, slippageGate: gate } = audit
  const openingEquity = money(e.openingEquityMicros)
  const inScope = jev === undefined ? scopeIsV3(audit) : inJevScope(audit, jev)
  const completeFills = inScope && e.missingFillEvents === 0 && e.unresolvedFills === 0 && e.unverifiedDecisions === 0
  const finalized = inScope && protocolBound && intradayLedger(audit).settled
  const day: Day = {
    openingEquity,
    net: finalized ? money(metrics.netRealizedMicros) : null,
    turnover: finalized ? BigInt(metrics.tradedNotionalMicros) : null,
    hasExternalFlow: false,
  }
  return {
    day,
    breached: !inScope || audit.verdict === AuditVerdict.Fail || audit.alerts.length > 0,
    measured: completeFills ? (gate.roundTripBps ?? []) : [],
    slippageComplete:
      finalized &&
      (gate.roundTripBps !== undefined || gate.samples === 0) &&
      gate.unmatchedFilledEntries === 0 &&
      gate.unmeasuredRoundTrips === 0 &&
      gate.samples === metrics.roundTrip.samples &&
      metrics.unmeasuredRoundTrips === 0 &&
      (metrics.fills === 0 || gate.samples > 0),
  }
}

const badge = (breached: boolean, complete: boolean) =>
  breached ? AttributionStatus.Breach : complete ? AttributionStatus.Qualifying : AttributionStatus.Watch

const pooledSlippage = (observations: readonly ReturnType<typeof intradayObservation>[], expected: number) => {
  const samples = observations.flatMap(({ measured }) => measured).sort((a, b) => a - b)
  const lower = samples[Math.floor((samples.length - 1) / 2)]
  const upper = samples[Math.floor(samples.length / 2)]
  const meanBps = samples.length === 0 ? null : mean(samples)
  const medianBps = lower === undefined || upper === undefined ? null : lower / 2 + upper / 2
  const complete =
    samples.length > 0 && observations.length === expected && observations.every((row) => row.slippageComplete)
  const worst = Math.max(meanBps ?? -Infinity, medianBps ?? -Infinity)
  return {
    samples: samples.length,
    meanBps,
    medianBps,
    budgetBps: liveBudgetBps,
    complete,
    status: badge(worst > liveBudgetBps, complete && worst < liveBudgetBps),
  }
}

export const buildWeeklyAttributionReport = (input: unknown) =>
  Result.gen(function* () {
    const { audit, scorecard, accountEvidence } = yield* decode(input).pipe(
      Result.mapError((cause) => attributionError('Invalid weekly attribution input schema', cause)),
    )
    const first = audit.sessions[0]
    if (first === undefined)
      return yield* reject('At least one intraday audit session is required', 'MissingAuditSessions')
    const day = new Date(first.date)
    const monday = day.getTime() - ((day.getUTCDay() + 6) % 7) * oneDayMs
    const dateAt = (offset: number) => new Date(monday + offset * oneDayMs).toISOString().slice(0, 10)
    const start = dateAt(0)
    const friday = dateAt(4)
    const inWeek = (date: string) => date >= start && date <= friday
    const dates = new Set<string>()
    const slips = scorecard?.intraday.slippage
    const reported = slips !== undefined && 'cohort' in slips ? slips : undefined
    const cohortSelection = analyzeJevCohort(audit.sessions, reported?.strategyProtocol)
    if (
      cohortSelection === 'MIXED' ||
      (reported !== undefined && cohortSelection?.program.cohort !== reported.cohort) ||
      (reported?.strategyProtocol != null &&
        cohortSelection !== undefined &&
        !cohortSelection.mixedProtocols &&
        cohortSelection.singleProtocolHash !== null &&
        cohortSelection.singleProtocolHash !== reported.strategyProtocol)
    )
      return yield* reject('Cannot pool different Jev protocols', 'MixedJevProtocols')
    const jev = cohortSelection?.program
    const mixedJevProtocols = jev !== undefined && (cohortSelection?.mixedProtocols ?? false)
    const audits = new Map<string, ReturnType<typeof intradayObservation>>()
    for (const session of audit.sessions) {
      const { date, slippageGate, metrics } = session
      if (!inWeek(date) || audits.has(date))
        return yield* reject('Audit dates must be unique sessions in one trading week', 'InvalidAuditSession')
      const net = money(metrics.netRealizedMicros)
      const gross = money(metrics.realizedMicros)
      if (
        (slippageGate.roundTripBps !== undefined && slippageGate.roundTripBps.length !== slippageGate.samples) ||
        (net !== null &&
          (gross === null ||
            net !== gross - BigInt(metrics.directFeesMicros) - BigInt(metrics.unallocatedPostedFeesMicros)))
      )
        return yield* reject('Audit samples or net P&L do not reconcile', 'InvalidAuditTotals')
      dates.add(date)
      const program = jev === undefined ? undefined : sessionJevProgram(session, jev)
      // An older Jev receipt can borrow an exact daily binding only for its own digest-checked date.
      const boundByScorecard =
        reported?.strategyProtocol === program?.strategyProtocol &&
        scorecard?.sessions.some((row) => row.date === date && row.auditSessionSha256 !== null) === true
      const protocolBound =
        program === undefined ||
        session.strategyProtocolHashes?.length === 1 ||
        (!mixedJevProtocols && (boundByScorecard || !xenonSystemOneProtocols.includes(program.strategyProtocol)))
      audits.set(date, intradayObservation(session, program, protocolBound))
    }

    const binding = accountEvidence?.intraday
    if (binding !== undefined && binding.auditSha256 !== (yield* receiptHash(audit)))
      return yield* reject('Intraday audit digest attestation does not match the audit', 'AuditBindingMismatch')

    let matchedAuditSessions = 0
    if (scorecard !== undefined) {
      const seen = new Set<string>()
      const rawAudit = new Map(audit.sessions.map((session) => [session.date, session]))
      for (const row of scorecard.sessions) {
        if (seen.has(row.date)) return yield* reject('Duplicate scorecard session', 'DuplicateScorecardSession')
        seen.add(row.date)
        if (!inWeek(row.date)) continue
        if (row.registered) dates.add(row.date)
        const session = rawAudit.get(row.date)
        if (session === undefined || row.auditSessionSha256 === null) continue
        if ((yield* receiptHash(session)) !== row.auditSessionSha256)
          return yield* reject('Scorecard and audit disagree on session evidence', 'ScorecardBindingMismatch')
        if (
          reported?.strategyProtocol != null &&
          session.strategyProtocolHashes !== undefined &&
          (session.strategyProtocolHashes.length !== 1 ||
            session.strategyProtocolHashes[0] !== reported.strategyProtocol)
        )
          return yield* reject('Cannot pool different Jev protocols', 'MixedJevProtocols')
        matchedAuditSessions++
      }
      if (
        matchedAuditSessions === 0 &&
        reported?.strategyProtocol != null &&
        mixedJevProtocols &&
        cohortSelection!.distinctProtocolHashes.length > 0 &&
        !cohortSelection!.distinctProtocolHashes.includes(reported.strategyProtocol)
      )
        return yield* reject('Cannot pool different Jev protocols', 'MixedJevProtocols')
    }

    const sortedDates = [...dates].sort()
    const sessions = sortedDates.map((date) => ({
      date,
      intraday: audits.get(date)?.day ?? missingDay,
    }))
    const slippage =
      jev !== undefined
        ? mixedJevProtocols
          ? {
              samples: 0,
              meanBps: null,
              medianBps: null,
              cohort: jev.cohort,
              strategyProtocol: null,
              budgetBps: null,
              complete: false,
              status: AttributionStatus.Watch,
            }
          : {
              ...jevSlippage(audit.sessions, jev),
              cohort: jev.cohort,
              ...(cohortSelection!.singleProtocolHash === null
                ? {}
                : { strategyProtocol: cohortSelection!.singleProtocolHash }),
              budgetBps: null,
              complete: false,
              status: AttributionStatus.Watch,
            }
        : pooledSlippage([...audits.values()], sessions.length)

    const intraday = mixedJevProtocols
      ? {
          netPnlMicros: null,
          annualizedSharpe: null,
          maxDrawdown: null,
          tradedNotionalMicros: null,
          turnover: null,
          sessionsWithNetPnl: sessions.filter((row) => row.intraday.net !== null).length,
          sessionsWithReturns: 0,
        }
      : performance(sessions.map((row) => row.intraday))
    const protocolCohorts =
      jev !== undefined && (mixedJevProtocols || (cohortSelection?.distinctProtocolHashes.length ?? 0) > 0)
        ? summarizeJevProtocolCohorts(
            audit.sessions,
            jev,
            new Map([...audits.entries()].map(([date, observation]) => [date, observation.day.net])),
          )
        : undefined
    const complete = (summary: ReturnType<typeof performance>) =>
      summary.sessionsWithReturns === sessions.length &&
      summary.turnover !== null &&
      BigInt(summary.netPnlMicros ?? '0') > 0n
    const intradayStatus = badge(
      slippage.status === AttributionStatus.Breach || [...audits.values()].some((row) => row.breached),
      complete(intraday) && binding !== undefined && slippage.status === AttributionStatus.Qualifying,
    )

    return {
      schemaVersion: 'bayn.weekly-attribution-report.v2',
      week: { start, end: dateAt(6), sessions: sortedDates },
      status: intradayStatus,
      accounts: {
        intraday: {
          ...intraday,
          status: intradayStatus,
          identityBound: binding !== undefined,
          slippage,
          ...(protocolCohorts === undefined ? {} : { protocolCohorts }),
        },
      },
      scorecard: scorecard === undefined ? null : { gate: scorecard.QUALIFICATION_GATE, matchedAuditSessions },
    } as const
  })

export type WeeklyAttributionReport = Result.Result.Success<ReturnType<typeof buildWeeklyAttributionReport>>

export const renderWeeklyAttributionJson = (report: WeeklyAttributionReport) => JSON.stringify(report, null, 2)

export const renderWeeklyAttributionMarkdown = ({ week, status, accounts, scorecard }: WeeklyAttributionReport) => {
  const { slippage, identityBound } = accounts.intraday
  const protocolCohorts = 'protocolCohorts' in accounts.intraday ? accounts.intraday.protocolCohorts : undefined
  const decimal = (n: number | null, scale = 1, suffix = '') =>
    n === null ? '—' : `${(n * scale).toFixed(4)}${suffix}`
  const usd = (n: string | null) => (n === null ? '—' : `$${(Number(n) / micros).toFixed(2)}`)
  const label = slippage.budgetBps === null ? `#1 ${jevPrograms[slippage.cohort].label}` : '#1 Intraday v3 (QQQ + SMH)'
  const cohortLines =
    protocolCohorts !== undefined && protocolCohorts.length > 0
      ? [
          '',
          ...(protocolCohorts.length > 1 || protocolCohorts.some((row) => row.strategyProtocol === null)
            ? [
                '- Pooled weekly totals and slippage are withheld because the week spans distinct or mixed protocol histories.',
              ]
            : []),
          '- Trading net excludes operating/inference costs. Where settlement is incomplete, net is provisional and only the settled subtotal is shown.',
          '',
          ...renderProtocolCohorts(protocolCohorts),
        ]
      : []
  return [
    '# Bayn weekly attribution',
    '',
    `**${status}** · ${week.start} through ${week.end} · ${week.sessions.length} observed or registered sessions`,
    '',
    '| Account | Status | Net P&L | Annualized Sharpe | Max drawdown | Traded notional | Weekly turnover | P&L sessions |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| ${label} | **${accounts.intraday.status}** | ${usd(accounts.intraday.netPnlMicros)} | ${decimal(accounts.intraday.annualizedSharpe)} | ${decimal(accounts.intraday.maxDrawdown, 100, '%')} | ${usd(accounts.intraday.tradedNotionalMicros)} | ${decimal(accounts.intraday.turnover, 100, '%')} | ${accounts.intraday.sessionsWithNetPnl}/${week.sessions.length} |`,
    ...cohortLines,
    '',
    slippage.budgetBps === null
      ? `- **#1 ${jevPrograms[slippage.cohort].label} slippage** averaged ${decimal(slippage.meanBps)} bp across ${slippage.samples} measured round trips. Daily summaries alone cannot establish a pooled median or qualification. The audit account is ${identityBound ? 'matched' : 'unattested'}.`
      : `- **#1 B0 slippage: ${slippage.status}.** Mean ${decimal(slippage.meanBps)} bp; median ${decimal(slippage.medianBps)} bp; live budget ${slippage.budgetBps} bp (${slippage.samples} measured round trips${slippage.complete ? '' : '; incomplete evidence'}). Audit account binding: ${identityBound ? 'matched' : 'unattested'}.`,
    ...(scorecard === null
      ? []
      : [
          `- **Daily qualification scorecard: ${scorecard.gate}.** ${scorecard.matchedAuditSessions} audit sessions matched; the upstream gate may span a wider window.`,
        ]),
    '',
    '— = unavailable or not estimable. Badges describe evidence, not permission to trade.',
  ].join('\n')
}

// Rules-only subset of the collective-knowledge curator's strict knowledge-delta v1 contract.
const KnowledgeDelta = Schema.Struct({
  kind: Schema.Literal('knowledge-delta'),
  version: Schema.Literal(1),
  sourceCommit: GitSourceRevisionSchema,
  verificationNote: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  rules: Schema.NonEmptyArray(
    Schema.Struct({
      name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
    }),
  ),
})

const isSessionDate = Schema.is(IsoDateSchema)

export const buildWeeklyKnowledgeDelta = (report: WeeklyAttributionReport, sourceCommit: string) => {
  const { start } = report.week
  if (!isSessionDate(start)) return reject('Invalid week in knowledge delta evidence', 'InvalidWeek')
  const { slippage, identityBound } = report.accounts.intraday
  const rules = []
  // Only constant text and derived dates/counts/numbers enter the file, never receipt prose, paths or identifiers.
  if (identityBound && slippage.complete && slippage.meanBps !== null && slippage.medianBps !== null)
    rules.push({
      name: `Bayn B0 round-trip slippage, week of ${start}`,
      description: `Compare pooled measured B0 round trips with the ${slippage.budgetBps} bp live budget. Over ${slippage.samples} matched round trips, adverse mean was ${slippage.meanBps.toFixed(6)} bp and median was ${slippage.medianBps.toFixed(6)} bp. This week is an observation, not a promotion decision.`,
    })
  if (rules.length === 0) return reject('No verified slippage evidence for a knowledge delta', 'NoVerifiedKnowledge')
  return Schema.decodeUnknownResult(
    KnowledgeDelta,
    strictParseOptions,
  )({
    kind: 'knowledge-delta',
    version: 1,
    sourceCommit,
    verificationNote:
      'Recomputed from schema-validated weekly evidence: account-bound audit round trips. No individual trading records are included.',
    rules,
  }).pipe(Result.mapError((cause) => attributionError('Invalid weekly knowledge delta', cause)))
}
