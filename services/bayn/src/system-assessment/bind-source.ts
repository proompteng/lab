import { isChartEntryTarget } from '../strategy/runtime-decision'
import { projectSessionCash } from './cash-history'
import { accountMarkValue } from './valuation'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { verifyNonTradeActivityStatement } from '../broker/alpaca/model'
import { JevResearchPolicy } from '../jev/acceptance'
import { isSnapshotExecutionMarketDataBinding } from '../shadow-decision-contract'
import { SystemAssessmentInputSchema } from './assessment'
import { SystemAssessmentError, advanceQualificationEquity, netTradingPnl } from './economics'
import { registeredFinancialAccounts, retainedFinancialMarks } from './forward-evidence'
import { type SystemSourceCut } from './source-cut'
import { cashFlowsSupported, cashFlowTotals, cashFlowsMatchSession } from './cash-flows'
import { requiredInferenceInputs } from './decision-inputs'
import type { VerifiedEntryTiming } from './entry-timing'
import type { VerifiedLatencyStress } from './latency-report'
import { executionOrderPlans } from './execution-plans'
import { bindExecutionEvidence, readRetainedIncumbentExecution } from './execution-evidence'
import { controllerBuildMatchesRegistration } from './decision-work'
import { earliestDurableWitnesses } from './obligation-witnesses'
import { registeredAllocationMicros, isNativeSystemRegistration, type SystemRegistration } from './policy'
import { assessSession } from './session'
import { costAttributionRule } from './cost-attribution'
import { decisionAdmissionWitnesses, indexDecisionAdmissionMutations } from './decision-admissions'
import { bindOperationalObligations } from './operational-obligations'
import { confirmEquityFeeCash, projectFeeAdjustedCash, registeredNativeCashAccounts } from './equity-fee-cash'

