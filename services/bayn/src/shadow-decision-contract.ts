import { isDeepStrictEqual, types } from 'node:util'
import { Data, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from './broker/alpaca-price'
import { makeExecutionCalendarObservation } from './cycle/construction'
import {
  OrderSide,
  OrderType,
  RiskOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  type Order,
} from './execution/contracts'
import { deriveExecutionIntentPricing } from './execution/intent-pricing'
import { executionIntentIdForDecodedPlan, makeExecutionIntentFromDecodedPlan } from './execution/intents/domain'
import { legacyExecutionAuthorityToken } from './execution/legacy-wire'
import { entryBracketProtection } from './execution/position-protection'
import {
  attachVerifiedFrozenCanonicalBytes,
  canonicalHashV1Result,
  canonicalJsonEqualV1,
  canonicalUtf8BytesV1Result,
  sha256,
} from './hash'
import { freezeEvidence, isFrozenEvidence } from './immutable-evidence'
import { createInternalSlot, hasOnlyInternalNonEnumerableDataSymbols } from './internal-brand'
import {
  verifiedJevEntryTargetHash,
  withVerifiedJevTargetCapture,
  type VerifiedJevDecisionEvidence,
} from './jev/decision'
import { makeEntryAblationPolicy } from './jev/entry-ablation-policy'
import {
  JevExitEvidenceSchema,
  JevExitTargetSchema,
  deriveJevExitTargetMaterial,
  jevProfitTargetLimitCeilings,
  jevProfitTargetLimitFloors,
  type JevExitEvidence,
  type JevExitTarget,
} from './jev/exit'
import { JevPurpose, isOwnedJevPortfolio } from './jev/portfolio'
import { incumbentXenonServingPolicy } from './jev/setups/incumbent'
import type { AnySetupDefinition, CompiledServingPolicy } from './jev/setups/types'
import {
  decodeChartJevProtocol,
  retainedJevProtocolV38Document,
  retainedJevProtocolV39Document,
  type JevProtocol,
} from './jev/protocol'
import { RetainedJevAblationTargetSchema, RetainedJevMomentumTargetSchema } from './jev/retained-jev-control-targets'
import { RetainedJevEntryTargetSchema, RetainedJevExitTargetSchema } from './jev/retained-jev-targets'
import { IntradaySnapshotPurpose, sameIntradaySource } from './market-data/intraday/model'
import { MarketSourcesSchema } from './market-data/streaming/raw-events'
import {
  exchangeSessions,
  executionCloseRecoveryExpiry,
  isContinuousMarket,
  regularEquitySessionCloseAt,
  sameMarketHours,
} from './market-hours'
import { Reason, evaluate, isAuthorityNotGrantedReason } from './risk'
import { Sha256Schema, strictParseOptions } from './schemas'
import {
  decodeAndInternFrozenOrders,
  internVerifiedFrozenOrders,
  isVerifiedFrozenOrderArray,
  reconciledStateHash,
  verifyOrdersBookCoherent,
} from './reconciliation/broker-model'
import { ceilDiv } from './strategy/execution-model/fixed-point'
import {
  defaultIntradayMomentumProtocolDocument,
  intradayMomentumSnapshotSymbols,
} from './strategy/intraday-momentum/protocol'
import { makeRepeatedMomentumPolicy } from './strategy/repeated-momentum/policy'
import {
  FlatExecutionTargetSchema,
  isFlatExecutionTarget,
  isProtectedEntryTarget,
  makeRuntimeStrategyDecisionSchema,
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
} from './strategy/runtime-decision'
import { TargetPlanStatus, extractJevEntryDefiningBar } from './target-planner/index'
import { utcInstantFromEpochMillis } from './time'
import {
  executionBindingMatchesIntradayMomentumProtocol,
  intradayMomentumAllocationIssues,
  intradayMomentumSnapshotEvidenceIssues,
} from './shadow-decision-contract/intraday-momentum-verification'
import {
  ablationProtocolIdentityMatches,
  jevEntryEvidenceIssues,
  jevExitEvidenceIssues,
  momentumProtocolIdentityMatches,
  recordedJevProtocolIdentityMatches,
} from './shadow-decision-contract/jev-verification'
import {
  isOwnedExecutionMarketDataBinding,
  isSnapshotExecutionMarketDataBinding,
  reconciledPositionLiquidationBindingSchemaVersion,
  sameStrings,
  verifiedExecutionMarketDataRowsSnapshot,
} from './shadow-decision-contract/market-data-binding'
import {
  ObserveShadowDecisionDocumentSchema,
  executionRiskState,
  type ObserveShadowDecisionDocument,
} from './shadow-decision-contract/observe-shadow'
import { quantityScale, reconstructProposedPositionSequence } from './shadow-decision-contract/position-projection'
import {
  entryQuoteAgeLimit,
  quoteBoundLiquidationSnapshotIssues,
  streamingPricingEvidenceIssues,
  targetPlannerEvidenceIssues,
} from './shadow-decision-contract/streaming-pricing-verification'
import {
  ExecutionDecisionMaterialSchema,
  executionDecisionLimitSlippageBpsForSymbol,
  executionDecisionPlannerInput,
  type ExecutionDecisionValidationMaterial,
} from './shadow-decision-contract/types'

export { jevProtocolIdentityMatches } from './shadow-decision-contract/jev-verification'
export {
  ExecutionMarketDataBindingSchema,
  isSnapshotExecutionMarketDataBinding,
  reconciledPositionLiquidationBindingSchemaVersion,
  reconstructBoundIntradaySnapshot,
  type ExecutionMarketDataBinding,
} from './shadow-decision-contract/market-data-binding'
export {
  ObserveShadowDecisionDocumentSchema,
  executionRiskState,
  observeShadowDecisionSchemaVersion,
  type DeltaRiskEvaluation,
  type ObserveShadowDecisionDocument,
  type ObserveShadowDecisionMaterial,
} from './shadow-decision-contract/observe-shadow'
export {
  executionCycleDecisionSchemaVersion,
  executionDecisionLimitSlippageBpsForSymbol,
  executionDecisionPlannerInput,
} from './shadow-decision-contract/types'

const executionMaterialIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
  capturedStrategyDecision?: { readonly target: object | undefined; readonly targetHash: string | undefined },
  options?: DecisionValidationPolicyOptions,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const planned = document.targetPlan.status === TargetPlanStatus.Planned
  const intradayStrategy = ['intraday-momentum', 'jev'].includes(document.bindings.strategyName)
  const requiresDurableRiskFacts = intradayStrategy && planned
  const riskContext = document.bindings.riskContext
  if (requiresDurableRiskFacts && riskContext === undefined) {
    issues.push({
      path: ['bindings', 'riskContext'],
      issue: 'intraday execution requires externally verifiable authority and risk-context bindings',
    })
  } else if (
    riskContext !== undefined &&
    riskContext.authority.generationHash !== document.bindings.authorityGenerationHash
  ) {
    issues.push({
      path: ['bindings', 'riskContext', 'authority', 'generationHash'],
      issue: 'must match the execution authority generation',
    })
  }
  if (document.expiresAt !== document.submissionCutoffAt) {
    issues.push({ path: ['expiresAt'], issue: 'must equal the immutable cycle submission cutoff' })
  }
  if (document.riskPolicy !== undefined) {
    const riskPolicyHash = canonicalHashV1Result(document.riskPolicy)
    if (Result.isFailure(riskPolicyHash) || riskPolicyHash.success !== document.bindings.policyHash) {
      issues.push({ path: ['riskPolicy'], issue: 'must match the exact policy hash in the execution bindings' })
    }
  } else if (requiresDurableRiskFacts) {
    issues.push({ path: ['riskPolicy'], issue: 'intraday execution requires its complete durable risk policy' })
  }
  if (document.createdAt >= document.expiresAt) {
    issues.push({ path: ['createdAt'], issue: 'must precede execution authority expiry' })
  }
  const strategyDecision = document.strategyDecision
  if (strategyDecision !== undefined) {
    const knownStrategyHash =
      verifiedJevEntryTargetHash(strategyDecision, options) ??
      verifiedJevExitTargetHash(strategyDecision, options) ??
      (capturedStrategyDecision?.target === strategyDecision ? capturedStrategyDecision.targetHash : undefined)
    const strategyDecisionHash =
      knownStrategyHash !== undefined ? Result.succeed(knownStrategyHash) : canonicalHashV1Result(strategyDecision)
    if (
      Result.isFailure(strategyDecisionHash) ||
      strategyDecisionHash.success !== document.bindings.strategyDecisionHash
    ) {
      issues.push({
        path: ['strategyDecision'],
        issue: 'must match the exact strategy decision hash in the execution bindings',
      })
    }
  }
  const usesReconciledPositionMark =
    document.targetPlan.executionTerms?.priceReference === 'reconciled-broker-position-mark'
  const executionMarketData = document.bindings.executionMarketData
  const decisionMarketData = document.bindings.decisionMarketData ?? executionMarketData
  const reconciledPositionBinding =
    executionMarketData?.schemaVersion === reconciledPositionLiquidationBindingSchemaVersion
      ? executionMarketData
      : undefined
  const usesLiquidationMarketData = executionMarketData?.purpose === IntradaySnapshotPurpose.Liquidation
  const usesEntryPricingMarketData = executionMarketData?.purpose === IntradaySnapshotPurpose.EntryPricing
  const targetExecutionTerms = document.targetPlan.executionTerms
  const usesExtendedCloseLease =
    document.executionSession !== undefined &&
    document.submissionCutoffAt > document.executionSession.submissionCutoffAt
  if (
    document.executionSession !== undefined &&
    document.createdAt >= document.executionSession.executionSession.closeAt
  ) {
    const deadline = executionCloseRecoveryExpiry(document.executionSession.calendar, document.createdAt)
    if (deadline === null || document.expiresAt > deadline || !usesReconciledPositionMark)
      issues.push({
        path: ['expiresAt'],
        issue:
          'post-session recovery requires a bounded close lease within verified broker hours and fresh reconciled positions',
      })
  }
  const isClosePlan = isFlatExecutionTarget(strategyDecision) || usesExtendedCloseLease
  if (
    document.executionMarketDataRows?.trailing5sTradeBuckets !== undefined &&
    (!usesEntryPricingMarketData ||
      isClosePlan ||
      document.bindings.strategyName !== 'jev' ||
      !isProtectedEntryTarget(strategyDecision))
  ) {
    issues.push({
      path: ['executionMarketDataRows'],
      issue: 'execution trade ranges require a dedicated Jev entry price cut',
    })
  }
  if (
    document.entryLimitSlippageBps !== undefined &&
    (isClosePlan ||
      !intradayStrategy ||
      document.riskPolicy === undefined ||
      document.entryLimitSlippageBps > document.riskPolicy.maxAdverseSlippageBps)
  ) {
    issues.push({
      path: ['entryLimitSlippageBps'],
      issue: 'entry limit allowance must stay within the bound intraday risk policy',
    })
  }
  if (
    document.closeLimitSlippageBps !== undefined &&
    (!isClosePlan ||
      !intradayStrategy ||
      targetExecutionTerms?.orderType !== OrderType.Limit ||
      !([TimeInForce.Day, TimeInForce.ImmediateOrCancel] as const).some(
        (duration) => duration === targetExecutionTerms.timeInForce,
      ) ||
      document.riskPolicy === undefined ||
      document.closeLimitSlippageBps > document.riskPolicy.maxAdverseSlippageBps)
  ) {
    issues.push({
      path: ['closeLimitSlippageBps'],
      issue: 'close limit allowance must bind a close-only limit plan within the intraday risk policy',
    })
  }
  const requiresLiquidationMarketData = targetExecutionTerms?.executionPurpose === 'forced-close'
  const intentTargetSymbols = document.targetPlan.intentTargets.map(({ symbol }) => symbol).toSorted()
  const plannedTargetSymbols = document.targetPlan.targets.map(({ symbol }) => symbol).toSorted()
  if (document.entryLimitSlippageBpsBySymbol !== undefined) {
    const bySymbol = document.entryLimitSlippageBpsBySymbol
    const collarEntries = Object.entries(bySymbol)
    if (
      isClosePlan ||
      !intradayStrategy ||
      document.riskPolicy === undefined ||
      collarEntries.length === 0 ||
      intentTargetSymbols.length === 0 ||
      !sameStrings(Object.keys(bySymbol).toSorted(), intentTargetSymbols) ||
      collarEntries.some(([, bps]) => bps > document.riskPolicy!.maxAdverseSlippageBps) ||
      document.entryLimitSlippageBps === undefined ||
      document.entryLimitSlippageBps !== Math.max(...collarEntries.map(([, bps]) => bps))
    ) {
      issues.push({
        path: ['entryLimitSlippageBpsBySymbol'],
        issue:
          'per-symbol entry limit allowances must bind every planned intraday entry leg within policy and scalar bounds',
      })
    }
  }
  if (usesLiquidationMarketData !== requiresLiquidationMarketData) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'purpose'],
      issue: 'liquidation market data must bind a close-only target plan and must not bind an entry plan',
    })
  }
  if (usesEntryPricingMarketData && (isClosePlan || !intradayStrategy)) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'purpose'],
      issue: 'entry-pricing market data may bind only an intraday-momentum entry plan',
    })
  }
  if (usesReconciledPositionMark !== (reconciledPositionBinding !== undefined)) {
    issues.push({
      path: ['bindings', 'executionMarketData'],
      issue: 'reconciled broker-position execution terms require their exact liquidation binding and vice versa',
    })
  }
  if (
    executionMarketData !== undefined &&
    targetExecutionTerms !== undefined &&
    (executionMarketData.snapshotId !== targetExecutionTerms.snapshotId ||
      executionMarketData.contentHash !== targetExecutionTerms.snapshotContentHash)
  ) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'snapshotId'],
      issue: 'must match the exact market-data snapshot persisted by the target plan',
    })
  }
  const simulatedBindings = [decisionMarketData, executionMarketData].filter(
    (binding) => binding?.schemaVersion === 'bayn.execution-market-data-binding.v4',
  )
  for (const binding of simulatedBindings) {
    if (
      document.bindings.accountId !== `replay-${binding.streaming.runId}` ||
      [decisionMarketData, executionMarketData].some(
        (other) =>
          other !== undefined &&
          (other.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
            other.streaming.runId !== binding.streaming.runId ||
            other.streaming.sourceManifestHash !== binding.streaming.sourceManifestHash ||
            other.streaming.regeneratedFeaturesRecordedAtMs !== binding.streaming.regeneratedFeaturesRecordedAtMs ||
            other.streaming.regeneratedTechnicalFeaturesRecordedAtMs !==
              binding.streaming.regeneratedTechnicalFeaturesRecordedAtMs ||
            !Schema.toEquivalence(MarketSourcesSchema)(
              other.streaming.marketSources,
              binding.streaming.marketSources,
            ) ||
            other.streaming.deliveryModel.description !== binding.streaming.deliveryModel.description),
      )
    )
      issues.push({
        path: ['bindings'],
        issue: 'simulated input cuts require one source manifest, replay run, and its synthetic account',
      })
  }
  if (
    document.plannerInput?.entrySizingControl !== undefined &&
    (isClosePlan ||
      document.bindings.strategyName !== 'jev' ||
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
      decisionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      executionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      document.bindings.accountId !== `replay-${executionMarketData.streaming.runId}`)
  ) {
    issues.push({
      path: ['plannerInput', 'entrySizingControl'],
      issue: 'replay entry sizing control may bind only simulated replay Jev entry decisions',
    })
  }
  if (
    document.plannerInput?.freshAnchorControl !== undefined ||
    document.plannerInput?.freshAnchorEvaluation !== undefined
  ) {
    if (
      document.plannerInput.freshAnchorControl === undefined ||
      document.plannerInput.entrySizingControl !== undefined ||
      isClosePlan ||
      document.bindings.strategyName !== 'jev' ||
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
      decisionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      executionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      document.bindings.accountId !== `replay-${executionMarketData.streaming.runId}`
    ) {
      issues.push({
        path: ['plannerInput', 'freshAnchorControl'],
        issue:
          'replay fresh-anchor control may bind only simulated replay Jev entry decisions without entrySizingControl',
      })
    } else if (strategyDecision.selectedSymbols.length === 0) {
      if (document.plannerInput.freshAnchorEvaluation !== undefined) {
        issues.push({
          path: ['plannerInput', 'freshAnchorEvaluation'],
          issue: 'fresh-anchor evaluation must be absent when no symbol is selected',
        })
      }
    } else {
      const evaluation = document.plannerInput.freshAnchorEvaluation
      const definingBar = extractJevEntryDefiningBar(strategyDecision)
      if (
        evaluation === undefined ||
        Result.isFailure(definingBar) ||
        evaluation.selectionAt !== strategyDecision.decidedAt ||
        !canonicalJsonEqualV1(definingBar.success, evaluation.definingBar) ||
        (evaluation.stopWitness !== null && evaluation.stopWitness.accountId !== document.bindings.accountId)
      ) {
        issues.push({
          path: ['plannerInput', 'freshAnchorEvaluation'],
          issue:
            'fresh-anchor evaluation must bind the exact Jev entry selection time, defining invalidation bar and account',
        })
      }
    }
  }
  if (document.bindings.strategyName === 'jev' && !isClosePlan)
    issues.push(...jevEntryEvidenceIssues(document, expectedJevProtocol, options?.servingPolicy))
  issues.push(...jevExitEvidenceIssues(document, expectedJevProtocol))
  if (document.bindings.strategyName === 'intraday-momentum' && !isClosePlan) {
    if (document.plannerInput === undefined) {
      issues.push({
        path: ['plannerInput'],
        issue: 'intraday-momentum entry requires persisted target-planner evidence',
      })
    }
    if (strategyDecision?.schemaVersion !== 'bayn.intraday-momentum.target.v3') {
      issues.push({
        path: ['strategyDecision'],
        issue: 'intraday-momentum entry requires its complete persisted selected-signal evidence',
      })
    } else {
      issues.push(...intradayMomentumAllocationIssues(document.targetPlan, strategyDecision))
    }
    if (
      !isSnapshotExecutionMarketDataBinding(executionMarketData) ||
      !isSnapshotExecutionMarketDataBinding(decisionMarketData)
    ) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'schemaVersion'],
        issue: 'intraday-momentum entry requires verified decision and execution snapshot bindings',
      })
    } else {
      issues.push(...intradayMomentumSnapshotEvidenceIssues(document, decisionMarketData))
      issues.push(...streamingPricingEvidenceIssues(document))
      if (
        !executionBindingMatchesIntradayMomentumProtocol(decisionMarketData) ||
        !executionBindingMatchesIntradayMomentumProtocol(executionMarketData)
      ) {
        issues.push({
          path: ['bindings', 'executionMarketData'],
          issue: 'intraday-momentum entry must bind the source-controlled market-data protocol',
        })
      }
      const executionSession = document.executionSession
      if (
        executionSession === undefined ||
        decisionMarketData.sessionDate !== executionSession.executionSession.date ||
        !sameMarketHours(decisionMarketData.calendar, executionSession.calendar) ||
        executionMarketData.sessionDate !== executionSession.executionSession.date ||
        !sameMarketHours(executionMarketData.calendar, executionSession.calendar)
      ) {
        issues.push({
          path: ['bindings', 'executionMarketData', 'calendar'],
          issue: 'intraday-momentum decision and execution market-data calendars must match the execution session',
        })
      }
      const selectedCalendarSession = isContinuousMarket(decisionMarketData.calendar)
        ? undefined
        : exchangeSessions(decisionMarketData.calendar).find(({ date }) => date === decisionMarketData.sessionDate)
      const executionCalendar =
        selectedCalendarSession === undefined
          ? undefined
          : makeExecutionCalendarObservation({
              schemaVersion: decisionMarketData.calendar.schemaVersion,
              source: decisionMarketData.calendar.source,
              ...selectedCalendarSession,
            })
      if (
        strategyDecision?.schemaVersion === 'bayn.intraday-momentum.target.v3' &&
        (strategyDecision.snapshotId !== decisionMarketData.snapshotId ||
          strategyDecision.sessionDate !== decisionMarketData.sessionDate ||
          strategyDecision.observedAt !== decisionMarketData.observedAt ||
          executionCalendar === undefined ||
          Result.isFailure(executionCalendar) ||
          strategyDecision.calendarHash !== executionCalendar.success.executionCalendarHash)
      ) {
        issues.push({
          path: ['strategyDecision'],
          issue: 'intraday-momentum strategy decision must match its exact market-data snapshot and session',
        })
      }
      const decisionAt = Date.parse(document.createdAt)
      const minuteMs = 60_000
      const expectedRangeEndAt = utcInstantFromEpochMillis(
        Math.floor((decisionAt - defaultIntradayMomentumProtocolDocument.decisionDelaySeconds * 1_000) / minuteMs) *
          minuteMs,
      )
      const expectedRangeStartAt = utcInstantFromEpochMillis(
        Date.parse(expectedRangeEndAt) - defaultIntradayMomentumProtocolDocument.lookbackMinutes * minuteMs,
      )
      if (decisionMarketData.observedAt !== document.createdAt) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'observedAt'],
          issue: 'intraday-momentum entry observation must equal the decision instant',
        })
      }
      if (
        decisionMarketData.rangeStartAt !== expectedRangeStartAt ||
        decisionMarketData.rangeEndAt !== expectedRangeEndAt
      ) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'rangeEndAt'],
          issue: 'intraday-momentum entry must bind the exact rolling window at the decision instant',
        })
      }
      if (decisionMarketData.purpose !== undefined) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'purpose'],
          issue: 'intraday-momentum entry decision evidence must include bars and trades',
        })
      }
      if (
        decisionMarketData.snapshotId !== document.bindings.snapshotId ||
        decisionMarketData.contentHash !== document.bindings.snapshotContentHash
      ) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'snapshotId'],
          issue: 'intraday-momentum decision evidence must match the outer decision snapshot identity and content hash',
        })
      }
      if (document.bindings.decisionMarketData === undefined) {
        const expectedDecisionSymbols = intradayMomentumSnapshotSymbols(defaultIntradayMomentumProtocolDocument)
        if (intentTargetSymbols.length > 0 || !sameStrings(executionMarketData.symbols, expectedDecisionSymbols)) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'symbols'],
            issue: 'a sole intraday entry binding must cover the exact decision symbols and have no execution targets',
          })
        }
      } else {
        if (executionMarketData.purpose !== IntradaySnapshotPurpose.EntryPricing) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'purpose'],
            issue: 'dedicated intraday execution pricing must be explicitly quote-only',
          })
        }
        if (!sameIntradaySource(decisionMarketData, executionMarketData)) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'universe'],
            issue: 'intraday decision and execution pricing evidence must share one immutable source universe',
          })
        }
        const reusesDecisionSymbols = sameStrings(executionMarketData.symbols, decisionMarketData.symbols)
        const bindsPlannedSymbols = sameStrings(executionMarketData.symbols, plannedTargetSymbols)
        if (intentTargetSymbols.length > 0 && !reusesDecisionSymbols && !bindsPlannedSymbols) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'symbols'],
            issue: 'intraday execution pricing must bind either the decision universe or every persisted target symbol',
          })
        }
      }
    }
  }
  if (
    isSnapshotExecutionMarketDataBinding(executionMarketData) &&
    executionMarketData.purpose === 'LIQUIDATION' &&
    targetExecutionTerms?.priceReference === 'verified-adverse-quote-boundary'
  ) {
    issues.push(...quoteBoundLiquidationSnapshotIssues(document, executionMarketData))
  } else if (document.closeCorroborationSnapshot !== undefined) {
    issues.push({
      path: ['closeCorroborationSnapshot'],
      issue: 'close corroboration snapshot is only valid for a quote-bound liquidation close',
    })
  }
  issues.push(...targetPlannerEvidenceIssues(document))
  if (usesLiquidationMarketData && executionMarketData !== undefined) {
    const bindsTargetSymbols =
      executionMarketData.symbols.length === intentTargetSymbols.length &&
      executionMarketData.symbols.every((symbol, index) => symbol === intentTargetSymbols[index])
    if (!bindsTargetSymbols) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'symbols'],
        issue: 'liquidation market-data symbols must exactly match the ordered close targets',
      })
    }
  }
  if (reconciledPositionBinding !== undefined) {
    if (
      reconciledPositionBinding.reconciliationId !== document.bindings.reconciliationId ||
      reconciledPositionBinding.reconciliationHash !== document.bindings.reconciliationHash
    ) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'reconciliationId'],
        issue: 'must match the outer decision reconciliation identity and content hash',
      })
    }
    const targets = document.targetPlan.targets
    const bindsTargetPositions =
      reconciledPositionBinding.positions.length === targets.length &&
      reconciledPositionBinding.positions.every((position, index) => {
        const target = targets[index]
        const normalizedMarketPrice = quantizeInstrumentPriceMicros(
          position.symbol,
          BigInt(position.marketPriceMicros),
          BigInt(position.quantityAtoms) < 0n ? 'UP' : 'DOWN',
        ).toString()
        return (
          target !== undefined &&
          position.symbol === target.symbol &&
          position.quantityAtoms === target.currentQuantityAtoms &&
          normalizedMarketPrice === target.referencePriceMicros
        )
      })
    if (!bindsTargetPositions) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'positions'],
        issue: 'must match the exact ordered symbols, quantities, and reference marks in the target plan',
      })
    }
  }
  const targets = document.targetPlan.intentTargets
  const riskBlocked = document.riskBlock !== undefined
  const riskCount = document.deltaRisk.length
  const plannerInput = executionDecisionPlannerInput(document)
  const proposedPositionSequence =
    plannerInput === undefined ? undefined : reconstructProposedPositionSequence(plannerInput, document.targetPlan)
  if (requiresDurableRiskFacts && proposedPositionSequence === undefined) {
    issues.push({
      path: ['deltaRisk', 'facts', 'proposedPositions'],
      issue: 'must be reconstructable from the exact target-planning broker state and ordered target deltas',
    })
  }
  if (
    document.orderedIntentIds.length !== riskCount ||
    (planned && !riskBlocked && riskCount !== targets.length) ||
    (planned && riskBlocked && (riskCount < 1 || riskCount > targets.length)) ||
    (!planned && riskCount !== 0)
  ) {
    issues.push({
      path: ['orderedIntentIds'],
      issue: 'must align with the exact executable plan or cumulative risk-block prefix',
    })
  }
  if (
    (planned && riskBlocked && document.dispatchable) ||
    (planned && !riskBlocked && !document.dispatchable) ||
    (!planned && (!document.dispatchable || riskBlocked))
  ) {
    issues.push({
      path: ['dispatchable'],
      issue: 'must be false only for a planned execution decision with exact blocked risk evidence',
    })
  }
  if (new Set(document.orderedIntentIds).size !== document.orderedIntentIds.length) {
    issues.push({ path: ['orderedIntentIds'], issue: 'must not contain duplicate intent identities' })
  }
  const floorResult = jevProfitTargetLimitFloors(
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined,
    document.createdAt,
    document.targetPlan.targets,
  )
  if (Result.isFailure(floorResult))
    issues.push({ path: ['strategyDecision'], issue: 'profit limits require the exact entry-bound exit plan' })
  const profitFloors: Readonly<Record<string, bigint>> = {
    ...(Result.isSuccess(floorResult) ? floorResult.success : {}),
    ...protectedEntrySellPriceFloors(document.strategyDecision),
  }
  const ceilingResult = jevProfitTargetLimitCeilings(
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined,
    document.createdAt,
    document.targetPlan.targets,
  )
  if (Result.isFailure(ceilingResult))
    issues.push({ path: ['strategyDecision'], issue: 'short profit covers require the exact entry-bound exit plan' })
  const buyCeilings = {
    ...protectedEntryBuyPriceCeilings(document.strategyDecision),
    ...(Result.isSuccess(ceilingResult) ? ceilingResult.success : {}),
  }
  for (const [index, target] of targets.entries()) {
    if (
      target.strategyName !== document.bindings.strategyName ||
      target.cycleId !== document.bindings.cycleId ||
      target.decisionHash !== document.bindings.strategyDecisionHash ||
      target.policyHash !== document.bindings.policyHash ||
      target.accountId !== document.bindings.accountId ||
      target.createdAt !== document.createdAt
    ) {
      issues.push({ path: ['targetPlan', 'intentTargets', index], issue: 'must match the execution decision bindings' })
    }
    const risk = document.deltaRisk[index]
    if (risk === undefined) continue
    const expectedProtection = entryBracketProtection(
      target.symbol,
      target.quantityAtoms,
      target.createdAt,
      isProtectedEntryTarget(document.strategyDecision)
        ? document.strategyDecision.exitPolicy.plans[target.symbol]
        : undefined,
      regularEquitySessionCloseAt(
        document.executionSession?.calendar,
        document.executionSession?.executionSession.date ?? target.createdAt.slice(0, 10),
      ),
    )
    if (JSON.stringify(risk.protection) !== JSON.stringify(expectedProtection))
      issues.push({
        path: ['deltaRisk', index, 'protection'],
        issue: 'must bind the strategy prices and supported entry protection',
      })
    const plan = {
      schemaVersion: intentPlanSchemaVersion,
      ...target,
      notionalLimitMicros: risk.notionalLimitMicros,
      limitPriceMicros: risk.limitPriceMicros,
      ...(risk.protection === undefined ? {} : { protection: risk.protection }),
      ...(document.replanGenerationHash === undefined ? {} : { replanGenerationHash: document.replanGenerationHash }),
    } as const
    const identity = executionIntentIdForDecodedPlan(plan, document.bindings.authorityGenerationHash)
    if (Result.isFailure(identity) || document.orderedIntentIds[index] !== identity.success) {
      issues.push({ path: ['orderedIntentIds', index], issue: 'must bind the exact ordered target content' })
    }
    if (risk.evaluation.input.intentId !== document.orderedIntentIds[index]) {
      issues.push({ path: ['deltaRisk', index], issue: 'must bind the corresponding ordered intent identity' })
    }
    // Rehydrate before evaluate() runs the full StateSchema checks and reproduces every approval hash.
    if (
      risk.facts?.state.orders === 'PLANNER' &&
      (!requiresDurableRiskFacts ||
        (!isProtectedEntryTarget(document.strategyDecision) && !isFlatExecutionTarget(document.strategyDecision)) ||
        plannerInput === undefined)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'orders'],
        issue: 'requires the verified planner order history',
      })
      continue
    }
    const state = risk.facts === undefined ? undefined : executionRiskState(risk.facts.state, plannerInput)
    const facts = risk.facts === undefined || state === undefined ? undefined : { ...risk.facts, state }
    if (
      (plannerInput?.protectionClose !== undefined || facts?.state.protectionClose !== undefined) &&
      !canonicalJsonEqualV1(plannerInput?.protectionClose, facts?.state.protectionClose)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'protectionClose'],
        issue: 'must preserve the same protection release in planning and risk approval',
      })
    }
    if (
      facts !== undefined &&
      (isClosePlan
        ? facts.state.closeOnly !== true || facts.state.closeOnlyExpiresAt !== document.expiresAt
        : facts.state.closeOnly === true || facts.state.closeOnlyExpiresAt !== undefined)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'closeOnly'],
        issue: 'must bind non-close-only entry state or the exact close-only lease to the target-plan phase',
      })
    }
    if (requiresDurableRiskFacts) {
      const policy = document.riskPolicy
      const executionIntent = makeExecutionIntentFromDecodedPlan(plan, document.bindings.authorityGenerationHash)
      const expectedProposedPositions = proposedPositionSequence?.[index]
      const plannedTarget = document.targetPlan.targets.find(({ symbol }) => symbol === target.symbol)
      const minimumSellPriceMicros = profitFloors[target.symbol]
      const maximumBuyPriceMicros = buyCeilings[target.symbol]
      const pricing =
        plannedTarget === undefined
          ? undefined
          : deriveExecutionIntentPricing({
              symbol: target.symbol,
              side: target.side,
              orderType: target.orderType,
              timeInForce: target.timeInForce,
              quantityAtoms: BigInt(target.quantityAtoms),
              referencePriceMicros: BigInt(plannedTarget.referencePriceMicros),
              limitSlippageBps: BigInt(executionDecisionLimitSlippageBpsForSymbol(document, target.symbol)),
              ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
              ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
            })
      const expectedProposedPositionsHash =
        expectedProposedPositions === undefined ? undefined : canonicalHashV1Result(expectedProposedPositions)
      const recordedProposedPositionsHash =
        facts === undefined ? undefined : canonicalHashV1Result(facts.proposedPositions)
      const proposedPositionsMatch =
        expectedProposedPositionsHash !== undefined &&
        recordedProposedPositionsHash !== undefined &&
        Result.isSuccess(expectedProposedPositionsHash) &&
        Result.isSuccess(recordedProposedPositionsHash) &&
        expectedProposedPositionsHash.success === recordedProposedPositionsHash.success
      const reproduced =
        facts === undefined ||
        policy === undefined ||
        expectedProposedPositions === undefined ||
        Result.isFailure(executionIntent)
          ? undefined
          : evaluate({
              intent: executionIntent.success,
              state: facts.state,
              policy,
              proposedPositions: expectedProposedPositions,
            })
      const reproducedHash =
        reproduced === undefined || Result.isFailure(reproduced) ? undefined : canonicalHashV1Result(reproduced.success)
      const recordedHash = canonicalHashV1Result(risk.evaluation)
      if (
        facts === undefined ||
        policy === undefined ||
        riskContext === undefined ||
        pricing === undefined ||
        Result.isFailure(pricing) ||
        risk.notionalLimitMicros !== pricing.success.notionalLimitMicros.toString() ||
        risk.limitPriceMicros !== pricing.success.expectedExecutionPriceMicros.toString() ||
        facts.state.expectedExecutionPriceMicros !== pricing.success.expectedExecutionPriceMicros.toString() ||
        !proposedPositionsMatch ||
        Result.isFailure(executionIntent) ||
        reproduced === undefined ||
        Result.isFailure(reproduced) ||
        reproducedHash === undefined ||
        Result.isFailure(reproducedHash) ||
        Result.isFailure(recordedHash) ||
        reproducedHash.success !== recordedHash.success
      ) {
        issues.push({
          path: ['deltaRisk', index, 'facts'],
          issue: 'must reproduce the exact persisted risk gates, metrics, decision, and input hashes',
        })
      } else {
        const brokerStateHash = reconciledStateHash({
          account: facts.state.account,
          positions: facts.state.positions,
          positionsObservedAt: facts.state.positionsObservedAt,
          orders: facts.state.orders,
          ordersObservedAt: facts.state.ordersObservedAt,
          ...(facts.state.settledOrderTail === undefined ? {} : { settledOrderTail: facts.state.settledOrderTail }),
          accountingHash: facts.state.accountingHash,
        })
        const expectedMarketDataHash = executionMarketData?.contentHash ?? document.bindings.snapshotContentHash
        const previousEvaluation = document.deltaRisk[index - 1]?.evaluation
        const expectedAuthorityHash = canonicalHashV1Result(riskContext.authority)
        const recordedAuthorityHash = canonicalHashV1Result(facts.state.authority)
        const expectedDailyTradedNotionalMicros =
          previousEvaluation?.metrics.dailyTradedNotionalMicros ?? riskContext.dailyTradedNotionalMicros
        if (
          Result.isFailure(brokerStateHash) ||
          brokerStateHash.success !== document.bindings.planningBrokerStateHash ||
          facts.state.reconciliation.reconciliationId !== document.bindings.reconciliationId ||
          facts.state.reconciliation.contentHash !== document.bindings.reconciliationHash ||
          facts.state.evaluatedAt !== document.createdAt ||
          Result.isFailure(expectedAuthorityHash) ||
          Result.isFailure(recordedAuthorityHash) ||
          expectedAuthorityHash.success !== recordedAuthorityHash.success ||
          facts.state.authorityObservedAt !== riskContext.authorityObservedAt ||
          facts.state.unknownMutationCount !== riskContext.unknownMutationCount ||
          facts.state.dailyTradedNotionalMicros !== expectedDailyTradedNotionalMicros ||
          facts.state.dayStartEquityMicros !== riskContext.dayStartEquityMicros ||
          facts.state.peakEquityMicros !== riskContext.peakEquityMicros ||
          facts.state.marketDataSymbol !== target.symbol ||
          (facts.state.entryQuote !== undefined &&
            (executionMarketData === undefined ||
              !('maximumQuoteAgeMs' in executionMarketData) ||
              facts.state.entryQuote.maximumAgeMs !==
                entryQuoteAgeLimit(document, facts.state.entryQuote.eventAt, executionMarketData.maximumQuoteAgeMs))) ||
          facts.state.marketDataHash !== expectedMarketDataHash ||
          facts.state.executionMarketDataHash !== executionMarketData?.contentHash ||
          facts.state.referencePriceMicros !==
            document.targetPlan.targets.find(({ symbol }) => symbol === target.symbol)?.referencePriceMicros ||
          (previousEvaluation !== undefined &&
            (facts.state.reservedBuyingPowerMicros !== previousEvaluation.metrics.aggregateBuyingPowerMicros ||
              facts.state.dailyTradedNotionalMicros !== previousEvaluation.metrics.dailyTradedNotionalMicros))
        ) {
          issues.push({
            path: ['deltaRisk', index, 'facts'],
            issue: 'must match the exact planner, authority, market-data, reconciliation, and cumulative risk facts',
          })
        }
      }
    }
    const expectedNotional =
      facts === undefined
        ? Result.succeed(BigInt(risk.notionalLimitMicros))
        : ceilDiv(BigInt(target.quantityAtoms) * BigInt(facts.state.expectedExecutionPriceMicros), quantityScale)
    if (Result.isFailure(expectedNotional)) {
      issues.push({
        path: ['deltaRisk', index],
        issue: 'execution risk notional must be representable at the broker price boundary',
      })
      continue
    }
    const notional = expectedNotional.success
    const previousRisk = document.deltaRisk[index - 1]
    const expectedAggregateBuyingPower =
      (previousRisk === undefined ? 0n : BigInt(previousRisk.evaluation.metrics.aggregateBuyingPowerMicros)) +
      (risk.protection?._tag === 'EquityShortBracket'
        ? (notional * 3n + 1n) / 2n
        : target.side === OrderSide.Buy
          ? notional
          : 0n)
    const expectedOutcome = riskBlocked && index === riskCount - 1 ? RiskOutcome.Blocked : RiskOutcome.Approved
    if (
      risk.evaluation.policyHash !== document.bindings.policyHash ||
      risk.evaluation.input.evaluatedAt !== document.createdAt ||
      risk.evaluation.decision.outcome !== expectedOutcome ||
      risk.evaluation.decision.decidedAt !== document.createdAt ||
      risk.evaluation.decision.expiresAt > document.expiresAt ||
      risk.evaluation.metrics.orderNotionalMicros !== notional.toString() ||
      BigInt(risk.evaluation.metrics.aggregateBuyingPowerMicros) !== expectedAggregateBuyingPower ||
      (previousRisk !== undefined &&
        BigInt(risk.evaluation.metrics.dailyTradedNotionalMicros) !==
          BigInt(previousRisk.evaluation.metrics.dailyTradedNotionalMicros) + notional)
    ) {
      issues.push({
        path: ['deltaRisk', index],
        issue: 'must contain complete cumulative execution risk evidence through the first blocked delta',
      })
    }
  }
  if (document.riskBlock !== undefined) {
    const blockedRisk = document.deltaRisk.at(-1)
    const blockedDecision = blockedRisk?.evaluation.decision
    const knownReasonCodes = Object.values(Reason)
    if (
      blockedDecision === undefined ||
      blockedDecision.outcome !== RiskOutcome.Blocked ||
      blockedDecision.intentId !== document.riskBlock.intentId ||
      blockedDecision.decisionId !== document.riskBlock.decisionId ||
      blockedDecision.reasonCodes.length !== document.riskBlock.reasonCodes.length ||
      blockedDecision.reasonCodes.some((reason, index) => reason !== document.riskBlock?.reasonCodes[index]) ||
      blockedDecision.reasonCodes.some((reason) => !knownReasonCodes.includes(reason as Reason)) ||
      blockedDecision.reasonCodes.some(isAuthorityNotGrantedReason)
    ) {
      issues.push({
        path: ['riskBlock'],
        issue: 'must bind the final blocked execution risk decision and its exact non-authority reasons',
      })
    }
  }
  return issues
}

const ExecutionDecisionDocumentBaseSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  contentHash: Sha256Schema,
})

const ExecutionDecisionDocumentSemanticSchema = ExecutionDecisionDocumentBaseSchema.check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
)

export const ExecutionDecisionDocumentSchema = ExecutionDecisionDocumentSemanticSchema.check(
  Schema.makeFilter((document) => {
    const { contentHash, ...material } = document
    const expectedHash = canonicalHashV1Result(material)
    return Result.isFailure(expectedHash) || expectedHash.success !== contentHash
      ? [{ path: ['contentHash'], issue: 'must match the canonical execution decision material' }]
      : []
  }),
)
export type ExecutionDecisionDocument = typeof ExecutionDecisionDocumentSchema.Type

/** Retained operational evidence uses all original execution checks without entering current admission. */
export const RetainedJevExecutionDecisionDocumentSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  strategyDecision: Schema.optionalKey(
    Schema.Union([
      RetainedJevEntryTargetSchema,
      RetainedJevAblationTargetSchema,
      RetainedJevMomentumTargetSchema,
      RetainedJevExitTargetSchema,
      FlatExecutionTargetSchema,
    ]),
  ),
  contentHash: Sha256Schema,
}).check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
  Schema.makeFilter((document) => {
    const { contentHash, ...material } = document
    const expected = canonicalHashV1Result(material)
    return document.bindings.strategyName === 'jev' &&
      [retainedJevProtocolV38Document, retainedJevProtocolV39Document].some(
        (protocol) =>
          recordedJevProtocolIdentityMatches(protocol, document.bindings.strategyProtocolHash) ||
          ablationProtocolIdentityMatches(makeEntryAblationPolicy(protocol), document.bindings.strategyProtocolHash) ||
          momentumProtocolIdentityMatches(makeRepeatedMomentumPolicy(protocol), document.bindings.strategyProtocolHash),
      ) &&
      Result.isSuccess(expected) &&
      expected.success === contentHash
      ? []
      : [
          {
            path: ['contentHash'],
            issue: 'retained Jev execution must preserve its exact protocol and canonical document identity',
          },
        ]
  }),
)
export type RetainedJevExecutionDecisionDocument = typeof RetainedJevExecutionDecisionDocumentSchema.Type
export type RecordedExecutionDecisionDocument = ExecutionDecisionDocument | RetainedJevExecutionDecisionDocument

