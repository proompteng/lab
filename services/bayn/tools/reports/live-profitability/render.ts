import type { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'

type Report = ReturnType<typeof analyzeProfitability>
export const renderAuditJson = (report: Report) => JSON.stringify(report, null, 2)
const money = (micros: string | null) => (micros === null ? '—' : (Number(micros) / 1_000_000).toFixed(2))
const bps = (value: number | null) => (value === null ? '—' : value.toFixed(2))
const pct = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`)

const ms = (value: number | null) => (value === null ? '—' : value.toFixed(1))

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
        '| Scope | Gross $ | Net $ | EOD unreal. $ | Fees $ | Traded $ | Ann. turnover | Entry filled / collar missed | Entry bp signal / ref / limit (median) | Stop filled / observed triggers | Gaps |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |',
        ...rows.map(
          (row) =>
            `| ${row.name} | ${money(row.realizedMicros)} | ${money(row.netRealizedMicros)} | ${money(row.eodUnrealizedMicros)} | ${money((BigInt(row.directFeesMicros) + BigInt(row.unallocatedPostedFeesMicros)).toString())} | ${money(row.tradedNotionalMicros)} | ${pct(row.annualizedTurnoverContribution)} | ${pct(row.entryFillRate)} / ${pct(row.collarMissRate)} | ${bps(row.entryVsSignal.medianBps)} / ${bps(row.entryVsReference.medianBps)} / ${bps(row.entryVsLimit.medianBps)} | ${pct(row.stopLimitFillRate)} / ${row.observedStopCrosses} | ${row.gapThroughIncidents} |`,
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
              '| Tag | Gross $ | Net $ | Fees $ | Traded $ | Entry filled / collar missed | Entry bp signal / ref / limit (median) | RT median bp |',
              '| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |',
              ...session.byTag.map(
                (row) =>
                  `| ${row.tag} | ${money(row.realizedMicros)} | ${money(row.netRealizedMicros)} | ${money((BigInt(row.directFeesMicros) + BigInt(row.unallocatedPostedFeesMicros)).toString())} | ${money(row.tradedNotionalMicros)} | ${pct(row.entryFillRate)} / ${pct(row.collarMissRate)} | ${bps(row.entryVsSignal.medianBps)} / ${bps(row.entryVsReference.medianBps)} / ${bps(row.entryVsLimit.medianBps)} | ${bps(row.roundTrip.medianBps)} |`,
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
        ...(session.xenonAttribution !== undefined
          ? (() => {
              const { byPhase, concentration, fees, jevFilter, p2SingleLegShadow, realizedPairShadow, cancellations } =
                session.xenonAttribution
              const phaseRow = (label: string, p: typeof byPhase.morningOverlay) =>
                `| ${label} | ${money(p.grossRealizedMicros)} | ${p.fills} | ${p.filledEntries} / ${p.canceledZeroFillEntries} / ${p.expiredZeroFillEntries} | ${p.uniqueSignals} (${p.entries}) | ${money(p.tradedNotionalMicros)} |`
              const unhedged = byPhase.openingBasket.unhedgedOpeningLegs
              const concText =
                concentration.topSymbol === null
                  ? 'unavailable'
                  : `${concentration.topSymbol} $${money(concentration.topSymbolGrossMicros)} (${pct(concentration.topSymbolShareOfGross)} of gross); ex-${concentration.topSymbol} gross $${money(concentration.grossExcludingTopSymbolMicros)}`
              const feeText = `direct $${money(fees.directFeesMicros)}, unallocated posted $${money(fees.unallocatedPostedFeesMicros)}, pending ${fees.pendingFees} (${fees.feeSettlementStatus}); modeled session fees $${money(fees.modeledSessionDateFeesMicros)}, 2027 resumed-TAF fees $${money(fees.modeledResumedTaf2027FeesMicros)}, gross minus 2027 fees $${money(fees.grossMinusModeled2027FeesMicros)}${fees.subScopeNetExcludesUnallocatedFees ? ' — note: symbol/tag/phase rows exclude unallocated posted/pending fees' : ''}`
              const cancelText = `${cancellations.submittedEntryOrders} submitted, ${cancellations.filledEntryOrders} filled, ${cancellations.canceledZeroFillEntryOrders} canceled zero-fill, ${cancellations.expiredZeroFillEntryOrders} expired, ${cancellations.rejectedEntryOrders} rejected${
                cancellations.bySymbol.length === 0
                  ? ''
                  : ` (${cancellations.bySymbol.map((r) => `${r.symbol}: ${r.filled}/${r.submitted} filled, ${r.canceledZeroFill} canceled`).join('; ')})`
              }`
              const jevText =
                jevFilter === null
                  ? 'no Jev evaluations recorded'
                  : `${jevFilter.uniqueEvaluations} unique (${jevFilter.rawEvaluations} raw), ${jevFilter.usableAnswers} usable / ${jevFilter.unusableAnswers} unusable; active ${jevFilter.activePolicy}: ${jevFilter.activeAdmitted} admitted / ${jevFilter.activeRejected} rejected; counterfactual CONVICTION: ${jevFilter.counterfactualConvictionAdmitted} admitted / ${jevFilter.counterfactualConvictionRejected} rejected; basket-hedge dropped: ${jevFilter.basketDropped}`
              const pairLines =
                realizedPairShadow === undefined
                  ? []
                  : (() => {
                      const armRow = (label: string, arm: typeof realizedPairShadow.p2Only) =>
                        `| ${label} | ${arm.droppedEntries} (${arm.droppedFilledEntries}/${arm.droppedUnfilledEntries}) | ${money(arm.avoidedLossGrossMicros)} | ${money(arm.foregoneGainGrossMicros)} | ${money(arm.counterfactualGrossRealizedMicros)} (${money(arm.counterfactualGrossDeltaMicros)}) | ${money(arm.counterfactualModeledSessionFeesMicros)} (${money(arm.modeledSessionFeesSavedMicros)}) | ${money(arm.counterfactualNetAfterModeledSessionFeesMicros)} | ${money(arm.counterfactualNetHoldingPostedFeesMicros)} | ${money(arm.counterfactualGrossExcludingDominantWinnerMicros)} |`
                      const diagParts = [
                        ...(realizedPairShadow.missingDecidedAtEntries > 0
                          ? [`missingDecidedAt=${realizedPairShadow.missingDecidedAtEntries}`]
                          : []),
                        ...(realizedPairShadow.unevaluatedP2Entries > 0
                          ? [`unevaluatedP2=${realizedPairShadow.unevaluatedP2Entries}`]
                          : []),
                        ...(realizedPairShadow.nonCausalDecisionEntries > 0
                          ? [`nonCausalDecision=${realizedPairShadow.nonCausalDecisionEntries}`]
                          : []),
                        ...(realizedPairShadow.priorSessionCarryPositions > 0
                          ? [`priorCarry=${realizedPairShadow.priorSessionCarryPositions}`]
                          : []),
                        ...(realizedPairShadow.residualOpenPositions > 0
                          ? [`residualOpen=${realizedPairShadow.residualOpenPositions}`]
                          : []),
                        ...(realizedPairShadow.unattributedFills > 0
                          ? [`unattributedFills=${realizedPairShadow.unattributedFills}`]
                          : []),
                        ...(realizedPairShadow.roundTripDerivationFailed ? ['roundTripDerivationFailed=true'] : []),
                        ...(realizedPairShadow.preventedReentryUnblockedEntries > 0
                          ? [`preventedReentryUnblocked=${realizedPairShadow.preventedReentryUnblockedEntries}`]
                          : []),
                        ...(realizedPairShadow.p2ReentryWindowInteractionEntries > 0
                          ? [`p2ReentryWindowInteraction=${realizedPairShadow.p2ReentryWindowInteractionEntries}`]
                          : []),
                      ]
                      const domWin =
                        realizedPairShadow.dominantWinner.entryId === null
                          ? 'none'
                          : `${realizedPairShadow.dominantWinner.symbol} $${money(realizedPairShadow.dominantWinner.grossRealizedMicros)}`
                      return [
                        '',
                        '| Arm | Dropped (filled/unfilled) | Avoided loss $ | Foregone gain $ | CF Gross $ (delta $) | CF Mod. Fee $ (saved $) | CF Net (Mod.) $ | CF Net (Hold Posted) $ | Ex-Dom-Winner Gross $ |',
                        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
                        armRow('P2 single-leg', realizedPairShadow.p2Only),
                        armRow('Reentry gate', realizedPairShadow.reentryOnly),
                        armRow('Joint', realizedPairShadow.joint),
                        '',
                        `- **Realized P2 + reentry pair shadow (${realizedPairShadow.basis}):** overlap ${realizedPairShadow.overlap.entries} entries (${realizedPairShadow.overlap.filledEntries} filled, gross $${money(realizedPairShadow.overlap.actualGrossRealizedMicros)}); incremental net delta (modeled session fees): joint−P2 $${money(realizedPairShadow.incrementalModeledSessionNetDeltaMicros.jointOverP2)}, joint−reentry $${money(realizedPairShadow.incrementalModeledSessionNetDeltaMicros.jointOverReentry)}; dominant winner: ${domWin}${diagParts.length === 0 ? '' : `; diagnostics: ${diagParts.join(', ')}`}.`,
                      ]
                    })()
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
                ...(p2SingleLegShadow === undefined
                  ? []
                  : [
                      `- **P2 single-leg shadow (${p2SingleLegShadow.basis}):** ${p2SingleLegShadow.retainedEntries} retained / ${p2SingleLegShadow.droppedEntries} dropped (${p2SingleLegShadow.revisitedFilledWindowDroppedEntries} revisiting filled window, ${p2SingleLegShadow.droppedFilledEntries} filled${p2SingleLegShadow.droppedSymbols.length === 0 ? '' : `: ${p2SingleLegShadow.droppedSymbols.join(', ')}`}); actual gross $${money(p2SingleLegShadow.actualGrossRealizedMicros)}, dropped fills gross $${money(p2SingleLegShadow.droppedActualGrossRealizedMicros)}, matched counterfactual gross $${money(p2SingleLegShadow.matchedCounterfactualGrossRealizedMicros)} (delta $${money(p2SingleLegShadow.matchedCounterfactualGrossDeltaMicros)}, direct fees saved $${money(p2SingleLegShadow.matchedCounterfactualDirectFeesSavedMicros)})${p2SingleLegShadow.unevaluatedV59Entries > 0 || p2SingleLegShadow.unattributedDroppedFilledEntries > 0 ? `; unevaluated v59 entries: ${p2SingleLegShadow.unevaluatedV59Entries}, unattributed dropped fills: ${p2SingleLegShadow.unattributedDroppedFilledEntries}` : ''}.`,
                    ]),
                ...pairLines,
                `- **Entry order cancellations:** ${cancelText}.`,
              ]
            })()
          : []),
        ...(session.evidenceDriftShadow !== undefined
          ? (() => {
              const drift = session.evidenceDriftShadow
              const kinds = Object.entries(drift.rejectedByKind)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')
              const warnings = [
                ...(drift.unevaluatedEligibleEntries > 0
                  ? [`unevaluated eligible: ${drift.unevaluatedEligibleEntries}`]
                  : []),
                ...(drift.unattributedRejectedFilledEntries > 0
                  ? [`unattributed rejected filled: ${drift.unattributedRejectedFilledEntries}`]
                  : []),
                ...(drift.missingAnchorEntries > 0 ? [`missing anchors: ${drift.missingAnchorEntries}`] : []),
              ]
              const rate = drift.matchRate === null ? '—' : pct(drift.matchRate)
              return [
                `- **Evidence drift shadow (${drift.basis}, ${drift.candidateId ?? 'MIXED'}):** match ${drift.evaluatedEntries}/${drift.eligibleEntries} (${rate}); ${drift.admittedEntries} admitted (${drift.admittedUnfilledEntries} unfilled) / ${drift.rejectedEntries} rejected (${drift.rejectedFilledEntries} filled, ${drift.rejectedUnfilledEntries} unfilled${kinds === '' ? '' : `; ${kinds}`}${drift.rejectedSymbols.length === 0 ? '' : `; symbols: ${drift.rejectedSymbols.join(', ')}`}); actual gross $${money(drift.actualGrossRealizedMicros)}, rejected fills gross $${money(drift.rejectedActualGrossRealizedMicros)}, matched counterfactual gross $${money(drift.matchedCounterfactualGrossRealizedMicros)} (delta $${money(drift.matchedCounterfactualGrossDeltaMicros)}, direct fees saved $${money(drift.matchedCounterfactualDirectFeesSavedMicros)}, unallocated posted fees $${money(drift.unallocatedSessionPostedFeesMicros)})${warnings.length === 0 ? '' : `; ${warnings.join(', ')}`}.`,
              ]
            })()
          : []),
      ]
    }),
    ...(sessions.length === 0 ? ['', 'No sessions in the selected evidence.'] : []),
  ].join('\n')
