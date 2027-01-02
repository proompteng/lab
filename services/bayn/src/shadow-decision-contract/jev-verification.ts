import { committedTripleRisk } from '../jev/xenon-capital'
import { Result, type Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { OrderSide } from '../execution/contracts'
import { protectionReleaseCommitDeadlineAt } from '../execution/protection-close-basis'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { MarketKind, instrumentMarket } from '../instruments'
import { defaultMinimumShortBidDepthCoverageBps } from '../jev/alpha-gates'
import { JevContractError } from '../jev/contract'
import { jevPlanningTargetWeights, verifiedJevEntryTargetHash } from '../jev/decision'
import {
  entryAblationStrategyIdentity,
  makeEntryAblationPolicy,
  type EntryAblationPolicy,
} from '../jev/entry-ablation-policy'
import { jevEntryPriceAllowances, jevMaximumEntryAskMicros } from '../jev/entry-economics'
import { maximumFundedBuyQuantities, maximumFundedSellQuantities } from '../jev/entry-sizing'
import { JevPurpose, decodeJevPortfolio } from '../jev/portfolio'
import {
  defaultJevProtocolDocument,
  hasShortBidDepthGateProtocol,
  jevBehaviorHashForProtocol,
  sourceJevProtocolDocument,
  matchesQualifyingJevProtocolIdentity,
  type JevProtocol,
  type RetainedVisualJevProtocolSchema,
} from '../jev/protocol'
import {
  isJevProtocolV52OrNewer,
  isJevProtocolV56OrNewer,
  usesSetupPolicyBinding,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
} from '../jev/protocol-features'
import { incumbentXenonPolicyDescriptor } from '../jev/serving-policy'
import {
  hashRecordedEntryFlags,
  servingPolicyHashForCompiledPolicy,
  verifyJevSetupProposalBinding,
} from '../jev/setup-binding'
import { extractSetupBindingFromNumericalState } from '../jev/setup-candidate'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { JevCandidatePlanStatus } from '../jev/batch'
import { fundedExitPlanSetupBinding, isShortExitPlan } from '../strategy/funded-exit-plan'
import { executionRiskParityMode, shortLiquidityGatePolicyForProtocol } from '../jev/v47-equity-policy'
import { IntradaySnapshotPurpose, sameIntradaySource } from '../market-data/intraday/model'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { compareRecords, normalizeQuote } from '../market-data/intraday/verification'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { sameMarketHours } from '../market-hours'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import {
  intradayAlphaStrategyIdentity,
  makeIntradayAlphaPolicy,
  makePureEtfPolicy,
  type IntradayAlphaPolicyMaterial,
} from '../strategy/intraday-alpha/policy'
import {
  makeRepeatedMomentumPolicy,
  repeatedMomentumStrategyIdentity,
  type RepeatedMomentumPolicy,
} from '../strategy/repeated-momentum/policy'
import {
  isIntradayAlphaTarget,
  isProtectedEntryTarget,
  protectedEntryExpiresAtMs,
  protectedEntryShortEligibility,
} from '../strategy/runtime-decision'
import { quoteBoundTargetPlannerInputSchemaVersion } from '../target-planner/index'
import { isSnapshotExecutionMarketDataBinding, reconstructBoundIntradaySnapshot } from './market-data-binding'
import { absoluteMicros } from './position-projection'
import { streamingPricingEvidenceIssues } from './streaming-pricing-verification'
import { executionDecisionPlannerInput, type ExecutionDecisionValidationMaterial } from './types'

export const jevProtocolIdentityMatches = matchesQualifyingJevProtocolIdentity

// Recorded decisions reproduce the parameter document that governed their original admission.
export const recordedJevProtocolIdentityMatches = (
  protocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type,
  strategyProtocolHash: string,
  expectedProtocol?: JevProtocol,
): boolean => {
  const parameters = canonicalHashV1Result(protocol)
  const expected = canonicalHashV1Result(expectedProtocol ?? sourceJevProtocolDocument(protocol))
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success)
    return false
  const identity = makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHashForProtocol(protocol),
    parameterHash: parameters.success,
    parameterSchemaVersion: protocol.schemaVersion,
  })
  return Result.isSuccess(identity) && identity.success === strategyProtocolHash
}