export const decodeRetainedJevExecutionDecisionDocument = (input: unknown) =>
  Schema.decodeUnknownResult(RetainedJevExecutionDecisionDocumentSchema, strictParseOptions)(input)

export const CycleDecisionDocumentSchema = Schema.Union([
  ObserveShadowDecisionDocumentSchema,
  ExecutionDecisionDocumentSchema,
])
export type CycleDecisionDocument = typeof CycleDecisionDocumentSchema.Type

export const decisionSourceRows = (document: CycleDecisionDocument | RecordedExecutionDecisionDocument) =>
  'strategyDecision' in document && isProtectedEntryTarget(document.strategyDecision)
    ? document.strategyDecision.evidence.observation.rows
    : 'decisionMarketDataRows' in document
      ? document.decisionMarketDataRows
      : undefined

export interface DecisionValidationPolicyOptions {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

const policyVersionHashOf = (options?: DecisionValidationPolicyOptions): string =>
  (options?.servingPolicy ?? incumbentXenonServingPolicy).policyVersionHash

const hasCustomServingPolicy = (options?: DecisionValidationPolicyOptions): boolean =>
  options?.servingPolicy !== undefined &&
  options.servingPolicy.policyVersionHash !== incumbentXenonServingPolicy.policyVersionHash

const makeExecutionDecisionMaterialSchema = (options?: DecisionValidationPolicyOptions) =>
  !hasCustomServingPolicy(options)
    ? ExecutionDecisionMaterialSchema
    : Schema.Struct({
        ...ExecutionDecisionMaterialSchema.fields,
        strategyDecision: Schema.optionalKey(makeRuntimeStrategyDecisionSchema(options)),
      })

const makeExecutionDecisionMaterialValidatedSchema = (options?: DecisionValidationPolicyOptions) =>
  !hasCustomServingPolicy(options)
    ? ExecutionDecisionMaterialValidatedSchema
    : makeExecutionDecisionMaterialSchema(options).check(
        Schema.makeFilter((document) => executionMaterialIssues(document, undefined, undefined, options)),
      )

export const makeExecutionDecisionDocumentSchema = (options?: DecisionValidationPolicyOptions) =>
  !hasCustomServingPolicy(options)
    ? ExecutionDecisionDocumentSchema
    : Schema.Struct({
        ...makeExecutionDecisionMaterialSchema(options).fields,
        contentHash: Sha256Schema,
      }).check(
        Schema.makeFilter((document) => executionMaterialIssues(document, undefined, undefined, options)),
        Schema.makeFilter((document) => {
          const { contentHash, ...material } = document
          const expectedHash = canonicalHashV1Result(material)
          return Result.isFailure(expectedHash) || expectedHash.success !== contentHash
            ? [{ path: ['contentHash'], issue: 'must match the canonical execution decision material' }]
            : []
        }),
      )

// The bundled constructor worker transfers a validated graph into this owner's heap.
// Other copies and stored JSON still require full validation; a claimed hash earns no reuse.
const verifiedCycleDocumentSlot = createInternalSlot<{
  readonly document: CycleDecisionDocument
  readonly policyVersionHash: string
}>('bayn.decision.verifiedCycleDocument')
export const retainVerifiedCycleDocument = <A extends CycleDecisionDocument>(
  owned: A,
  options?: DecisionValidationPolicyOptions,
): A => {
  const policyVersionHash = policyVersionHashOf(options)
  const existing = verifiedCycleDocumentSlot.get(owned)
  if (existing !== undefined && existing.document === owned && existing.policyVersionHash === policyVersionHash) {
    return owned
  }
  const target = Object.isExtensible(owned) ? owned : ({ ...owned } as A)
  verifiedCycleDocumentSlot.attach(target, { document: target, policyVersionHash })
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || isFrozenEvidence(value) || Object.isFrozen(value)) return
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) freeze(value[index])
    } else {
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
      for (let index = 0; index < keys.length; index++) freeze(record[keys[index]!])
    }
    Object.freeze(value)
  }
  freeze(target)
  return target
}