const bindPolicyExecutionRealism = (
  realism: typeof SystemAssessmentInputSchema.Type.realism,
  cut: Parameters<typeof bindExecutionEvidence>[1],
  definition: SystemRegistration['policies'][number],
  earliestWitnesses: ReturnType<typeof earliestDurableWitnesses>,
  timings: readonly VerifiedEntryTiming[],
  sources: Set<string>,
  unsupportedAssumptions: string[],
) =>
  Result.gen(function* () {
    const definitionHash = yield* canonicalHashV1Result(definition)
    const orderPlans = yield* executionOrderPlans(cut.decisions, cut.protectionIntents)
    const protectionIds = new Set(cut.protectionIntents.map((row) => row.intentId))
    const decisions = realism.decisions.filter((row) => !protectionIds.has(row.decisionId))
    for (const { document } of cut.decisions) {
      const supplied = realism.decisions.find((d) => d.decisionId === document.contentHash)
      if (supplied === undefined) continue // The evaluator reports the missing required decision.
      if (
        supplied.authorityGenerationHash !== definition.authorityGenerationHash ||
        supplied.policyDefinitionHash !== definitionHash ||
        supplied.decisionAt !== document.createdAt ||
        supplied.snapshotHash !== document.bindings.snapshotContentHash
      )
        return yield* Result.fail(
          new SystemAssessmentError({
            message:
              definition.policy === JevResearchPolicy.Candidate
                ? 'Candidate decision identity or timing differs from its durable document'
                : 'Incumbent decision identity or timing differs from its durable document',
          }),
        )
      sources.add(document.bindings.snapshotContentHash)
      const required = [
        { contentHash: document.bindings.snapshotContentHash, availableAt: document.bindings.snapshotFinalizedAt },
        ...requiredInferenceInputs(document.strategyDecision),
      ]
      for (const binding of [document.bindings.decisionMarketData, document.bindings.executionMarketData]) {
        if (binding === undefined || !isSnapshotExecutionMarketDataBinding(binding)) continue
        for (const record of binding.streaming.records) {
          const availableAt = new Date(record.availableAtMs).toISOString()
          required.push({ contentHash: record.contentHash, availableAt })
        }
        for (const feature of [...binding.streaming.features, ...(binding.streaming.technical?.features ?? [])])
          required.push({
            contentHash: yield* canonicalHashV1Result(feature.value),
            availableAt: new Date(feature.availableAtMs).toISOString(),
          })
      }
      for (const input of required) sources.add(input.contentHash)
      const timing = timings.find((t) => t.timing.decisionHash === document.contentHash)
      if (timing !== undefined) {
        sources.add(timing.receipt.receiptHash)
        sources.add(yield* canonicalHashV1Result(timing.timing))
      } else if (isChartEntryTarget(document.strategyDecision))
        unsupportedAssumptions.push(`MISSING_NATIVE_ENTRY_TIMING:${document.contentHash}`)
      const visibility = earliestWitnesses.get(`DECISION:${document.contentHash}`)
      if (visibility === undefined && timing === undefined)
        unsupportedAssumptions.push(`MISSING_DURABLE_DECISION_VISIBILITY:${document.contentHash}`)
      const index = decisions.findIndex((d) => d.decisionId === document.contentHash)
      if (index >= 0)
        decisions[index] = {
          ...supplied,
          persistedAt: timing?.timing.decisionCommittedAt ?? visibility?.witnessedAt ?? supplied.persistedAt,
          inputs: [
            ...supplied.inputs.filter((i) => !required.some((r) => r.contentHash === i.contentHash)),
            ...required,
          ],
        }
    }
    const execution = yield* bindExecutionEvidence(realism.fills, cut, definition.authorityGenerationHash)
    for (const hash of execution.sources) sources.add(hash)
    unsupportedAssumptions.push(...execution.missing)
    for (const plan of orderPlans.values()) {
      const protection = plan.protectionIntent
      if (protection === null) continue
      if (plan.createdAt > cut.asOf || protection.plan.createdAt > cut.asOf)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Protection intent or risk approval is later than the source cut' }),
        )
      const witness = earliestWitnesses.get(`DECISION:${plan.decisionId}`)
      if (witness === undefined) unsupportedAssumptions.push(`MISSING_PROTECTION_INTENT_PERSISTENCE:${plan.intentId}`)
      sources.add(protection.sourceHash)
      sources.add(plan.document.contentHash)
      sources.add(protection.reconciliation.contentHash)
      decisions.push({
        decisionId: plan.decisionId,
        policyDefinitionHash: definitionHash,
        authorityGenerationHash: definition.authorityGenerationHash,
        snapshotHash: protection.sourceHash,
        decisionAt: plan.createdAt,
        persistedAt: witness?.witnessedAt ?? cut.asOf,
        inputs: [
          { contentHash: plan.document.contentHash, availableAt: plan.document.createdAt },
          { contentHash: protection.reconciliation.contentHash, availableAt: protection.reconciliation.reconciledAt },
          { contentHash: protection.sourceHash, availableAt: protection.riskDecision.decidedAt },
        ],
      })
    }
    return {
      ...realism,
      decisions,
      fills: execution.fills,
      unsupportedAssumptions,
      expectedDecisionIds: [
        ...new Set([
          ...realism.expectedDecisionIds,
          ...cut.decisions.map(({ document }) => document.contentHash),
          ...cut.protectionIntents.map((row) => row.intentId),
        ]),
      ],
      expectedFillIds: [...new Set([...realism.expectedFillIds, ...cut.fills.map((fill) => fill.fillId)])],
    }
  })

