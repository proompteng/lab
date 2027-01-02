import {
  isJevConsultationUnavailable,
  type JevConsultationReport,
  type JevHttpStatusByPurposeReport,
} from '@/src/jev/exit-advice-reporting'
import { feesSettled, type XenonPolicy } from '@/tools/reports/live-profitability/evidence'
import type { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import type { SessionSelectionExclusionsReport } from '@/tools/reports/live-profitability/selection-exclusions-schema'
import type { SessionTrading } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

type Report = ReturnType<typeof analyzeProfitability>
export const renderAuditJson = (report: Report) => JSON.stringify(report, null, 2)
const money = (micros: string | null, unit = '') => {
  if (micros === null) return '—'
  const value = BigInt(micros)
  const cents = ((value < 0n ? -value : value) + 5_000n) / 10_000n
  return `${value < 0n ? '-' : ''}${unit}${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`
}
export const dollars = (micros: string | null) => money(micros, '$')
const bps = (value: number | null) => (value === null ? '—' : value.toFixed(2))
const pct = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`)

const ms = (value: number | null) => (value === null ? '—' : value.toFixed(1))

const policyLabel = (policy: XenonPolicy | null) =>
  policy === null
    ? 'UNVERIFIED'
    : `${policy.strategyProtocol.slice(0, 12)} / ${policy.admissionMode} / ${policy.riskMultiplier}x / ${policy.observedRanking ? 'observed' : 'baseline'}`

export const renderXenonTrading = (
  date: string,
  { byBasket, byPolicy }: Pick<typeof SessionTrading.Type, 'byBasket' | 'byPolicy'>,
) => {
  if ((byBasket === undefined || byBasket.length === 0) && (byPolicy === undefined || byPolicy.length === 0)) return []
  const amounts = (row: NonNullable<typeof byBasket>[number] | NonNullable<typeof byPolicy>[number]) =>
    `${row.filledEntries} / ${row.entries} (${row.partiallyFilledEntries}) | ${row.fills} | ${money(row.grossRealizedMicros)} | ${money(row.directFeesMicros)} | ${money(row.afterDirectFeesMicros)} | ${money(row.tradedNotionalMicros)} |`
  return [
    '',
    `### ${date} — actual trade contributions`,
    'Basket and policy tables describe the same fills. Do not add them together. Neither allocates session cash fees.',
    ...(byBasket === undefined || byBasket.length === 0
      ? []
      : [
          '',
          '| Basket (minute) | Tags | Entry | Protocol / admission / risk / ranking | Filled / entries (partial) | Fills | Gross $ | Direct $ | After direct $ | Traded $ |',
          '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
          ...byBasket.map(
            (row) =>
              `| ${row.family} (${row.originatingMinute ?? '—'}) | ${row.tags.length === 0 ? '—' : row.tags.join(', ')} | ${row.entryKind} | ${policyLabel(row.policy)} | ${amounts(row)}`,
          ),
        ]),
    ...(byPolicy === undefined || byPolicy.length === 0
      ? []
      : [
          '',
          '| Protocol / admission / risk / ranking | Admitted / evaluated | Filled / entries (partial) | Fills | Gross $ | Direct $ | After direct $ | Traded $ |',
          '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
          ...byPolicy.map(
            (row) => `| ${policyLabel(row.policy)} | ${row.activeAdmitted} / ${row.evaluations} | ${amounts(row)}`,
          ),
        ]),
  ]
}

const formatStatusCounts = (counts: Readonly<Record<string, number>>) => {
  const entries = Object.entries(counts)
  return entries.length === 0 ? 'none' : entries.map(([status, count]) => `${status}=${count}`).join(', ')
}

export const renderJevConsultationsLine = (summary: JevConsultationReport) =>
  isJevConsultationUnavailable(summary)
    ? '- **Jev MANAGE consultations:** unavailable (restricted database role lacks SELECT on Jev evaluation/exit-advice tables).'
    : `- **Jev MANAGE consultations:** total ${summary.total} (valid HOLD ${summary.validHold}, valid EXIT ${summary.validExit}, failed HTTP ${summary.failedHttp}, invalid answer ${summary.invalidAnswer}, expired ${summary.expired}, pending ${summary.pending}, skipped ${summary.skipped}, action taken ${summary.actionTaken}); usage: ${summary.metered} metered (${summary.inputTokens} in / ${summary.outputTokens} out tokens), ${summary.notDispatched} not dispatched, ${summary.unknownUsage} unknown; HTTP: ${formatStatusCounts(summary.httpStatuses)}.`