const detachCanonicalValue = (value: unknown): unknown => {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (typeof value !== 'object' || value === null) return value
  if (isFrozenEvidence(value)) return value
  if (Array.isArray(value)) {
    if (Object.isFrozen(value) && !types.isProxy(value)) {
      let copy: unknown[] | undefined
      for (let index = 0; index < value.length; index++) {
        const item = value[index]
        const detached = detachCanonicalValue(item)
        if (!Object.is(detached, item)) {
          if (copy === undefined) copy = value.slice(0, index)
          copy.push(detached)
        } else if (copy !== undefined) {
          copy.push(detached)
        }
      }
      return copy ?? value
    }
    return value.map(detachCanonicalValue)
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (Object.isFrozen(value) && !types.isProxy(value)) {
    let copy: Record<string, unknown> | undefined
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!
      const item = record[key]
      const detached = detachCanonicalValue(item)
      if (!Object.is(detached, item)) {
        if (copy === undefined) {
          copy = {}
          for (let prev = 0; prev < index; prev++) {
            const prevKey = keys[prev]!
            copy[prevKey] = record[prevKey]
          }
        }
        copy[key] = detached
      } else if (copy !== undefined) {
        copy[key] = detached
      }
    }
    return copy ?? value
  }
  const copy: Record<string, unknown> = {}
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!
    copy[key] = detachCanonicalValue(record[key])
  }
  return copy
}