export const ablationProtocolIdentityMatches = (
  policy: Omit<EntryAblationPolicy, 'sharedProtocol' | 'questionPolicyHash'> & {
    readonly sharedProtocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type
    readonly questionPolicyHash: string
  },
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result({ ...sourceJevProtocolDocument(policy.sharedProtocol) })
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success)
    return false
  const identity = entryAblationStrategyIdentity(policy)
  return Result.isSuccess(identity) && identity.success.protocolHash === strategyProtocolHash
}

export const momentumProtocolIdentityMatches = (
  policy: Omit<RepeatedMomentumPolicy, 'sharedProtocol'> & {
    readonly sharedProtocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type
  },
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result({ ...sourceJevProtocolDocument(policy.sharedProtocol) })
  const identity = repeatedMomentumStrategyIdentity(policy)
  return (
    Result.isSuccess(parameters) &&
    Result.isSuccess(expected) &&
    parameters.success === expected.success &&
    Result.isSuccess(identity) &&
    identity.success.protocolHash === strategyProtocolHash
  )
}

export const intradayAlphaProtocolIdentityMatches = (
  policy: IntradayAlphaPolicyMaterial,
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result(defaultJevProtocolDocument)
  const identity = intradayAlphaStrategyIdentity(policy)
  return (
    Result.isSuccess(parameters) &&
    Result.isSuccess(expected) &&
    parameters.success === expected.success &&
    Result.isSuccess(identity) &&
    identity.success.protocolHash === strategyProtocolHash
  )
}