export const renderJevHttpStatusByPurposeLine = (summary: JevHttpStatusByPurposeReport) =>
  isJevConsultationUnavailable(summary)
    ? '- **Jev HTTP status by purpose:** unavailable (restricted database role lacks SELECT on Jev evaluation tables).'
    : `- **Jev HTTP status by purpose:** ${(['ENTRY', 'MANAGE', 'OTHER'] as const)
        .map((purpose) => {
          const bucket = summary[purpose]
          return `${purpose} (n=${bucket.total}, ok=${bucket.received}, failed=${bucket.failed}, notDispatched=${bucket.notDispatched}, unknownUsage=${bucket.unknownUsage}: ${formatStatusCounts(bucket.byStatus)})`
        })
        .join('; ')}.`

const renderSelectionExclusions = (summary: SessionSelectionExclusionsReport): readonly string[] => {
  if (summary.status === 'UNAVAILABLE') {
    const reason =
      summary.reason === 'INSUFFICIENT_PRIVILEGES'
        ? 'restricted database role lacks SELECT on Jev batch plan/result tables'
        : 'session calendar bounds are unavailable'
    return [`- **Candidate selection exclusions:** unavailable (${reason}).`]
  }
  const categories = [
    'RANK_DISPLACED',
    'MISSING_DATA',
    'FRESHNESS',
    'NO_SIGNAL',
    'WEAK_ECONOMICS',
    'EXECUTION_CONSTRAINT',
    'OCCUPIED_SYMBOL',
    'JEV_INFERENCE_FAILURE',
    'JEV_REJECTION',
    'FUNDING_REJECTION',
    'EXPIRY',
    'UNKNOWN',
  ] as const
  const cohort = summary.rankDisplacementCohort
  const integrityIssues = [
    ...(summary.integrity.invalidPlanBatches > 0 ? [`invalidPlan=${summary.integrity.invalidPlanBatches}`] : []),
    ...(summary.integrity.invalidResultBatches > 0 ? [`invalidResult=${summary.integrity.invalidResultBatches}`] : []),
    ...(summary.integrity.observationHashMismatchBatches > 0
      ? [`observationHashMismatch=${summary.integrity.observationHashMismatchBatches}`]
      : []),
    ...(summary.integrity.missingRangeEndBatches > 0
      ? [`missingRangeEnd=${summary.integrity.missingRangeEndBatches}`]
      : []),
    ...(summary.integrity.missingObservationBatches > 0
      ? [`missingObservation=${summary.integrity.missingObservationBatches}`]
      : []),
    ...(summary.integrity.replayUnavailableBatches > 0
      ? [`replayUnavailable=${summary.integrity.replayUnavailableBatches}`]
      : []),
  ]
  const unplannedMinutes =
    summary.unplannedWindows.length === 0
      ? 'none'
      : summary.unplannedWindows.map((window) => `m${window.originatingMinute}`).join(', ')
  const planExcluded = formatStatusCounts(summary.rawBatchPlanCounts.excludedByReason)
  return [
    '',
    '### Candidate Selection & Exclusion Audit',
    '',
    `- **Scheduled windows:** ${summary.scheduledWindows.length} scheduled, ${summary.scheduledWindows.length - summary.unplannedWindows.length} planned/attempted, ${summary.unplannedWindows.length} unplanned (${unplannedMinutes}); ${summary.observedWindows.length} observed tick windows.`,
    `- **Saved batch attempts:** ${summary.totalAttempts} (${summary.verifiedReplayAttempts} verified replay, ${summary.unverifiedReplayAttempts} unverified); raw candidate checks: ${summary.totalRawCandidateChecks} (selected: ${summary.totalSelectedRawChecks}, reconciled: ${summary.reconciled ? 'yes' : 'NO'})${integrityIssues.length === 0 ? '' : `; integrity/replay notes: ${integrityIssues.join(', ')}`}.`,
    `- **Raw batch-plan status:** requested=${summary.rawBatchPlanCounts.requested}; excluded: ${planExcluded}.`,
    `- **Rank-displacement experiment:** **${cohort.verdict}** (${cohort.distinctDisplacedAlternatives} distinct displaced alternatives, ${cohort.rawDisplacedChecks} raw displaced checks; stages: ${formatStatusCounts(cohort.byStage)}${cohort.inconclusiveReason === null ? '' : `; reason: ${cohort.inconclusiveReason}`}).`,
    '',
    '| Category | Raw checks | Distinct opportunities |',
    '| --- | ---: | ---: |',
    ...categories.map(
      (category) =>
        `| ${category} | ${summary.rawAttemptCounts[category]} | ${summary.distinctOpportunityCounts[category]} |`,
    ),
    ...(summary.displacedAlternatives.length === 0
      ? []
      : [
          '',
          '| Minute | Setup | Displaced | Side | Stage | Selected | Cluster |',
          '| ---: | --- | --- | --- | --- | --- | --- |',
          ...summary.displacedAlternatives.map(
            (row) =>
              `| ${row.originatingMinute ?? '—'} | ${row.setupFamily ?? '—'} | ${row.displacedSymbol ?? row.symbol} | ${row.side ?? '—'} | ${row.stage} | ${row.selectedSymbol ?? '—'} | ${row.cluster ?? '—'} |`,
          ),
        ]),
  ]
}