const verifiedFrozenJevExitTargetHashSlot = createInternalSlot<{
  readonly hash: string
  readonly policyVersionHash: string
}>('bayn.decision.verifiedFrozenJevExitTargetHash')

export const verifiedJevExitTargetHash = (
  value: unknown,
  options?: DecisionValidationPolicyOptions,
): string | undefined => {
  if (!isFrozenEvidence(value)) return undefined
  const record = verifiedFrozenJevExitTargetHashSlot.get(value)
  return record !== undefined && record.policyVersionHash === policyVersionHashOf(options) ? record.hash : undefined
}

const JevExitTargetBaseSchema = Schema.Struct({
  ...JevExitTargetSchema.fields,
})

const decodeJevExitTargetBase = Schema.decodeUnknownResult(JevExitTargetBaseSchema, strictParseOptions)

const JevExitEvidenceWithUnknownPortfolioSchema = Schema.Struct({
  ...JevExitEvidenceSchema.fields,
  portfolio: Schema.Unknown,
})

const JevExitTargetBaseWithUnknownPortfolioSchema = Schema.Struct({
  ...JevExitTargetSchema.fields,
  evidence: JevExitEvidenceWithUnknownPortfolioSchema,
})

const decodeJevExitTargetWithUnknownPortfolio = Schema.decodeUnknownResult(
  JevExitTargetBaseWithUnknownPortfolioSchema,
  strictParseOptions,
)

const isPlainEvidenceRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return false
  const names = Object.getOwnPropertyNames(value)
  for (let index = 0; index < names.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, names[index]!)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
  }
  return true
}

/**
 * Verify a `bayn.jev-exit-target.v5` whose `evidence.portfolio` carries genuine
 * `decodeJevPortfolio` ownership without re-decoding `JevPortfolioSchema` / `OrderSchema`.
 * Runs full `JevExitEvidence` validation (protocol, trigger, timestamps), full
 * `deriveJevExitTargetMaterial` reproduction, and exact canonical equality before
 * freezing and attaching verified canonical UTF-8 bytes.
 */
export const verifyOwnedJevExitTarget = (
  input: unknown,
  options?: DecisionValidationPolicyOptions,
): { readonly target: JevExitTarget; readonly canonicalBytes: Uint8Array; readonly hash: string } | undefined => {
  if (!isPlainEvidenceRecord(input) || input['schemaVersion'] !== 'bayn.jev-exit-target.v5') return undefined
  const existingHash = verifiedJevExitTargetHash(input, options)
  if (existingHash !== undefined) {
    const existingBytes = canonicalUtf8BytesV1Result(input)
    if (Result.isSuccess(existingBytes)) {
      return { target: input as unknown as JevExitTarget, canonicalBytes: existingBytes.success, hash: existingHash }
    }
  }
  const rawEvidence = input['evidence']
  if (!isPlainEvidenceRecord(rawEvidence)) return undefined
  const rawPortfolio = rawEvidence['portfolio']
  if (!isFrozenEvidence(rawPortfolio) || !isOwnedJevPortfolio(rawPortfolio as JevExitEvidence['portfolio'])) {
    return undefined
  }
  const decoded = decodeJevExitTargetWithUnknownPortfolio(input)
  if (Result.isFailure(decoded) || decoded.success.evidence.portfolio !== rawPortfolio) return undefined
  const reproduced = deriveJevExitTargetMaterial(decoded.success.evidence as JevExitEvidence, options)
  if (Result.isFailure(reproduced) || !canonicalJsonEqualV1(reproduced.success, input)) return undefined
  const detached = detachCanonicalValue(reproduced.success) as JevExitTarget
  const bytesResult = canonicalUtf8BytesV1Result(detached)
  if (Result.isFailure(bytesResult)) return undefined
  const hash = sha256(bytesResult.success)
  const target = Object.isExtensible(detached) ? detached : ({ ...detached } as JevExitTarget)
  verifiedFrozenJevExitTargetHashSlot.attach(target, { hash, policyVersionHash: policyVersionHashOf(options) })
  freezeEvidence(target)
  if (!isFrozenEvidence(target)) return undefined
  if (!attachVerifiedFrozenCanonicalBytes(target, bytesResult.success, hash)) return undefined
  return { target, canonicalBytes: bytesResult.success, hash }
}

/**
 * Validate a `bayn.jev-exit-target.v5` once (running `JevExitEvidenceSchema` and
 * `JevPortfolioSchema` once instead of twice via `JevExitTargetSchema` -> `decideJevExit`),
 * verify `deriveJevExitTargetMaterial(evidence)` matches all target fields, rebind
 * verified frozen orders to reuse cached canonical bytes, and seal the frozen target
 * so downstream `makeExecutionDecisionDocument` skips redundant re-validation.
 */
export const verifyJevExitTargetOnce = (
  input: unknown,
  options?: DecisionValidationPolicyOptions,
): Result.Result<JevExitTarget, unknown> => {
  if (verifiedJevExitTargetHash(input, options) !== undefined) return Result.succeed(input as JevExitTarget)
  let preVerifiedOrders: readonly Order[] | undefined
  if (isPlainEvidenceRecord(input) && input['schemaVersion'] === 'bayn.jev-exit-target.v5') {
    const rawEvidence = input['evidence']
    const rawPortfolio = isPlainEvidenceRecord(rawEvidence) ? rawEvidence['portfolio'] : undefined
    const rawBrokerState = isPlainEvidenceRecord(rawPortfolio) ? rawPortfolio['brokerState'] : undefined
    const rawOrders = isPlainEvidenceRecord(rawBrokerState) ? rawBrokerState['orders'] : undefined
    if (isVerifiedFrozenOrderArray(rawOrders)) {
      preVerifiedOrders = rawOrders
    }
  }
  const decoded = decodeJevExitTargetBase(input)
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  const target = decoded.success
  const reproduced = deriveJevExitTargetMaterial(target.evidence, options)
  if (Result.isFailure(reproduced)) return Result.fail(reproduced.failure)
  const { evidence: reproducedEvidence, ...reproducedHeader } = reproduced.success
  const { evidence: targetEvidence, ...targetHeader } = target
  if (reproducedEvidence !== targetEvidence || !canonicalJsonEqualV1(reproducedHeader, targetHeader)) {
    return Result.fail('the complete exit evidence must reproduce the exact flat target')
  }
  const ordersToBind = preVerifiedOrders ?? internVerifiedFrozenOrders(target.evidence.portfolio.brokerState.orders)
  const boundTarget: JevExitTarget =
    ordersToBind === target.evidence.portfolio.brokerState.orders
      ? target
      : {
          ...target,
          evidence: {
            ...target.evidence,
            portfolio: {
              ...target.evidence.portfolio,
              brokerState: {
                ...target.evidence.portfolio.brokerState,
                orders: ordersToBind,
              },
            },
          },
        }
  const detached = detachCanonicalValue(boundTarget) as JevExitTarget
  const bytesResult = canonicalUtf8BytesV1Result(detached)
  if (Result.isFailure(bytesResult)) return Result.fail(bytesResult.failure)
  const hash = sha256(bytesResult.success)
  const sealed = Object.isExtensible(detached) ? detached : ({ ...detached } as JevExitTarget)
  verifiedFrozenJevExitTargetHashSlot.attach(sealed, { hash, policyVersionHash: policyVersionHashOf(options) })
  freezeEvidence(sealed)
  if (isFrozenEvidence(sealed)) {
    attachVerifiedFrozenCanonicalBytes(sealed, bytesResult.success, hash)
  }
  return Result.succeed(sealed)
}

/**
 * Detach and freeze a caller-supplied `bayn.jev-exit-target.v5` candidate in the
 * parent process (reusing interned frozen orders) so worker IPC can omit the
 * multi-MB `strategyDecision` on return once the worker verifies and proves the
 * exact matching `strategyDecisionHash`. Does NOT grant validation bypass.
 */
export const prepareDetachedExitTargetCandidate = (
  input: unknown,
): { readonly target: JevExitTarget; readonly hash: string; readonly orders: readonly Order[] } | undefined => {
  if (!isPlainEvidenceRecord(input) || input['schemaVersion'] !== 'bayn.jev-exit-target.v5') return undefined
  const rawEvidence = input['evidence']
  if (!isPlainEvidenceRecord(rawEvidence)) return undefined
  const rawPortfolio = rawEvidence['portfolio']
  if (!isPlainEvidenceRecord(rawPortfolio)) return undefined
  const rawBrokerState = rawPortfolio['brokerState']
  if (!isPlainEvidenceRecord(rawBrokerState)) return undefined
  const rawOrders = rawBrokerState['orders']
  if (!Array.isArray(rawOrders) || types.isProxy(rawOrders)) return undefined
  const verifiedOrders = decodeAndInternFrozenOrders(rawOrders)
  if (Result.isFailure(verifiedOrders)) return undefined
  const frozenOrders = verifiedOrders.success
  const withFrozenOrders =
    frozenOrders === rawOrders
      ? input
      : {
          ...input,
          evidence: {
            ...rawEvidence,
            portfolio: {
              ...rawPortfolio,
              brokerState: {
                ...rawBrokerState,
                orders: frozenOrders,
              },
            },
          },
        }
  const detached = detachCanonicalValue(withFrozenOrders)
  const frozen = freezeEvidence(detached)
  if (!isFrozenEvidence(frozen)) return undefined
  const hashResult = canonicalHashV1Result(frozen)
  if (Result.isFailure(hashResult)) return undefined
  return {
    target: frozen as JevExitTarget,
    hash: hashResult.success,
    orders: frozenOrders,
  }
}

/**
 * Replace a verified frozen exit target's order array with an identical interned
 * frozen order array while preserving its verified target hash slot and bytes.
 */