export const jevEntryEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): readonly Schema.FilterIssue[] => {
  const target = document.strategyDecision
  const plannerInput = executionDecisionPlannerInput(document)
  if (!isProtectedEntryTarget(target) || plannerInput === undefined)
    return [
      { path: ['strategyDecision'], issue: 'Jev entry requires its complete inference evidence and planner input' },
    ]
  const issues: Schema.FilterIssue[] = []
  const { observation } = target.evidence
  let pricingSnapshot: StrategyMarketSnapshot | undefined
  if (
    plannerInput.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
    plannerInput.referencePrices.schemaVersion === 'bayn.intraday-snapshot-reference-prices.v1'
  ) {
    const useRiskParity =
      !isIntradayAlphaTarget(target) &&
      usesTimedAlphaFilter(observation.protocol) &&
      target.selectedSymbols.some((symbol) => instrumentMarket(symbol) === MarketKind.Equity)
    const enforceTargetWeightCap = !isIntradayAlphaTarget(target) && isJevProtocolV52OrNewer(observation.protocol)
    const leveragedMaximumWeight =
      !isIntradayAlphaTarget(target) &&
      isJevProtocolV56OrNewer(observation.protocol) &&
      observation.protocol.maximumSymbolWeight > 1
        ? observation.protocol.maximumSymbolWeight
        : undefined
    const expected = maximumFundedBuyQuantities({
      plans: target.exitPolicy.plans,
      askPriceMicros: plannerInput.referencePrices.askPriceMicros,
      targetWeights: jevPlanningTargetWeights(target),
      capitalMicros: observation.portfolio.brokerState.account.equityMicros,
      precision: observation.protocol.executionModel.precision,
      ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
      ...(useRiskParity
        ? {
            sizingMode: executionRiskParityMode(observation.protocol, committedTripleRisk(target)),
            ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
          }
        : {}),
    })
    const actualHash = canonicalHashV1Result(plannerInput.executionTerms.maximumBuyQuantityAtoms)
    const expectedHash = Result.flatMap(expected, canonicalHashV1Result)
    if (Result.isFailure(actualHash) || Result.isFailure(expectedHash) || actualHash.success !== expectedHash.success)
      issues.push({
        path: ['plannerInput', 'executionTerms', 'maximumBuyQuantityAtoms'],
        issue:
          'Jev entry quantity limits must reproduce the recorded capital, selected weights, funded strategy ceiling and instrument precision',
      })
    if (Object.values(target.exitPolicy.plans).some(isShortExitPlan)) {
      const pricingBinding = document.bindings.executionMarketData
      pricingSnapshot =
        pricingBinding !== undefined &&
        document.executionMarketDataRows !== undefined &&
        isSnapshotExecutionMarketDataBinding(pricingBinding)
          ? reconstructBoundIntradaySnapshot(pricingBinding, document.executionMarketDataRows)
          : undefined
      const expectedShortTerms = Result.gen(function* () {
        return {
          maximumSellQuantityAtoms: yield* maximumFundedSellQuantities({
            plans: target.exitPolicy.plans,
            bidPriceMicros: plannerInput.referencePrices.bidPriceMicros,
            bidSize: Object.fromEntries(
              target.selectedSymbols.map((symbol) => [symbol, pricingSnapshot?.latestQuotes[symbol]?.bidSize ?? 0]),
            ),
            targetWeights: jevPlanningTargetWeights(target),
            capitalMicros: observation.portfolio.brokerState.account.equityMicros,
            precision: observation.protocol.executionModel.precision,
            ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
            ...(isIntradayAlphaTarget(target) ? { ignoreDisplayedBidSize: true } : {}),
            ...(hasShortBidDepthGateProtocol(observation.protocol) && !isIntradayAlphaTarget(target)
              ? { minimumBidDepthCoverageBps: defaultMinimumShortBidDepthCoverageBps }
              : {}),
            ...(isJevProtocolV56OrNewer(observation.protocol) && !isIntradayAlphaTarget(target)
              ? { collateralCapitalMicros: observation.portfolio.brokerState.account.buyingPowerMicros }
              : {}),
            ...(usesXenonExecutionParityV2(observation.protocol) && !isIntradayAlphaTarget(target)
              ? (() => {
                  const gate = shortLiquidityGatePolicyForProtocol(observation.protocol)
                  return gate === undefined ? {} : { shortLiquidityGatePolicy: gate }
                })()
              : {}),
            ...(useRiskParity
              ? {
                  sizingMode: executionRiskParityMode(observation.protocol, committedTripleRisk(target)),
                  ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
                }
              : {}),
          }),
          equityShortEntries: protectedEntryShortEligibility(target),
        }
      }).pipe(Result.flatMap(canonicalHashV1Result))
      const actualShortTerms = canonicalHashV1Result({
        maximumSellQuantityAtoms: plannerInput.executionTerms.maximumSellQuantityAtoms,
        equityShortEntries: plannerInput.executionTerms.equityShortEntries ?? {},
      })
      if (
        Result.isFailure(expectedShortTerms) ||
        Result.isFailure(actualShortTerms) ||
        expectedShortTerms.success !== actualShortTerms.success
      )
        issues.push({
          path: ['plannerInput', 'executionTerms'],
          issue: 'short sale quantities and borrow evidence must reproduce the native entry target',
        })
    }
    // The target schema has already verified the complete observation. Its selected symbols use
    // the final quote in canonical source order, so pricing needs no second full-history replay.
    if (target.selectedSymbols.length > 0) {
      const selectedSymbolSet = new Set(target.selectedSymbols)
      const hasVerifiedTarget =
        verifiedJevEntryTargetHash(target, servingPolicy === undefined ? undefined : { servingPolicy }) !== undefined
      const candidateQuoteRows = hasVerifiedTarget
        ? observation.rows.quotes.filter(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              'symbol' in row &&
              typeof (row as { symbol?: unknown }).symbol === 'string' &&
              selectedSymbolSet.has((row as { symbol: string }).symbol),
          )
        : observation.rows.quotes
      const latestQuotesBySymbol = decodeIntradayQuoteRows(candidateQuoteRows).pipe(
        Result.flatMap((rows) => Result.all(rows.map(normalizeQuote))),
        Result.map((quotes) => {
          const latest = new Map<string, (typeof quotes)[number]>()
          for (const quote of quotes) {
            if (!selectedSymbolSet.has(quote.symbol)) continue
            const previous = latest.get(quote.symbol)
            if (previous === undefined || compareRecords(previous, quote) <= 0) {
              latest.set(quote.symbol, quote)
            }
          }
          return latest
        }),
      )
      for (const symbol of target.selectedSymbols) {
        const originalAsk = Result.gen(function* () {
          const quote = (yield* latestQuotesBySymbol).get(symbol)
          if (quote === undefined)
            return yield* Result.fail(
              new JevContractError({ message: 'Selected entry lacks its original verified quote' }),
            )
          return yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
        })
        const pricedAsk = plannerInput.referencePrices.askPriceMicros[symbol]
        if (
          Result.isFailure(originalAsk) ||
          pricedAsk === undefined ||
          (instrumentMarket(symbol) === MarketKind.Crypto &&
            BigInt(pricedAsk) > jevMaximumEntryAskMicros(observation.protocol, symbol, originalAsk.success))
        )
          issues.push({
            path: ['plannerInput', 'referencePrices'],
            issue: 'entry pricing exceeds the inference-bound cost ceiling',
          })
      }
    }
  }
  const maxAllowanceForSymbol = (symbol: string) =>
    isIntradayAlphaTarget(target)
      ? target.policy.entryLimitSlippageBps
      : jevEntryPriceAllowances(observation.protocol, symbol).limitSlippageBps
  if (
    target.selectedSymbols.some(
      (symbol) =>
        (document.entryLimitSlippageBpsBySymbol?.[symbol] ?? document.entryLimitSlippageBps ?? 0) >
        maxAllowanceForSymbol(symbol),
    ) ||
    (document.entryLimitSlippageBpsBySymbol !== undefined &&
      Object.entries(document.entryLimitSlippageBpsBySymbol).some(
        ([symbol, bps]) => !target.selectedSymbols.includes(symbol) || bps > maxAllowanceForSymbol(symbol),
      ))
  )
    issues.push({
      path: [
        document.entryLimitSlippageBpsBySymbol !== undefined
          ? 'entryLimitSlippageBpsBySymbol'
          : 'entryLimitSlippageBps',
      ],
      issue: 'entry limit allowance exceeds the inference-bound cost ceiling',
    })
  const source = document.bindings.decisionMarketData ?? document.bindings.executionMarketData
  const pricing = document.bindings.executionMarketData
  // The target schema has reproduced the observation. Bind its manifest here and verify any retained duplicate
  // rows without reconstructing or copying the same complete source again.
  const sourceManifest = isSnapshotExecutionMarketDataBinding(source)
    ? (({ schemaVersion: _, snapshotSchemaVersion, ...material }) => ({
        ...material,
        schemaVersion: snapshotSchemaVersion,
      }))(source)
    : undefined
  const equal = canonicalJsonEqualV1
  if (
    !(expectedJevProtocol !== undefined
      ? target.schemaVersion === 'bayn.jev-entry-target.v7' &&
        recordedJevProtocolIdentityMatches(
          observation.protocol,
          document.bindings.strategyProtocolHash,
          expectedJevProtocol,
        )
      : target.schemaVersion === 'bayn.repeated-momentum-target.v1'
        ? momentumProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
        : isIntradayAlphaTarget(target)
          ? intradayAlphaProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
          : target.schemaVersion === 'bayn.entry-ablation-target.v1'
            ? ablationProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
            : recordedJevProtocolIdentityMatches(observation.protocol, document.bindings.strategyProtocolHash)) ||
    observation.cycleId !== document.bindings.cycleId ||
    observation.authorityGenerationHash !== document.bindings.authorityGenerationHash ||
    observation.portfolio.brokerState.account.accountId !== document.bindings.accountId ||
    observation.portfolio.purpose !== 'ENTRY' ||
    observation.observedAt > target.decidedAt ||
    target.decidedAt > document.createdAt ||
    Date.parse(document.createdAt) >= protectedEntryExpiresAtMs(target)
  )
    issues.push({
      path: ['strategyDecision', 'evidence'],
      issue:
        'Jev entry must bind this cycle, account, generation, source-controlled protocol and unexpired complete inference batch',
    })
  if (
    sourceManifest === undefined ||
    !equal(sourceManifest, observation.manifest) ||
    (document.decisionMarketDataRows !== undefined && !equal(document.decisionMarketDataRows, observation.rows)) ||
    source?.snapshotId !== document.bindings.snapshotId ||
    source.contentHash !== document.bindings.snapshotContentHash ||
    source.observedAt !== document.bindings.snapshotFinalizedAt
  )
    issues.push({
      path: ['decisionMarketDataRows'],
      issue: 'Jev source rows and snapshot must exactly match the recorded observation',
    })
  const validEntryBook =
    plannerInput.executionTerms.executionPurpose === 'disjoint-entry'
      ? (isIntradayAlphaTarget(target) ||
          (target.schemaVersion === 'bayn.jev-entry-target.v7' && observation.protocol.maximumPositions > 1)) &&
        observation.portfolio.purpose === JevPurpose.Entry &&
        observation.portfolio.concurrentDisjointPositions === true &&
        Result.isSuccess(
          decodeJevPortfolio({
            purpose: JevPurpose.Entry,
            concurrentDisjointPositions: true,
            brokerState: plannerInput.brokerState,
          }),
        )
      : plannerInput.brokerState.positions.every((position) => BigInt(position.quantityAtoms) === 0n)
  if (
    !validEntryBook ||
    plannerInput.brokerState.reconciliation.reconciledAt <
      observation.portfolio.brokerState.reconciliation.reconciledAt ||
    !equal(plannerInput.targetWeights, jevPlanningTargetWeights(target)) ||
    document.targetPlan.intentTargets.some((intent) => {
      const plan = target.exitPolicy.plans[intent.symbol]
      return plan === undefined || intent.side !== (isShortExitPlan(plan) ? OrderSide.Sell : OrderSide.Buy)
    })
  )
    issues.push({
      path: ['plannerInput'],
      issue: 'Jev entry requires fresh flat or authorized disjoint reconciliation and the exact strategy weights',
    })
  if (
    !isSnapshotExecutionMarketDataBinding(source) ||
    !isSnapshotExecutionMarketDataBinding(pricing) ||
    !sameIntradaySource(source, pricing) ||
    document.executionSession === undefined ||
    !sameMarketHours(source.calendar, document.executionSession.calendar) ||
    !sameMarketHours(pricing.calendar, source.calendar) ||
    source.sessionDate !== target.sessionDate ||
    pricing.sessionDate !== target.sessionDate ||
    target.sessionDate !== document.executionSession.executionSession.date ||
    pricing.observedAt > document.createdAt ||
    (document.bindings.decisionMarketData === undefined
      ? document.targetPlan.intentTargets.length > 0
      : pricing.purpose !== IntradaySnapshotPurpose.EntryPricing || pricing.observedAt < target.decidedAt)
  )
    issues.push({
      path: ['bindings'],
      issue: 'Jev execution requires fresh quote pricing from the same verified market source and session',
    })
  if (usesSetupPolicyBinding(observation.protocol)) {
    if (target.schemaVersion !== 'bayn.jev-entry-target.v7') {
      issues.push({
        path: ['strategyDecision', 'schemaVersion'],
        issue: 'setup-policy-bound protocol requires a native Jev entry target',
      })
    } else {
      const activePolicy = servingPolicy ?? incumbentXenonPolicyDescriptor
      const expectedServingPolicyHash = servingPolicyHashForCompiledPolicy(activePolicy)
      const batchPlan = target.evidence.batchPlan
      const expectedProtocolHash = canonicalHashV1Result(observation.protocol)
      const expectedFlagsHash = hashRecordedEntryFlags(batchPlan.featureFlags)
      if (batchPlan.setupPolicyHash !== expectedServingPolicyHash) {
        issues.push({
          path: ['strategyDecision', 'evidence', 'batchPlan', 'setupPolicyHash'],
          issue: 'batch plan setupPolicyHash must match the active serving policy',
        })
      }
      for (const [symbol, plan] of Object.entries(target.exitPolicy.plans)) {
        const candidate = batchPlan.candidates.find(
          (entry) => entry.status === JevCandidatePlanStatus.Requested && entry.symbol === symbol,
        )
        const requestBinding =
          candidate?.status === JevCandidatePlanStatus.Requested
            ? extractSetupBindingFromNumericalState(candidate.request.request.numericalState)
            : undefined
        const planBinding = fundedExitPlanSetupBinding(plan)
        const verified =
          candidate?.status === JevCandidatePlanStatus.Requested && Result.isSuccess(expectedProtocolHash)
            ? verifyJevSetupProposalBinding(
                requestBinding,
                {
                  servingPolicyHash: expectedServingPolicyHash,
                  protocolHash: expectedProtocolHash.success,
                  authorityGenerationHash: document.bindings.authorityGenerationHash,
                  observationHash: batchPlan.observationHash,
                  availableAt: batchPlan.observedAt,
                  expiresAt: batchPlan.expiresAt,
                  recordedFlagsHash: expectedFlagsHash,
                  symbol,
                  requestId: null,
                  batchId: null,
                },
                activePolicy,
              ).pipe(
                Result.flatMap((verifiedRequestBinding) =>
                  verifyJevSetupProposalBinding(
                    planBinding,
                    {
                      servingPolicyHash: expectedServingPolicyHash,
                      protocolHash: expectedProtocolHash.success,
                      authorityGenerationHash: document.bindings.authorityGenerationHash,
                      observationHash: batchPlan.observationHash,
                      availableAt: batchPlan.observedAt,
                      expiresAt: batchPlan.expiresAt,
                      proposalHash: verifiedRequestBinding.proposalHash,
                      companionSetHash: verifiedRequestBinding.companionSetHash,
                      questionSetHash: verifiedRequestBinding.questionSetHash,
                      recordedFlagsHash: expectedFlagsHash,
                      symbol,
                      side: verifiedRequestBinding.side,
                      groupTag: verifiedRequestBinding.groupTag,
                      requestId: candidate.request.requestId,
                      batchId: batchPlan.batchId,
                    },
                    activePolicy,
                  ),
                ),
              )
            : Result.fail(new JevContractError({ message: 'missing sealed candidate request for setupBinding' }))
        if (Result.isFailure(verified)) {
          issues.push({
            path: ['strategyDecision', 'exitPolicy', 'plans', symbol, 'setupBinding'],
            issue: 'funded exit plan setupBinding must exactly match its sealed batch request and active generation',
          })
        }
      }
    }
  } else {
    for (const [symbol, plan] of Object.entries(target.exitPolicy.plans)) {
      if (fundedExitPlanSetupBinding(plan) !== undefined) {
        issues.push({
          path: ['strategyDecision', 'exitPolicy', 'plans', symbol, 'setupBinding'],
          issue: 'legacy protocol exit plan must not carry a setupBinding',
        })
      }
    }
  }
  issues.push(...streamingPricingEvidenceIssues(document, pricingSnapshot))
  return issues
}