export const bindSystemSourceCut = (
  input: unknown,
  cut: SystemSourceCut,
  verifiedSources: ReadonlySet<string>,
  timings: readonly VerifiedEntryTiming[] = [],
  latencyStress: readonly VerifiedLatencyStress[] = [],
) =>
  Result.gen(function* () {
    const data = yield* Schema.decodeUnknownResult(SystemAssessmentInputSchema)(input)
    const fail = (message: string) => Result.fail(new SystemAssessmentError({ message }))
    const expectedCutVersion =
      data.registration.schemaVersion === 'bayn.system-registration.v7'
        ? 'bayn.system-source-cut.v6'
        : data.registration.schemaVersion === 'bayn.system-registration.v6'
          ? 'bayn.system-source-cut.v5'
          : 'bayn.system-source-cut.v4'
    if (cut.schemaVersion !== expectedCutVersion)
      return yield* fail('Source cut version differs from the registered native engine contract')
    const cutHash = yield* canonicalHashV1Result(cut)
    if (
      data.sourceCutHash !== cutHash ||
      data.asOf !== cut.asOf ||
      cut.runtimeConfigurationHash !== data.registration.obligations.runtimeConfigurationHash ||
      (yield* canonicalHashV1Result(data.registration)) !== cut.registrationHash
    )
      return yield* fail('Assessment must use its immutable registration and source cut exactly')
    const candidate = data.registration.policies.find((p) => p.policy === JevResearchPolicy.Candidate)
    if (candidate === undefined) return yield* fail('Registered candidate is missing')
    const nativeCalendar = isNativeSystemRegistration(data.registration)
      ? data.registration.calendar.marketCalendar
      : null
    if (nativeCalendar !== null && (yield* canonicalHashV1Result(cut.sourceMaterial)) !== cut.sourceMaterialHash)
      return yield* fail('Native cash witnesses differ from the retained source cut')
    const cashAccounts = nativeCalendar === null ? null : yield* registeredNativeCashAccounts(data.registration, cut)
    const paired = data.registration.schemaVersion === 'bayn.system-registration.v7'
    const candidateAsOf = cashAccounts?.get(JevResearchPolicy.Candidate)?.capturedAt
    const candidateCut = paired && candidateAsOf !== undefined ? { ...cut, asOf: candidateAsOf } : cut
    const admissions = yield* decisionAdmissionWitnesses(
      candidateCut,
      candidate.authorityGenerationHash,
      indexDecisionAdmissionMutations(cut.mutations),
    )
    const witnessedCut: SystemSourceCut =
      cut.schemaVersion === 'bayn.system-source-cut.v4'
        ? { ...cut, durableObservations: [...cut.durableObservations, ...admissions.witnesses] }
        : cut.schemaVersion === 'bayn.system-source-cut.v5'
          ? { ...cut, durableObservations: [...cut.durableObservations, ...admissions.witnesses] }
          : { ...cut, durableObservations: [...cut.durableObservations, ...admissions.witnesses] }
    const financialAccounts = yield* registeredFinancialAccounts(data.registration, cut.financial)
    const sources = new Set([
      ...verifiedSources,
      ...admissions.sources,
      yield* canonicalHashV1Result(costAttributionRule),
      cutHash,
      cut.registrationHash,
      cut.sourceMaterialHash,
      cut.inferenceLedgerEvidenceHash,
      ...cut.financial.flatMap((account) => [account.sourceHash, ...account.sessions.map((s) => s.evidenceHash)]),
    ])
    const policies = []
    for (const supplied of data.policies) {
      const stress = latencyStress.find((receipt) => receipt.policy === supplied.policy)
      if (stress !== undefined) {
        if (stress.registrationHash !== cut.registrationHash || stress.sourceCutHash !== cutHash)
          return yield* fail('Latency stress receipt differs from the registered source cut')
        sources.add(stress.sourceHash)
        if (stress.executionReceiptHash !== null) sources.add(stress.executionReceiptHash)
      }
      const policy = {
        ...supplied,
        sessions: supplied.sessions.map((session) => {
          const economics = stress?.economics?.sessions.find((s) => s.sessionDate === session.sessionDate)
          return {
            ...session,
            p95LatencyStress:
              stress !== undefined &&
              stress.image !== null &&
              stress.executionReceiptHash !== null &&
              economics?.complete === true &&
              economics.qualificationPnlMicros !== null
                ? {
                    protocolHash: stress.protocolHash,
                    sourceHash: stress.sourceHash,
                    qualificationPnlMicros: economics.qualificationPnlMicros,
                    image: stress.image,
                    executionReceiptHash: stress.executionReceiptHash,
                  }
                : null,
          }
        }),
      }
      const definition = data.registration.policies.find((registered) => registered.policy === policy.policy)
      if (definition === undefined) return yield* fail('Unregistered financial policy')
      const account = financialAccounts.get(policy.policy)
      const cashAccount = cashAccounts?.get(policy.policy)
      const statement =
        cashAccount?.brokerNonTradeActivity !== undefined
          ? yield* Result.mapError(
              verifyNonTradeActivityStatement(cashAccount.brokerNonTradeActivity, cashAccount.identity.accountId),
              (message) => new SystemAssessmentError({ message }),
            )
          : undefined
      const sessions = []
      let openingQualificationEquity: bigint | null = BigInt(registeredAllocationMicros(data.registration))
      let previousClosingEquityMicros: string | null = null
      for (const session of policy.sessions) {
        const inference = cut.inference.filter(
          (i) => i.accountBindingHash === definition.accountBindingHash && i.sessionDate === session.sessionDate,
        )
        if (inference.length > 1) return yield* fail('Source cut repeats a registered inference session')
        const inferenceEvidence = inference[0] ?? null
        if (inferenceEvidence !== null) sources.add(yield* canonicalHashV1Result(inferenceEvidence))
        const calendar = data.registration.calendar.sessions.find((s) => s.sessionDate === session.sessionDate)
        const observation = account?.sessions.find((s) => s.sessionDate === session.sessionDate)
        const providerSession = nativeCalendar?.providerSessions.find((entry) => entry.date === session.sessionDate)
        const facts = observation?.facts
        const proof =
          calendar !== undefined &&
          providerSession !== undefined &&
          statement !== undefined &&
          cashAccount?.settlementAnchors !== undefined &&
          facts?.openingPositionCount === 0 &&
          facts.closingPositionCount === 0 &&
          facts.unsettledFillCount === 0
            ? yield* confirmEquityFeeCash(
                { ...calendar, recoveryCloseAt: providerSession.sessionCloseAt },
                definition.accountBindingHash,
                data.registration.obligations.configuration.protocol.executionModel,
                cashAccount.forward,
                {
                  asOf: cashAccount.capturedAt ?? cut.asOf,
                  accountIdentityHash: cashAccount.identity.identityHash,
                  anchors: cashAccount.settlementAnchors,
                  statement,
                },
              )
            : null
        const nativeCash =
          proof !== null && (proof.points.at(-1)?.incurredFeesMicros ?? '0') === facts?.executionCostMicros
            ? proof
            : null
        const capturedMarks =
          calendar === undefined
            ? []
            : retainedFinancialMarks(cut.accountMarks, {
                accountBindingHash: definition.accountBindingHash,
                ...calendar,
                asOf: cashAccount?.capturedAt ?? cut.asOf,
              })
        const cashFlows =
          nativeCalendar !== null
            ? nativeCash === null
              ? null
              : {
                  schemaVersion: 'bayn.system-cash-flow-evidence.v1' as const,
                  accountBindingHash: definition.accountBindingHash,
                  sessionDate: session.sessionDate,
                  asOf: nativeCash.availableAt,
                  coverage: 'COMPLETE' as const,
                  movements: [],
                }
            : calendar !== undefined &&
                session.cashFlows !== null &&
                cashFlowsMatchSession(session.cashFlows, {
                  ...calendar,
                  accountBindingHash: definition.accountBindingHash,
                  asOf: cut.asOf,
                }) &&
                (yield* cashFlowsSupported(session.cashFlows, sources))
              ? session.cashFlows
              : null
        if (nativeCalendar !== null && cashFlows !== null) sources.add(yield* canonicalHashV1Result(cashFlows))
        const projectedMarks =
          nativeCalendar !== null
            ? nativeCash === null
              ? []
              : yield* projectFeeAdjustedCash(capturedMarks, nativeCash)
            : calendar === undefined
              ? capturedMarks
              : yield* projectSessionCash(capturedMarks, account?.cashHistory ?? null, cashFlows, calendar.closeAt)
        const valued = projectedMarks.map((mark) => ({ ...mark, value: accountMarkValue(mark) }))
        // Preserve endpoint economics independently of unresolved intraday risk evidence.
        const opening = valued.find((mark) => mark.at === calendar?.openAt)
        const closing = valued.findLast((mark) => mark.at === calendar?.closeAt)
        const accountMarks = valued.some((mark) => mark.value === null) ? [] : valued
        const flow = cashFlows === null || closing === undefined ? null : cashFlowTotals(cashFlows, closing.at)
        const financial =
          observation?.facts !== undefined &&
          observation.facts !== null &&
          opening !== undefined &&
          opening.value !== null &&
          closing !== undefined &&
          closing.value !== null &&
          flow !== null &&
          opening.value.positionCount === observation.facts.openingPositionCount &&
          closing.value.positionCount === observation.facts.closingPositionCount
            ? {
                ...observation.facts,
                openingUnrealizedPnlMicros: opening.value.unrealizedPnlMicros,
                closingUnrealizedPnlMicros: closing.value.unrealizedPnlMicros,
                sourceHash: yield* canonicalHashV1Result({
                  financialSourceHash: observation.evidenceHash,
                  opening,
                  closing,
                  cashFlowSourceHash: yield* canonicalHashV1Result(cashFlows),
                }),
                cashInventory: {
                  openingEquityMicros: opening.value.equityMicros,
                  closingEquityMicros: closing.value.equityMicros,
                  netExternalFlowsMicros: flow.external.toString(),
                  passiveCashYieldMicros: flow.yieldAmount.toString(),
                  operatingCostsPaidFromAccountMicros: flow.paidOperating.toString(),
                },
              }
            : null
        const marks = []
        if (
          opening !== undefined &&
          opening.value !== null &&
          openingQualificationEquity !== null &&
          cashFlows !== null
        ) {
          for (const actual of accountMarks) {
            if (actual.value === null) continue
            const flow = cashFlowTotals(cashFlows, actual.at)
            const equity =
              openingQualificationEquity +
              BigInt(actual.value.equityMicros) -
              BigInt(opening.value.equityMicros) -
              flow.external -
              flow.yieldAmount +
              flow.paidOperating
            marks.push({
              at: actual.at,
              sourceHash: actual.sourceHash,
              cashFlowAdjustedTradingEquityMicros: equity.toString(),
            })
          }
        }
        for (const mark of marks) sources.add(mark.sourceHash)
        if (financial !== null) sources.add(financial.sourceHash)
        const boundSession = {
          ...session,
          financial,
          marks,
          inferenceEvidence,
          operatingCosts: {
            ...session.operatingCosts,
            trading:
              financial === null
                ? null
                : {
                    sourceHash: financial.sourceHash,
                    netPnlAfterExecutionFeesMicros: netTradingPnl(financial).toString(),
                  },
          },
        }
        const economics = yield* assessSession(
          boundSession,
          data.registration,
          definition,
          cut.asOf,
          sources,
          undefined,
          previousClosingEquityMicros,
        )
        previousClosingEquityMicros = financial?.cashInventory.closingEquityMicros ?? null
        openingQualificationEquity = advanceQualificationEquity(
          openingQualificationEquity,
          economics.economicEvidenceComplete && economics.qualificationPnlMicros !== null
            ? BigInt(economics.qualificationPnlMicros)
            : null,
        )
        sessions.push(boundSession)
      }
      policies.push({ ...policy, sessions })
    }
    const unsupportedAssumptions = [...data.realism.unsupportedAssumptions]
    if (paired && candidateAsOf === undefined) unsupportedAssumptions.push('MISSING_NATIVE_CANDIDATE_SNAPSHOT_CUTOFF')
    for (const pass of cut.controllerPasses)
      if (!controllerBuildMatchesRegistration(pass, data.registration))
        unsupportedAssumptions.push(`UNBOUND_CONTROLLER_BUILD:${pass.receiptHash}`)
    for (const stress of latencyStress.filter((receipt) => receipt.executionReceiptHash === null))
      unsupportedAssumptions.push(
        `${stress.image === null ? 'MISSING_REPLAY_IMAGE_MEMBERSHIP' : 'UNAUTHENTICATED_REPLAY_RUNNER'}:${stress.reportHash}`,
      )
    let realism = yield* bindPolicyExecutionRealism(
      data.realism,
      candidateCut,
      candidate,
      earliestDurableWitnesses({ ...witnessedCut, asOf: candidateCut.asOf }),
      timings,
      sources,
      unsupportedAssumptions,
    )
    let incumbentExecutionSourceHash: string | undefined
    if (paired) {
      const incumbent = data.registration.policies.find((policy) => policy.policy === JevResearchPolicy.Incumbent)
      if (incumbent === undefined) return yield* fail('Registered incumbent is missing')
      const peer = yield* readRetainedIncumbentExecution(cut.sourceMaterial)
      if (peer === null) {
        unsupportedAssumptions.push('MISSING_NATIVE_INCUMBENT_EXECUTION')
      } else {
        if (peer.asOf > cut.asOf)
          return yield* fail('Incumbent execution capture occurs after its immutable source cut')
        incumbentExecutionSourceHash = yield* canonicalHashV1Result(peer)
        sources.add(incumbentExecutionSourceHash)
        const peerDecisions = new Set([
          ...peer.decisions.map(({ document }) => document.contentHash),
          ...peer.protectionIntents.map((row) => row.intentId),
        ])
        const peerFills = new Set(peer.fills.map((fill) => fill.fillId))
        if (
          realism.decisions.some(
            (decision) =>
              decision.authorityGenerationHash === incumbent.authorityGenerationHash &&
              !peerDecisions.has(decision.decisionId),
          ) ||
          realism.fills.some(
            (fill) =>
              fill.positionOwnerGenerationHash === incumbent.authorityGenerationHash && !peerFills.has(fill.fillId),
          )
        )
          return yield* fail('Incumbent realism differs from the independently captured decisions or fills')
        const peerAdmissions = yield* decisionAdmissionWitnesses(
          peer,
          incumbent.authorityGenerationHash,
          indexDecisionAdmissionMutations(peer.mutations),
        )
        for (const source of peerAdmissions.sources) sources.add(source)
        const peerWitnesses = [...peerAdmissions.witnesses]
        if (peer.decisionVisibilityObserved === true) {
          for (const { document } of peer.decisions) {
            if ((document.dispatchable && document.orderedIntentIds.length > 0) || document.createdAt > peer.asOf)
              continue
            peerWitnesses.push({
              kind: 'DECISION',
              sourceHash: document.contentHash,
              sourceAt: document.createdAt,
              witnessedAt: peer.asOf,
              correct: true,
            })
          }
        }
        realism = yield* bindPolicyExecutionRealism(
          realism,
          peer,
          incumbent,
          earliestDurableWitnesses({ asOf: peer.asOf, durableObservations: peerWitnesses }),
          timings,
          sources,
          unsupportedAssumptions,
        )
      }
    }
    const operational = yield* bindOperationalObligations(witnessedCut, data.registration, cutHash)
    for (const source of operational.sourceHashes) sources.add(source)
    const { incumbentExecutionSourceHash: _suppliedHash, ...inputWithoutIncumbentHash } = data
    return {
      input: {
        ...inputWithoutIncumbentHash,
        ...(incumbentExecutionSourceHash === undefined ? {} : { incumbentExecutionSourceHash }),
        policies,
        realism,
        obligationCoverageHash: operational.obligationCoverageHash,
        reliability: operational.reliability,
      },
      verifiedSources: sources,
    }
  })