export const replaceVerifiedExitTargetOrders = (target: JevExitTarget, orders: readonly Order[]): JevExitTarget => {
  const existingOrders = target.evidence.portfolio.brokerState.orders
  if (existingOrders === orders) return target
  const sameElements =
    existingOrders.length === orders.length && existingOrders.every((order, index) => order === orders[index])
  if (!sameElements) return target
  const existingRecord = isFrozenEvidence(target) ? verifiedFrozenJevExitTargetHashSlot.get(target) : undefined
  const existingBytes = existingRecord !== undefined ? canonicalUtf8BytesV1Result(target) : undefined
  const updated: JevExitTarget = {
    ...target,
    evidence: {
      ...target.evidence,
      portfolio: {
        ...target.evidence.portfolio,
        brokerState: {
          ...target.evidence.portfolio.brokerState,
          orders,
        },
      },
    },
  }
  if (existingRecord !== undefined) {
    verifiedFrozenJevExitTargetHashSlot.attach(updated, existingRecord)
    freezeEvidence(updated)
    if (isFrozenEvidence(updated) && existingBytes !== undefined && Result.isSuccess(existingBytes)) {
      attachVerifiedFrozenCanonicalBytes(updated, existingBytes.success, existingRecord.hash)
    }
  }
  return updated
}

/**
 * Worker-side receiver for an owned `bayn.jev-exit-target.v5` transported from the
 * parent process. Verifies `sha256(canonicalUtf8Bytes) === expectedHash`, validates
 * structural target/evidence schemas, requires verified frozen orders, and proves
 * `canonicalHashV1Result(target) === expectedHash` before attaching frozen bytes.
 */
export const retainCompactOwnedWorkerExitTarget = (
  input: unknown,
  canonicalUtf8Bytes: Uint8Array,
  expectedHash: string,
  options?: DecisionValidationPolicyOptions,
): JevExitTarget | undefined => {
  if (!(canonicalUtf8Bytes instanceof Uint8Array) || typeof expectedHash !== 'string') return undefined
  if (sha256(canonicalUtf8Bytes) !== expectedHash) return undefined
  const decoded = decodeJevExitTargetWithUnknownPortfolio(input)
  if (Result.isFailure(decoded)) return undefined
  const portfolio = decoded.success.evidence.portfolio
  if (!isPlainEvidenceRecord(portfolio) || portfolio['purpose'] !== JevPurpose.Manage) return undefined
  const brokerState = portfolio['brokerState']
  if (!isPlainEvidenceRecord(brokerState) || !isVerifiedFrozenOrderArray(brokerState['orders'])) return undefined
  const actualHash = canonicalHashV1Result(decoded.success)
  if (Result.isFailure(actualHash) || actualHash.success !== expectedHash) return undefined
  const target = Object.isExtensible(decoded.success)
    ? decoded.success
    : ({ ...decoded.success } as typeof decoded.success)
  verifiedFrozenJevExitTargetHashSlot.attach(target, {
    hash: expectedHash,
    policyVersionHash: policyVersionHashOf(options),
  })
  freezeEvidence(target)
  if (!isFrozenEvidence(target)) return undefined
  if (!attachVerifiedFrozenCanonicalBytes(target, canonicalUtf8Bytes, expectedHash)) return undefined
  return target as unknown as JevExitTarget
}

export const decodeCycleDecisionDocument = (input: unknown, options?: DecisionValidationPolicyOptions) => {
  const verified = verifiedCycleDocumentSlot.get(input)
  if (verified !== undefined && verified.policyVersionHash === policyVersionHashOf(options)) {
    return Result.succeed(verified.document)
  }
  const schema = hasCustomServingPolicy(options)
    ? Schema.Union([ObserveShadowDecisionDocumentSchema, makeExecutionDecisionDocumentSchema(options)])
    : CycleDecisionDocumentSchema
  return Result.map(Schema.decodeUnknownResult(schema, strictParseOptions)(input), (decoded) =>
    retainVerifiedCycleDocument(structuredClone(decoded) as CycleDecisionDocument, options),
  )
}

interface MakeShadowDecisionDocumentIssue {
  readonly operation: 'make'
  readonly reason: 'canonicalization' | 'contract'
}

interface DecodeShadowDecisionDocumentIssue {
  readonly operation: 'decode'
  readonly reason: 'contract'
}

type ShadowDecisionContractIssue = MakeShadowDecisionDocumentIssue | DecodeShadowDecisionDocumentIssue

interface ShadowDecisionContractFailureDetails {
  readonly message: string
  readonly cause?: unknown
}

export const ShadowDecisionContractFailure = Data.TaggedError('ShadowDecisionContractFailure')<
  ShadowDecisionContractIssue & ShadowDecisionContractFailureDetails
>
export type ShadowDecisionContractFailure = InstanceType<typeof ShadowDecisionContractFailure>

type ShadowDecisionContractReason<Operation extends ShadowDecisionContractIssue['operation']> = Extract<
  ShadowDecisionContractIssue,
  { readonly operation: Operation }
>['reason']

const makeDocumentFailure = (
  reason: ShadowDecisionContractReason<'make'>,
  message: string,
  cause?: unknown,
): ShadowDecisionContractFailure => new ShadowDecisionContractFailure({ operation: 'make', reason, message, cause })

const decodeDocumentFailure = (
  reason: ShadowDecisionContractReason<'decode'>,
  message: string,
  cause?: unknown,
): ShadowDecisionContractFailure => new ShadowDecisionContractFailure({ operation: 'decode', reason, message, cause })

const decodeDocumentResult = Schema.decodeUnknownResult(ObserveShadowDecisionDocumentSchema, strictParseOptions)
const decodeExecutionDocumentResult = Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema, strictParseOptions)
const ExecutionDecisionMaterialValidatedSchema = ExecutionDecisionMaterialSchema.check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
)
const decodeExecutionDecisionMaterialValidated = Schema.decodeUnknownResult(
  ExecutionDecisionMaterialValidatedSchema,
  strictParseOptions,
)
const ExecutionDecisionMaterialWithVerifiedTargetSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  strategyDecision: Schema.optionalKey(Schema.Unknown),
})
const decodeExecutionDecisionMaterialWithVerifiedTarget = Schema.decodeUnknownResult(
  ExecutionDecisionMaterialWithVerifiedTargetSchema,
  strictParseOptions,
)
const ExecutionDecisionMaterialWithVerifiedTargetAndBindingSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  bindings: Schema.Struct({
    ...ExecutionDecisionMaterialSchema.fields.bindings.fields,
    decisionMarketData: Schema.optionalKey(Schema.Unknown),
  }),
  strategyDecision: Schema.optionalKey(Schema.Unknown),
})
const decodeExecutionDecisionMaterialWithVerifiedTargetAndBinding = Schema.decodeUnknownResult(
  ExecutionDecisionMaterialWithVerifiedTargetAndBindingSchema,
  strictParseOptions,
)