export const jevExitEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
): readonly Schema.FilterIssue[] => {
  const target = document.strategyDecision
  if (target?.schemaVersion !== 'bayn.jev-exit-target.v5') return []
  const evidence = target.evidence
  const input = executionDecisionPlannerInput(document)
  const exitSymbol = target.symbols[0]
  const position =
    exitSymbol === undefined
      ? undefined
      : evidence.portfolio.brokerState.positions.find(
          ({ symbol, quantityAtoms }) => symbol === exitSymbol && BigInt(quantityAtoms) !== 0n,
        )
  const priorPositionsBySymbol = new Map(
    evidence.portfolio.brokerState.positions
      .filter(({ quantityAtoms }) => BigInt(quantityAtoms) !== 0n)
      .map((held) => [held.symbol, held] as const),
  )
  const protectionClose = input?.protectionClose
  const commitDeadlineAt =
    protectionClose === undefined
      ? target.commitDeadlineAt
      : protectionReleaseCommitDeadlineAt(target, protectionClose.checkedAt)
  if (
    input === undefined ||
    position === undefined ||
    evidence.portfolio.purpose !== 'MANAGE' ||
    !(expectedJevProtocol !== undefined
      ? recordedJevProtocolIdentityMatches(
          evidence.protocol,
          document.bindings.strategyProtocolHash,
          expectedJevProtocol,
        )
      : recordedJevProtocolIdentityMatches(evidence.protocol, document.bindings.strategyProtocolHash) ||
        ablationProtocolIdentityMatches(
          makeEntryAblationPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        momentumProtocolIdentityMatches(
          makeRepeatedMomentumPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        intradayAlphaProtocolIdentityMatches(
          makeIntradayAlphaPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        intradayAlphaProtocolIdentityMatches(
          makePureEtfPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        )) ||
    target.cycleId !== document.bindings.cycleId ||
    target.sessionDate !== document.executionSession?.executionSession.date ||
    evidence.portfolio.brokerState.account.accountId !== document.bindings.accountId ||
    document.createdAt < target.observedAt ||
    (protectionClose !== undefined &&
      (protectionClose.checkedAt < target.observedAt || document.createdAt < protectionClose.checkedAt)) ||
    (document.replanGenerationHash === undefined &&
      (commitDeadlineAt === undefined || document.createdAt >= commitDeadlineAt)) ||
    input.brokerState.reconciliation.reconciledAt < evidence.portfolio.brokerState.reconciliation.reconciledAt ||
    input.brokerState.positions.some((held) => {
      if (BigInt(held.quantityAtoms) === 0n) return false
      const prior = priorPositionsBySymbol.get(held.symbol)
      return (
        prior === undefined ||
        BigInt(held.quantityAtoms) < 0n !== BigInt(prior.quantityAtoms) < 0n ||
        absoluteMicros(BigInt(held.quantityAtoms)) > absoluteMicros(BigInt(prior.quantityAtoms))
      )
    }) ||
    Object.values(input.targetWeights).some((weight) => weight !== 0) ||
    document.targetPlan.intentTargets.some(
      (intent) =>
        intent.side !== (BigInt(position.quantityAtoms) < 0n ? OrderSide.Buy : OrderSide.Sell) ||
        intent.symbol !== position.symbol,
    )
  )
    return [
      {
        path: ['strategyDecision', 'evidence'],
        issue:
          'Jev exit must bind this account, native protocol, cycle, session and decreasing held position; its initial close must commit before evidence expiry',
      },
    ]
  return []
}