export const renderAuditMarkdown = ({ sessions }: Report) =>
  [
    '# Bayn live profitability audit',
    ...sessions.flatMap((session) => {
      const { slippageGate: gate, evidence, decisionPriceSensitivity: sensitivity } = session
      const { sipFillSensitivity: sip, extraCostSensitivity: cost } = session
      const window = session.controller.window
      const coverage =
        window === null
          ? 'No regular hours or controller schedule retained.'
          : `${window.passes} passes during ${window.source === 'REGULAR_SESSION' ? 'regular hours' : 'the scheduled observation window'} (${window.startAt} to ${window.endAt}). ${window.longestGapMs === null ? 'Window has yet to start.' : `Longest gap through the cut was ${window.longestGapMs / 1_000} seconds.`}`
      const rows = [
        { name: 'Session', ...session.metrics },
        ...session.bySleeve.map((row) => ({ name: row.sleeve, ...row })),
        ...session.bySymbol.map((row) => ({ name: row.symbol, ...row })),
      ]
      const protocols = session.strategyProtocolHashes
      const protocolSuffix =
        protocols !== undefined && protocols.length > 0
          ? `; protocol${protocols.length === 1 ? '' : 's'}: ${protocols.map((h) => h.slice(0, 12)).join(', ')}`
          : ''
      return [
        '',
        `## ${session.date} — ${session.verdict}`,
        `Cut: ${session.asOf}; regular close: ${session.calendar?.closeAt ?? 'unknown'}${protocolSuffix}.`,
        '',
        ...(feesSettled(evidence.feeSettlementStatus)
          ? []
          : [`**Trading net is provisional (${evidence.feeSettlementStatus}).** The booked result is not final.`, '']),
        ...(session.xenonAttribution === undefined
          ? []
          : [
              `Ledger results deduct posted cash once at session level; last cash posting: ${evidence.lastCashFeePostedAt ?? '—'}. Operating and inference costs excluded.`,
              '',
            ]),
        '| Scope | Gross $ | After direct $ | Booked result $ | EOD unreal. $ | Fees $ | Traded $ | Ann. turnover | Entry filled / collar missed | Entry bp signal / ref / limit (median) | Stop filled / observed triggers | Gaps |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |',
        ...rows.map(
          (row) =>
            `| ${row.name} | ${money(row.realizedMicros)} | ${money(row.afterDirectFeesMicros ?? null)} | ${money(row.netRealizedMicros)} | ${money(row.eodUnrealizedMicros)} | ${money((BigInt(row.directFeesMicros) + BigInt(row.unallocatedPostedFeesMicros)).toString())} | ${money(row.tradedNotionalMicros)} | ${pct(row.annualizedTurnoverContribution)} | ${pct(row.entryFillRate)} / ${pct(row.collarMissRate)} | ${bps(row.entryVsSignal.medianBps)} / ${bps(row.entryVsReference.medianBps)} / ${bps(row.entryVsLimit.medianBps)} | ${pct(row.stopLimitFillRate)} / ${row.observedStopCrosses} | ${row.gapThroughIncidents} |`,
        ),
        '',
        `- **${gate.cohort}** RT mean / median: ${bps(gate.meanBps)} / ${bps(gate.medianBps)} bp (${gate.samples} measured, ${gate.unmeasuredRoundTrips} unmeasured, ${gate.unmatchedFilledEntries} unmatched filled entries); < ${gate.promotionBps} bp: **${gate.promotion}**; ${gate.fullPeriodBreakevenBps} bp full-period breakeven: **${gate.fullPeriodBreakeven}**; ${gate.recentBreakevenBps} bp recent: **${gate.recentBreakeven}**.`,
        `- Decision quotes cover ${sensitivity.coveredFills}/${session.metrics.fills} fills ($${money(sensitivity.coveredTradedNotionalMicros)} traded). Signed slippage in USD ${money(sensitivity.referenceSlippageMicros)}. Net in USD at those quotes ${money(sensitivity.repricedNetRealizedMicros)}. Other fills, sizes and fees stay fixed.`,
        `- Break-even cost on recorded fills is ${bps(cost.breakEvenBpsPerSide)} bp per side. Net after another 1 bp per side is USD ${money(cost.netAfterOneBpPerSideMicros)}. Both exclude operating costs.`,
        sip.coveredFills === 0
          ? `- Prior SIP quotes cover 0/${session.metrics.fills} fills. Repricing unavailable.`
          : `- Prior SIP quotes cover ${sip.coveredFills}/${session.metrics.fills} fills (USD ${money(sip.coveredTradedNotionalMicros)} traded). Signed slippage is USD ${money(sip.touchSlippageMicros)}. Holding other prices, sizes and fees fixed gives USD ${money(sip.repricedNetRealizedMicros)} net. Displayed size fell short by USD ${money(sip.excessNotionalMicros)} on ${sip.overdrawnQuoteSides} quote ${sip.overdrawnQuoteSides === 1 ? 'side' : 'sides'}. Repricing at those quotes would put ${sip.outsideRecordedLimitFills} of ${sip.coveredFills} covered fills outside their recorded limits.`,
        `- Controller completed ${session.controller.passes} passes across the day. ${coverage}`,
        `- Passes with NO_ADMISSIBLE_CUT (${session.controller.noAdmissibleCut}), CLOSE_MARKET_DATA_UNAVAILABLE (${session.controller.closeMarketDataUnavailable}) or CLOSE_WINDOW_EXPIRED (${session.controller.closeWindowExpired}).`,
        `- Alerts: ${session.alerts.join(', ') || 'none observed'}.`,
        `- Reconciliation: ${evidence.reconciliationExact === null ? 'unavailable' : evidence.reconciliationExact ? 'exact' : 'discrepancy'} at ${evidence.reconciliationAt ?? 'unknown'}; broker positions: ${evidence.brokerPositionCount ?? 'unknown'} at ${evidence.positionsAt ?? 'unknown'}; fresh EOD position evidence: ${evidence.eodEvidence ? 'yes' : 'no'}; pending fees: ${evidence.pendingFees}; working orders: ${evidence.unresolvedOrders}; unverified decisions / missing fill events / unresolved fills: ${evidence.unverifiedDecisions} / ${evidence.missingFillEvents} / ${evidence.unresolvedFills}.`,
        `- Session fee settlement is ${evidence.feeSettlementStatus}. ${evidence.modeledSessionDateFeesMicros == null ? 'No fee estimate is available.' : `The modeled session fee estimate is $${money(evidence.modeledSessionDateFeesMicros)}.`} Ledger totals use recorded debits only.`,
        ...session.positions
          .filter(
            (row) =>
              row.openingQuantity !== '0' ||
              row.lastLedgerQuantity !== '0' ||
              (row.regularCloseQuantity !== null && row.regularCloseQuantity !== '0') ||
              (row.lastBrokerQuantity !== null && row.lastBrokerQuantity !== '0'),
          )
          .map(
            (row) =>
              `- **${row.symbol} inventory:** opening ${row.openingQuantity}; regular close ${row.regularCloseQuantity ?? 'unknown'}; last ledger / broker ${row.lastLedgerQuantity} / ${row.lastBrokerQuantity ?? 'unknown'}.`,
          ),
        ...session.timedExitBreaches.map(
          (row) => `- **${row.symbol} timed exit:** due ${row.dueAt}; flat ${row.flatAt ?? 'not observed'}.`,
        ),
        ...session.protectiveStops.flatMap((row) => {
          const gap = row.gapThrough
          if (gap === null) return []
          const price =
            gap.source === 'QUOTE'
              ? `${gap.feed.toUpperCase()} opposite quote $${money(gap.oppositePriceMicros)}`
              : `non-executable broker position mark $${money(gap.markPriceMicros)}`
          return [
            `- **${row.symbol} stop-limit gap-through:** stop $${money(row.stopMicros)} / limit $${money(row.limitMicros)}; ${price} at ${gap.at} with unfilled quantity.`,
          ]
        }),
        `- IEX − SIP matched minute close drift: ${
          session.marketDrift.some(({ samples }) => samples > 0)
            ? session.marketDrift
                .filter(({ samples }) => samples > 0)
                .map(
                  (row) =>
                    `${row.symbol} ${bps(row.medianBps)} bp signed / ${bps(row.absolute.medianBps)} bp absolute median (n=${row.samples})`,
                )
                .join('; ')
            : 'unavailable (no same-symbol, same-minute pairs)'
        }.`,
        ...(session.byTag !== undefined && session.byTag.length > 0
          ? [
              '',
              '### Xenon v2d Per-Tag Attribution',
              '',
              '| Tag | Gross $ | After direct $ | Direct fees $ | Traded $ | Entry filled / collar missed | Entry bp signal / ref / limit (median) | RT median bp |',
              '| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |',
              ...session.byTag.map(
                (row) =>
                  `| ${row.tag} | ${money(row.realizedMicros)} | ${money(row.afterDirectFeesMicros ?? null)} | ${money(row.directFeesMicros)} | ${money(row.tradedNotionalMicros)} | ${pct(row.entryFillRate)} / ${pct(row.collarMissRate)} | ${bps(row.entryVsSignal.medianBps)} / ${bps(row.entryVsReference.medianBps)} / ${bps(row.entryVsLimit.medianBps)} | ${bps(row.roundTrip.medianBps)} |`,
              ),
            ]
          : []),
        ...(session.skipAttribution !== undefined
          ? [
              `- Skip/rejection attribution (${session.skipAttribution.totalSkipped} legs): ${
                session.skipAttribution.byTagAndReason.length === 0
                  ? 'none'
                  : session.skipAttribution.byTagAndReason
                      .map(
                        (row) =>
                          `${row.tag ?? 'UNTAGGED'}/${row.reason}: ${row.count} ($${money(row.plannedNotionalMicros)})`,
                      )
                      .join('; ')
              }.`,
            ]
          : []),
        ...(session.executionLatency !== undefined
          ? [
              `- Execution latency (median / p95 ms): barClose→decision ${ms(session.executionLatency.barCloseToDecisionMs.medianMs)}/${ms(session.executionLatency.barCloseToDecisionMs.p95Ms)} (n=${session.executionLatency.barCloseToDecisionMs.samples}), decision→submit ${ms(session.executionLatency.decisionToSubmitMs.medianMs)}/${ms(session.executionLatency.decisionToSubmitMs.p95Ms)} (n=${session.executionLatency.decisionToSubmitMs.samples}), submit→ack ${ms(session.executionLatency.submitToAckMs.medianMs)}/${ms(session.executionLatency.submitToAckMs.p95Ms)} (n=${session.executionLatency.submitToAckMs.samples}), ack→fill ${ms(session.executionLatency.ackToFirstFillMs.medianMs)}/${ms(session.executionLatency.ackToFirstFillMs.p95Ms)} (n=${session.executionLatency.ackToFirstFillMs.samples}), fill→protectionAck ${ms(session.executionLatency.fillToProtectionAckMs.medianMs)}/${ms(session.executionLatency.fillToProtectionAckMs.p95Ms)} (n=${session.executionLatency.fillToProtectionAckMs.samples}), barClose→fill ${ms(session.executionLatency.barCloseToFirstFillMs.medianMs)}/${ms(session.executionLatency.barCloseToFirstFillMs.p95Ms)} (n=${session.executionLatency.barCloseToFirstFillMs.samples}).`,
            ]
          : []),
        ...(session.jevConsultations === undefined ? [] : [renderJevConsultationsLine(session.jevConsultations)]),
        ...(session.jevHttpStatusByPurpose === undefined
          ? []
          : [renderJevHttpStatusByPurposeLine(session.jevHttpStatusByPurpose)]),
        ...(session.selectionExclusions === undefined ? [] : renderSelectionExclusions(session.selectionExclusions)),
        ...(session.xenonAttribution !== undefined
          ? (() => {
              const { byPhase, concentration, fees, jevFilter, cancellations } = session.xenonAttribution
              const phaseRow = (label: string, p: typeof byPhase.morningOverlay) =>
                `| ${label} | ${money(p.grossRealizedMicros)} | ${p.fills} | ${p.filledEntries} / ${p.canceledZeroFillEntries} / ${p.expiredZeroFillEntries} | ${p.uniqueSignals} (${p.entries}) | ${money(p.tradedNotionalMicros)} |`
              const unhedged = byPhase.openingBasket.unhedgedOpeningLegs
              const concText =
                concentration.topSymbol === null
                  ? 'unavailable'
                  : `${concentration.topSymbol} $${money(concentration.topSymbolGrossMicros)} (${pct(concentration.topSymbolShareOfGross)} of gross); ex-${concentration.topSymbol} gross $${money(concentration.grossExcludingTopSymbolMicros)}`
              const feeText = `direct $${money(fees.directFeesMicros)}, unallocated posted $${money(fees.unallocatedPostedFeesMicros)}, pending ${fees.pendingFees} (${fees.feeSettlementStatus}); modeled session fee estimate $${money(fees.modeledSessionDateFeesMicros)}, 2027 resumed-TAF fee estimate $${money(fees.modeledResumedTaf2027FeesMicros)}, gross minus 2027 fee estimate $${money(fees.grossMinusModeled2027FeesMicros)}${fees.subScopeNetExcludesUnallocatedFees ? ' — note: symbol/tag/phase rows exclude unallocated posted/pending fees' : ''}`
              const cancelText = `${cancellations.submittedEntryOrders} submitted, ${cancellations.filledEntryOrders} filled, ${cancellations.canceledZeroFillEntryOrders} canceled zero-fill, ${cancellations.expiredZeroFillEntryOrders} expired, ${cancellations.rejectedEntryOrders} rejected${
                cancellations.bySymbol.length === 0
                  ? ''
                  : ` (${cancellations.bySymbol.map((r) => `${r.symbol}: ${r.filled}/${r.submitted} filled, ${r.canceledZeroFill} canceled`).join('; ')})`
              }`
              const jevText =
                jevFilter === null
                  ? 'no Jev evaluations recorded'
                  : `${jevFilter.uniqueEvaluations} unique (${jevFilter.rawEvaluations} raw), ${jevFilter.usableAnswers} usable / ${jevFilter.unusableAnswers} unusable; active ${jevFilter.activePolicy}: ${jevFilter.activeAdmitted} admitted / ${jevFilter.activeRejected} rejected; counterfactual CONVICTION: ${jevFilter.counterfactualConvictionAdmitted} admitted / ${jevFilter.counterfactualConvictionRejected} rejected; basket-hedge dropped: ${jevFilter.basketDropped}`
              return [
                '',
                '### Xenon Matched-Decision Attribution',
                '',
                '| Phase | Gross $ | Fills | Entries filled / canceled / expired | Unique signals (raw) | Traded $ |',
                '| --- | ---: | ---: | --- | ---: | ---: |',
                phaseRow('Opening basket (F1/F3_W1A)', byPhase.openingBasket),
                phaseRow('Morning overlay (F3_W1B)', byPhase.morningOverlay),
                phaseRow('Rolling (P2_MID)', byPhase.rolling),
                '',
                ...(unhedged.length > 0 ? [`- **Unhedged opening legs filled:** ${unhedged.join(', ')}.`] : []),
                `- **Concentration:** ${concText}.`,
                `- **Fees & later settlement:** ${feeText}.`,
                `- **Jev filter (matched decisions):** ${jevText}.`,
                `- **Entry order cancellations:** ${cancelText}.`,
                ...renderXenonTrading(session.date, session.xenonAttribution),
              ]
            })()
          : []),
      ]
    }),
    ...(sessions.length === 0 ? ['', 'No sessions in the selected evidence.'] : []),
  ].join('\n')