export const makeObserveShadowDecisionDocument = (
  material: unknown,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionContractFailure> => {
  if (typeof material !== 'object' || material === null || Array.isArray(material)) {
    return Result.fail(makeDocumentFailure('contract', 'shadow decision material must be an object'))
  }
  return Result.flatMap(
    Result.mapError(canonicalHashV1Result(material), (cause) =>
      makeDocumentFailure('canonicalization', 'shadow decision material is not canonicalizable', cause),
    ),
    (contentHash) =>
      Result.flatMap(
        Result.try({
          try: () => ({ ...material, contentHash }),
          catch: (cause) =>
            makeDocumentFailure('canonicalization', 'shadow decision material is not canonicalizable', cause),
        }),
        (candidate) =>
          Result.mapError(decodeDocumentResult(candidate), (cause) =>
            makeDocumentFailure('contract', 'shadow decision material failed its durable contract', cause),
          ),
      ),
  )
}

export const decodeObserveShadowDecisionDocument = (
  input: unknown,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionContractFailure> =>
  Result.mapError(decodeDocumentResult(input), (cause) =>
    decodeDocumentFailure('contract', 'shadow decision document failed its durable contract', cause),
  )

export const makeExecutionDecisionDocument = (
  material: unknown,
  options?: DecisionValidationPolicyOptions,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> => {
  if (typeof material !== 'object' || material === null || Array.isArray(material)) {
    return Result.fail(makeDocumentFailure('contract', 'execution decision material must be an object'))
  }
  return Result.flatMap(
    Result.mapError(canonicalHashV1Result(material), (cause) =>
      makeDocumentFailure('canonicalization', 'execution decision material is not canonicalizable', cause),
    ),
    (hash) => {
      const detached = detachCanonicalValue(material) as Record<string, unknown>
      const retainedExecutionRows =
        verifiedExecutionMarketDataRowsSnapshot(detached['executionMarketDataRows']) !== undefined
          ? (detached['executionMarketDataRows'] as ExecutionDecisionDocument['executionMarketDataRows'])
          : undefined
      const restoreRetainedExecutionRows = <A extends { readonly executionMarketDataRows?: unknown }>(value: A): A =>
        retainedExecutionRows !== undefined &&
        value.executionMarketDataRows !== undefined &&
        isDeepStrictEqual(value.executionMarketDataRows, retainedExecutionRows)
          ? { ...value, executionMarketDataRows: retainedExecutionRows }
          : value
      const detachedTarget = detached['strategyDecision']
      const hasVerifiedTarget =
        detachedTarget !== undefined &&
        (verifiedJevEntryTargetHash(detachedTarget, options) !== undefined ||
          verifiedJevExitTargetHash(detachedTarget, options) !== undefined)
      if (hasVerifiedTarget) {
        const detachedBindings = detached['bindings']
        const ownedDecisionMarketData =
          typeof detachedBindings === 'object' &&
          detachedBindings !== null &&
          isOwnedExecutionMarketDataBinding((detachedBindings as Record<string, unknown>)['decisionMarketData'])
        const detachedPlannerInput = detached['plannerInput']
        let restoredPlannerOrders: readonly Order[] | undefined
        let restoredDeltaRiskOrders: (readonly Order[] | undefined)[] | undefined
        let decodeInput: Record<string, unknown> = detached
        if (isPlainEvidenceRecord(detachedPlannerInput)) {
          const detachedBrokerState = detachedPlannerInput['brokerState']
          if (
            isPlainEvidenceRecord(detachedBrokerState) &&
            isVerifiedFrozenOrderArray(detachedBrokerState['orders']) &&
            detachedBrokerState['orders'].length > 0
          ) {
            restoredPlannerOrders = detachedBrokerState['orders']
            decodeInput = {
              ...decodeInput,
              plannerInput: {
                ...detachedPlannerInput,
                brokerState: { ...detachedBrokerState, orders: [] },
              },
            }
          }
        }
        const detachedDeltaRisk = detached['deltaRisk']
        if (Array.isArray(detachedDeltaRisk) && !types.isProxy(detachedDeltaRisk) && detachedDeltaRisk.length > 0) {
          let compactDeltaRisk: unknown[] | undefined
          let checkedOrders: readonly Order[] | undefined
          let checkedAccountId: string | undefined
          let checkedObservedAt: string | undefined
          let checkedTailObservedAt: string | undefined
          for (let index = 0; index < detachedDeltaRisk.length; index++) {
            const entry = detachedDeltaRisk[index]
            if (!isPlainEvidenceRecord(entry)) continue
            const facts = entry['facts']
            if (!isPlainEvidenceRecord(facts)) continue
            const state = facts['state']
            if (!isPlainEvidenceRecord(state)) continue
            const rawOrders = state['orders']
            if (!isVerifiedFrozenOrderArray(rawOrders) || rawOrders.length === 0) continue
            const account = state['account']
            const accountId = isPlainEvidenceRecord(account) ? account['accountId'] : undefined
            const ordersObservedAt = state['ordersObservedAt']
            if (typeof accountId !== 'string' || typeof ordersObservedAt !== 'string') continue
            const rawSettledOrderTail = state['settledOrderTail']
            let tailLatestObservedAt: string | undefined
            if (rawSettledOrderTail !== undefined) {
              if (
                !isPlainEvidenceRecord(rawSettledOrderTail) ||
                typeof rawSettledOrderTail['latestObservedAt'] !== 'string' ||
                rawSettledOrderTail['latestObservedAt'] !== ordersObservedAt
              ) {
                continue
              }
              tailLatestObservedAt = rawSettledOrderTail['latestObservedAt']
            }
            const alreadyChecked =
              rawOrders === checkedOrders &&
              accountId === checkedAccountId &&
              ordersObservedAt === checkedObservedAt &&
              tailLatestObservedAt === checkedTailObservedAt
            if (!alreadyChecked) {
              if (!verifyOrdersBookCoherent(rawOrders, accountId, ordersObservedAt, tailLatestObservedAt)) continue
              checkedOrders = rawOrders
              checkedAccountId = accountId
              checkedObservedAt = ordersObservedAt
              checkedTailObservedAt = tailLatestObservedAt
            }
            restoredDeltaRiskOrders ??= Array.from({ length: detachedDeltaRisk.length })
            restoredDeltaRiskOrders[index] = rawOrders
            compactDeltaRisk ??= detachedDeltaRisk.slice()
            compactDeltaRisk[index] = {
              ...entry,
              facts: {
                ...facts,
                state: { ...state, orders: [] },
              },
            }
          }
          if (compactDeltaRisk !== undefined) {
            decodeInput = { ...decodeInput, deltaRisk: compactDeltaRisk }
          }
        }
        const decodeResult = ownedDecisionMarketData
          ? decodeExecutionDecisionMaterialWithVerifiedTargetAndBinding(decodeInput)
          : decodeExecutionDecisionMaterialWithVerifiedTarget(decodeInput)
        return Result.flatMap(
          Result.mapError(decodeResult, (cause) =>
            makeDocumentFailure('contract', 'execution decision material failed its durable contract', cause),
          ),
          (rawDecoded) => {
            let decoded: typeof rawDecoded = rawDecoded
            if (restoredPlannerOrders !== undefined && decoded.plannerInput?.brokerState !== undefined) {
              decoded = {
                ...decoded,
                plannerInput: {
                  ...decoded.plannerInput,
                  brokerState: {
                    ...decoded.plannerInput.brokerState,
                    orders: restoredPlannerOrders,
                  },
                },
              }
            }
            if (restoredDeltaRiskOrders !== undefined) {
              decoded = {
                ...decoded,
                deltaRisk: decoded.deltaRisk.map((entry, index) => {
                  const orders = restoredDeltaRiskOrders[index]
                  if (orders === undefined || entry.facts === undefined) return entry
                  return {
                    ...entry,
                    facts: {
                      ...entry.facts,
                      state: {
                        ...entry.facts.state,
                        orders,
                      },
                    },
                  }
                }),
              }
            }
            const issues = executionMaterialIssues(
              decoded as ExecutionDecisionValidationMaterial,
              undefined,
              undefined,
              options,
            )
            if (issues.length > 0) {
              return Result.fail(
                makeDocumentFailure('contract', 'execution decision material failed its durable contract', issues),
              )
            }
            return Result.succeed(
              retainVerifiedCycleDocument(
                {
                  ...(restoreRetainedExecutionRows(decoded) as ExecutionDecisionDocument),
                  contentHash: hash,
                },
                options,
              ),
            )
          },
        )
      }
      const decodeValidated = hasCustomServingPolicy(options)
        ? Schema.decodeUnknownResult(makeExecutionDecisionMaterialValidatedSchema(options), strictParseOptions)
        : decodeExecutionDecisionMaterialValidated
      return Result.map(
        Result.mapError(decodeValidated(detached), (cause) =>
          makeDocumentFailure('contract', 'execution decision material failed its durable contract', cause),
        ),
        (decoded) =>
          retainVerifiedCycleDocument(
            { ...restoreRetainedExecutionRows(decoded as ExecutionDecisionDocument), contentHash: hash },
            options,
          ),
      )
    },
  )
}

export const decodeExecutionDecisionDocument = (
  input: unknown,
  options?: DecisionValidationPolicyOptions,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> => {
  const expectedPolicyHash = policyVersionHashOf(options)
  if (typeof input === 'object' && input !== null) {
    const verified = verifiedCycleDocumentSlot.get(input)
    if (
      verified !== undefined &&
      verified.document === input &&
      verified.document.mode === legacyExecutionAuthorityToken &&
      verified.policyVersionHash === expectedPolicyHash
    ) {
      return Result.succeed(verified.document)
    }
  }
  if (hasCustomServingPolicy(options)) {
    return Schema.decodeUnknownResult(
      makeExecutionDecisionDocumentSchema(options),
      strictParseOptions,
    )(input).pipe(
      Result.map((decoded) => retainVerifiedCycleDocument(decoded as ExecutionDecisionDocument, options)),
      Result.mapError((cause) =>
        decodeDocumentFailure('contract', 'execution decision document failed its durable contract', cause),
      ),
    )
  }
  return Result.mapError(decodeExecutionDocumentResult(input), (cause) =>
    decodeDocumentFailure('contract', 'execution decision document failed its durable contract', cause),
  )
}

export interface DecodedRegisteredJevExecutionDecision {
  readonly document: ExecutionDecisionDocument
  readonly verifiedJevEvidence: VerifiedJevDecisionEvidence | undefined
}

/** Offline cross-build verifier returning the exact verified Jev evidence produced during decoding. */
export const decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence = (
  input: unknown,
  expectedProtocol: JevProtocol,
  options?: DecisionValidationPolicyOptions,
): Result.Result<DecodedRegisteredJevExecutionDecision, ShadowDecisionContractFailure> =>
  Result.gen(function* () {
    const protocol = yield* Result.mapError(decodeChartJevProtocol(expectedProtocol), (cause) =>
      decodeDocumentFailure('contract', 'registered Jev protocol is invalid', cause),
    )
    const { result, capture } = withVerifiedJevTargetCapture((jevCapture) => {
      const baseSchema = hasCustomServingPolicy(options)
        ? Schema.Struct({
            ...makeExecutionDecisionMaterialSchema(options).fields,
            contentHash: Sha256Schema,
          })
        : ExecutionDecisionDocumentBaseSchema
      const schema = baseSchema.check(
        Schema.makeFilter((document) => {
          const issues = [...executionMaterialIssues(document, protocol, jevCapture, options)]
          if (
            document.bindings.strategyName !== 'jev' ||
            !recordedJevProtocolIdentityMatches(protocol, document.bindings.strategyProtocolHash, protocol)
          ) {
            issues.push({
              path: ['bindings', 'strategyProtocolHash'],
              issue: 'must match the preregistered Jev protocol identity',
            })
          }
          const { contentHash, ...material } = document
          const expectedHash = canonicalHashV1Result(material)
          if (Result.isFailure(expectedHash) || expectedHash.success !== contentHash) {
            issues.push({ path: ['contentHash'], issue: 'must match the canonical execution decision material' })
          }
          return issues
        }),
      )
      return Schema.decodeUnknownResult(schema, strictParseOptions)(input)
    })
    const document = (yield* Result.mapError(result, (cause) =>
      decodeDocumentFailure(
        'contract',
        'registered Jev execution decision document failed its durable contract',
        cause,
      ),
    )) as ExecutionDecisionDocument
    const verifiedJevEvidence =
      document.strategyDecision !== undefined && capture.target === document.strategyDecision
        ? capture.source
        : undefined
    return { document, verifiedJevEvidence }
  })

/** Offline cross-build verifier: reproduce every native execution check against one preregistered Jev protocol. */
export const decodeRegisteredJevExecutionDecisionDocument = (
  input: unknown,
  expectedProtocol: JevProtocol,
  options?: DecisionValidationPolicyOptions,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> =>
  decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence(input, expectedProtocol, options).pipe(
    Result.map(({ document }) => document),
  )
