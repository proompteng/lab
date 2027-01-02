import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { AccountStatus } from '../execution/contracts'
import { makeV7PaperExecutionRiskPolicy, makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../jev/observation'
import { JevObservationSchema } from '../jev/observation-contract'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV61Document,
} from '../jev/protocol'
import { resolveXenonV59LiveSignalOptions, xenonV59RequestFromObservation } from '../jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../jev/v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import { conservativeXenonEntryEconomics } from '../jev/xenon-economics'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from '../jev/xenon-signals'
import { regularEquitySessions } from '../market-hours'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { v8PaperLimits } from '../risk/paper-limits'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { costAttributionRule } from './cost-attribution'
import {
  ExclusionDisposition,
  type ComparisonArmRegistration,
  type PolicyComparisonRegistration,
} from './policy-comparison'
import { runPolicyComparisonReplay, type PolicyComparisonReplayInput } from './policy-comparison-replay'
import { exactStrategyPolicyMaterial, makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const OBSERVED_FLAGS = Object.freeze({
  xenonTripleRisk: false,
  xenonObservedRanking: true,
})

const EQUITY_MICROS = '100000000000'
const BP_MICROS = '200000000000'

const makeCalendarForDates = (dates: readonly `${number}-${number}-${number}`[]) =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        dates.map((date) => ({
          date,
          open: '09:30',
          close: '16:00',
          session_open: '0400',
          session_close: '2000',
        })),
        { start: dates[0]!, end: dates.at(-1)! },
      ),
    ),
  )

const buildArmReg = (
  armId: 'CONTROL' | 'TREATMENT',
  role: JevResearchPolicy,
  accountId: string,
  protocol:
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
    | typeof candidateJevProtocolV61Document,
  incumbentServingDigest?: string,
): ComparisonArmRegistration => {
  const binding = Result.getOrThrow(
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
  )
  const material = Result.getOrThrow(exactStrategyPolicyMaterial(binding))
  const riskPolicy = Result.getOrThrow(
    protocol.schemaVersion === 'bayn.jev.protocol.v59'
      ? makeV7PaperExecutionRiskPolicy(accountId, protocol.universe)
      : makeV8PaperExecutionRiskPolicy(accountId, protocol.universe),
  )
  const baseRateCard = replayRateCardFixture(
    {
      jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
      chart: null,
    },
    protocol.model,
  )
  const inferenceRateCard = {
    ...baseRateCard,
    rates: baseRateCard.rates.map((rate) => ({
      ...rate,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveUntil: '2028-01-01T00:00:00.000Z',
    })),
  }
  return {
    armId,
    role,
    strategyBinding: binding,
    policyMaterialHashes: {
      strategyHash: material.strategyHash,
      parametersHash: material.parametersHash,
      protocolHash: material.protocolHash,
      promptsHash: material.promptsHash,
      continuationAndExitsHash: material.continuationAndExitsHash,
      executionModelHash: material.executionModelHash,
    },
    build: {
      sourceRevision: '5a79839a327a63343a62400f7370aef38779fbfe',
      imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      strategyBehaviorHash: binding.strategy.behaviorHash,
      strategyParameterHash: binding.strategy.parameterHash,
    },
    frozenModel: protocol.model,
    accountId,
    accountBindingHash: hash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
    authorityGenerationHash: hash({ authority: armId, accountId }),
    riskPolicy,
    riskPolicyHash: hash(riskPolicy),
    inferenceRateCard,
    costAllocationRuleHash: hash(costAttributionRule),
    ...(incumbentServingDigest === undefined ? {} : { incumbentServingDigest }),
  }
}

const makeOperatingCosts = (
  accountBindingHash: string,
  sessionDate: `${number}-${number}-${number}`,
  asOf: string,
  sourceHash: string,
) => ({
  schemaVersion: 'bayn.operating-cost-evidence.v1' as const,
  accountBindingHash,
  sessionDate,
  asOf,
  currency: 'USD' as const,
  trading: null,
  coverage: [
    { category: OperatingCostCategory.Inference, status: OperatingCostCoverage.Complete, sourceHash },
    { category: OperatingCostCategory.Data, status: OperatingCostCoverage.Complete, sourceHash },
    { category: OperatingCostCategory.Infrastructure, status: OperatingCostCoverage.Complete, sourceHash },
    { category: OperatingCostCategory.Research, status: OperatingCostCoverage.Complete, sourceHash },
  ],
  consumption: [],
  prepaidFunding: [],
})

const makeRollingObservation = (options: {
  readonly sessionDate: `${number}-${number}-${number}`
  readonly minute: number
  readonly observedAtOffsetMs?: number
  readonly protocol:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
    | typeof candidateJevProtocolV61Document
  readonly retFor: (symbol: string) => number
  readonly quoteOverride?: (
    quotes: ReturnType<typeof makeIntradayMomentumTestSnapshot>['quotes'],
    openMs: number,
    observedAt: string,
  ) => ReturnType<typeof makeIntradayMomentumTestSnapshot>['quotes']
}) => {
  const { sessionDate, minute, protocol, retFor, quoteOverride } = options
  const baseReq = streamingFixtureRequest()
  const calendar = makeCalendarForDates([sessionDate])
  const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(regularSession.openAt)
  const origin = originatingXenonDecisionMinute(minute, 2, protocol) ?? minute
  const startMin = Math.max(0, origin - 30)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + (options.observedAtOffsetMs ?? 1_000)).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros: EQUITY_MICROS,
      cashMicros: EQUITY_MICROS,
      buyingPowerMicros: BP_MICROS,
      observedAt,
    },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      entryRiskBudget: {
        sessionDrawdown: {
          highWaterEquityMicros: EQUITY_MICROS,
          maxDrawdownBpsFloor: 0,
          priorDenial: false,
        },
        dayStartEquityMicros: EQUITY_MICROS,
        peakEquityMicros: EQUITY_MICROS,
        maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
        maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
        lastEquityMicros: EQUITY_MICROS,
      },
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )
  const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocol)
  const query = {
    ...baseQuery,
    calendar,
    sessionDate,
    rangeStartAt: regularSession.openAt,
    rangeEndAt: new Date(openMs + (minute + 1) * 60_000).toISOString(),
  }
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const closeAt = (symbol: string, barMinute: number): number => {
    const basePx = 100
    const retBps = retFor(symbol)
    if (barMinute <= startMin) return basePx
    const frac = Math.min(1, Math.max(0, (barMinute - startMin) / Math.max(1, origin - startMin)))
    const symIdx = query.candidateSymbols.indexOf(symbol)
    const step = barMinute - startMin
    const pulse = retBps !== 0 && symIdx >= 0 && step === 1 + symIdx && barMinute < origin ? basePx * 0.0005 : 0
    return Number((basePx * (1 + (retBps * frac) / 10_000) + pulse).toFixed(4))
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = closeAt(bar.symbol, barMinute)
    const openPx = Number((close * 0.9999).toFixed(4))
    return {
      ...bar,
      open: openPx,
      close,
      high: Number((Math.max(openPx, close) * 1.0005).toFixed(4)),
      low: Number((Math.min(openPx, close) * 0.9995).toFixed(4)),
      vwap: close,
      volume: 50_000,
    }
  })
  const baseRawQuotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, origin)
    return {
      ...quote,
      bidPrice: Number((close - 0.01).toFixed(2)),
      askPrice: Number((close + 0.01).toFixed(2)),
      bidSize: 5_000,
      askSize: 5_000,
    }
  })
  const rawQuotes = quoteOverride === undefined ? baseRawQuotes : quoteOverride(baseRawQuotes, openMs, observedAt)
  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: closeAt(trade.symbol, origin),
  }))

  // Align baseReq check to satisfy unused import lint if needed.
  expect(baseReq.calendar.sessions.length).toBeGreaterThan(0)
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory: baseSession.xenonHistory,
      equityShortEligibility: baseSession.equityShortEligibility,
    }),
  )
  return { observation, owned: Result.getOrThrow(ownJevObservation(observation.payload)), observedAt, openMs }
}

const makeAdmittedResponse = () => {
  // Build a minimal V59 response shape compatible with evaluateV59XenonJevFilter.
  const scoreProbs = { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 }
  return {
    model: candidateJevProtocolV60Document.model,
    answers: {
      xenon_chart_structure_identifiable: { type: 'noul' as const, noul: 0.95 },
      xenon_tape_regime: {
        type: 'choice' as const,
        choice: 'orderly_directional',
        confidence: 0.9,
        probabilities: {
          orderly_directional: 0.8,
          tight_compression: 0.12,
          erratic_whipsaw: 0.05,
          climactic_exhaustion: 0.03,
        },
      },
      xenon_vwap_context_identifiable: { type: 'noul' as const, noul: 0.92 },
      xenon_vwap_posture: {
        type: 'choice' as const,
        choice: 'aligned_favorable',
        confidence: 0.88,
        probabilities: {
          aligned_favorable: 0.78,
          aligned_adverse: 0.04,
          pinned_neutral: 0.14,
          slicing_whipsaw: 0.04,
        },
      },
      xenon_catalyst_confirmed: { type: 'noul' as const, noul: 0.9 },
      xenon_favorable_excursion_likely: { type: 'noul' as const, noul: 0.9 },
      xenon_exhaustion_chase_flag: { type: 'noul' as const, noul: 0.04 },
      xenon_adverse_reversal_flag: { type: 'noul' as const, noul: 0.04 },
      xenon_broken_tape_flag: { type: 'noul' as const, noul: 0.03 },
      xenon_directional_conviction: {
        type: 'score' as const,
        score: 3.64,
        confidence: 0.9,
        probabilities: scoreProbs,
      },
      xenon_corridor_clarity: {
        type: 'score' as const,
        score: 3.64,
        confidence: 0.9,
        probabilities: scoreProbs,
      },
      xenon_tape_quality: {
        type: 'score' as const,
        score: 3.64,
        confidence: 0.9,
        probabilities: scoreProbs,
      },
    },
    usage: { input_tokens: 1_000, output_tokens: 50 },
  }
}

const makeVetoResponse = () => {
  const base = makeAdmittedResponse()
  return {
    ...base,
    answers: {
      ...base.answers,
      xenon_broken_tape_flag: { type: 'noul' as const, noul: 0.96 },
    },
  }
}

let cliDir: string | undefined
let cliPath: Promise<string> | undefined
const getCliPath = () => {
  cliPath ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-policy-replay-cli-'))
    cliDir = dir
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      format: 'esm',
      outdir: dir,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'CLI build failed')
    return join(dir, 'assessment.mjs')
  })()
  return cliPath
}

afterAll(async () => {
  if (cliDir !== undefined) await rm(cliDir, { recursive: true, force: true })
})

describe('rolling slot alternative wired into Xenon planning', () => {
  test('replaces lowest-priority unpinned core leg, preserves no-alternative unchanged, and blocks serving account', () => {
    const withAlt = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    const opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(withAlt.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const controlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(withAlt.owned.verified, { ...opts, featureFlags: OBSERVED_FLAGS }),
    )
    expect(controlPlan.rollingSlotSelection).toBeUndefined()
    const controlCoreSymbols = controlPlan.featureContexts
      .filter((ctx) => ctx.order.tag !== 'P2_MID_ETF')
      .map((ctx) => ctx.order.symbol)
    expect(controlCoreSymbols.length).toBe(2)

    const treatmentPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(withAlt.owned.verified, {
        ...opts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: 'paper-control-01',
          researchAccountId: 'paper-treatment-01',
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: 3,
        },
      }),
    )
    expect(treatmentPlan.rollingSlotSelection?.status).toBe('REPLACED_SLOT')
    expect(treatmentPlan.rollingSlotSelection?.reason).toBe('LOWEST_PRIORITY_UNPINNED_REPLACED')
    expect(treatmentPlan.featureContexts.length).toBe(controlPlan.featureContexts.length)
    const treatmentSymbols = treatmentPlan.featureContexts.map((ctx) => ctx.order.symbol)
    expect(treatmentSymbols).not.toEqual(controlPlan.featureContexts.map((ctx) => ctx.order.symbol))
    expect(treatmentSymbols).toContain(treatmentPlan.rollingSlotSelection!.alternativeLeg!.symbol)
    expect(treatmentSymbols).not.toContain(treatmentPlan.rollingSlotSelection!.replacedLeg!.symbol)

    // No valid same-cluster alternative => UNCHANGED / NO_VALID_ALTERNATIVE.
    const noAlt = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    const noAltOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(noAlt.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const noAltPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(noAlt.owned.verified, {
        ...noAltOpts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: 'paper-control-01',
          researchAccountId: 'paper-treatment-01',
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: 3,
        },
      }),
    )
    expect(noAltPlan.rollingSlotSelection?.status).toBe('UNCHANGED')
    expect(noAltPlan.rollingSlotSelection?.reason).toBe('NO_VALID_ALTERNATIVE')

    // Research submitting to serving account fails closed.
    const sameAccount = evaluateXenonPlanWithFullBasket(withAlt.owned.verified, {
      ...opts,
      featureFlags: OBSERVED_FLAGS,
      rollingSlotAlternative: {
        servingAccountId: 'paper-control-01',
        researchAccountId: 'paper-control-01',
        questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
        maxPaidRequestsPerOpportunity: 3,
      },
    })
    expect(Result.isFailure(sameAccount)).toBe(true)
  })
})

describe('policy comparison runnable replay and public CLI', () => {
  const createReplayFixture = () => {
    const dates = ['2026-12-29', '2026-12-30'] as const
    const servingDigest = sha256('serving-incumbent-digest-v1')
    const control = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-control-01',
      candidateJevProtocolV60Document,
      servingDigest,
    )
    const treatment = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-treatment-01',
      candidateJevProtocolV60Document,
    )

    const artifacts = new Map<string, Uint8Array>()
    const retain = (label: string) => {
      const digest = sha256(label)
      artifacts.set(digest, new TextEncoder().encode(label))
      return digest
    }
    const minUsefulSourceHash = retain('min-useful-replay-source')
    const supportSourceHash = retain('support-replay-source')
    const costCoverageHash = retain('cost-replay-coverage')

    const registration: PolicyComparisonRegistration = {
      schemaVersion: 'bayn.jev-policy-comparison-registration.v1',
      experimentKind: 'SELECTION_ALTERNATIVE',
      registeredAt: '2026-12-28T12:00:00.000Z',
      attemptIndex: 1,
      registeredClaimCount: 2,
      calendar: makeCalendarForDates(dates),
      informationCutoffRule: 'DECISION_OBSERVED_AT_NO_LOOKAHEAD',
      primaryOutcome: 'PAIRED_NET_PROFIT_PER_REGISTERED_SESSION_AFTER_COSTS',
      treatment: {
        singleFactorScope: 'SELECTION',
        changedField: 'selector.lowestUnpinnedSlot',
        controlValue: 'baseline',
        treatmentValue: 'nextEligibleSameClusterSameSide',
        description: 'Replace only the lowest-priority unpinned rolling core leg with the next eligible peer',
      },
      arms: { control, treatment },
      costAllocationPlans: [],
      comparisonRule: {
        maxPaidRequestsPerOpportunity: 3,
        minimumUsefulNetImprovementPerSessionMicros: '1000',
        minimumUsefulSourceHash: minUsefulSourceHash,
        stoppingRule: {
          kind: 'FIXED_REGISTERED_CALENDAR_NO_INTERIM_STOP',
          minimumRegisteredSessions: 2,
          maximumBudgetMicros: '500000000',
        },
        statisticalPlan: {
          method: 'CONDITIONAL_HOEFFDING_V1',
          meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS',
          supports: [
            {
              policy: 'CONTROL',
              lowerMicros: '-5000000000',
              upperMicros: '5000000000',
              sourceHash: supportSourceHash,
              assumption: 'Bounded synthetic control session PnL',
            },
            {
              policy: 'TREATMENT',
              lowerMicros: '-5000000000',
              upperMicros: '5000000000',
              sourceHash: supportSourceHash,
              assumption: 'Bounded synthetic treatment session PnL',
            },
          ],
        },
      },
    }
    const registrationHash = hash(registration)
    const asOf = '2026-12-30T23:00:00.000Z'

    // Session 1, Window 1: valid same-cluster alternative exists (slot replaced + trade).
    const s1w1 = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    // Session 1, Window 2: no valid alternative exists in the lowest-priority cluster.
    const s1w2 = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    // Session 2, Window 1: flat market => NO_XENON_PROPOSAL (zero trades).
    const s2NoSignal = makeRollingObservation({
      sessionDate: '2026-12-30',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
    })
    // Session 2, Window 2: eligible rolling window but Jev vetoes every leg => zero trades with paid cost.
    const s2Veto = makeRollingObservation({
      sessionDate: '2026-12-30',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
    })

    // Discover actual planned legs for retained responses using makeV59Response compatibility.
    const admit = makeAdmittedResponse()
    const veto = makeVetoResponse()
    const exitPricesS1: Record<string, string> = Object.fromEntries(
      candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, sym === 'AMD' ? '103000000' : '101500000']),
    )
    const collectResponses = (
      arm: ComparisonArmRegistration,
      sessionDate: `${number}-${number}-${number}`,
      opportunityKey: string,
      obs: ReturnType<typeof makeRollingObservation>,
      response: typeof admit,
      withSelector: boolean,
    ) => {
      const opts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(obs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
      )
      const planned = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(obs.owned.verified, {
          ...opts,
          featureFlags: OBSERVED_FLAGS,
          ...(withSelector
            ? {
                rollingSlotAlternative: {
                  servingAccountId: control.accountId,
                  researchAccountId: arm.accountId,
                  questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
                  maxPaidRequestsPerOpportunity: 3,
                },
              }
            : {}),
        }),
      )
      return planned.featureContexts.map((ctx) => ({
        armId: arm.armId,
        sessionDate,
        opportunityKey,
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: arm.policyMaterialHashes.protocolHash,
        response: response ?? makeV59Response({} as never),
        startedAt: obs.observedAt,
        paid: true,
      }))
    }

    const retainedResponses = [
      ...collectResponses(control, '2026-12-29', 'opp-180', s1w1, admit, false),
      ...collectResponses(treatment, '2026-12-29', 'opp-180', s1w1, admit, true),
      ...collectResponses(control, '2026-12-29', 'opp-210', s1w2, admit, false),
      ...collectResponses(treatment, '2026-12-29', 'opp-210', s1w2, admit, true),
      ...collectResponses(control, '2026-12-30', 'opp-210', s2Veto, veto, false),
      ...collectResponses(treatment, '2026-12-30', 'opp-210', s2Veto, veto, true),
    ]

    const decodeObs = (obs: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(obs.observation.payload)))

    const replayInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration,
      asOf,
      openingCashMicros: EQUITY_MICROS,
      feeMultiplierPpm: 1_000_000,
      slippageBps: 0,
      incumbentServingDigestAfter: servingDigest,
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'opp-180',
              observation: decodeObs(s1w1),
              exitPricesMicros: exitPricesS1,
              exitAt: '2026-12-29T17:55:00.000Z',
            },
            {
              opportunityKey: 'opp-210',
              observation: decodeObs(s1w2),
              exitPricesMicros: exitPricesS1,
              exitAt: '2026-12-29T19:00:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(control.accountBindingHash, '2026-12-29', asOf, costCoverageHash),
            treatment: makeOperatingCosts(treatment.accountBindingHash, '2026-12-29', asOf, costCoverageHash),
          },
        },
        {
          sessionDate: '2026-12-30',
          checkpoints: [
            {
              opportunityKey: 'opp-180',
              observation: decodeObs(s2NoSignal),
              exitPricesMicros: {},
              exitAt: '2026-12-30T18:30:00.000Z',
            },
            {
              opportunityKey: 'opp-210',
              observation: decodeObs(s2Veto),
              exitPricesMicros: {},
              exitAt: '2026-12-30T19:00:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(control.accountBindingHash, '2026-12-30', asOf, costCoverageHash),
            treatment: makeOperatingCosts(treatment.accountBindingHash, '2026-12-30', asOf, costCoverageHash),
          },
        },
      ],
      retainedResponses,
    }

    return { registration, registrationHash, replayInput, artifacts }
  }

  let cachedReplayFixture: ReturnType<typeof createReplayFixture> | undefined
  const buildReplayFixture = () => {
    cachedReplayFixture ??= createReplayFixture()
    return {
      ...cachedReplayFixture,
      artifacts: new Map(cachedReplayFixture.artifacts),
    }
  }

  const singleWindowInput = (
    base: ReturnType<typeof buildReplayFixture>,
    options?: {
      readonly extraCheckpoints?: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][]
      readonly exitAt?: string
      readonly controlOnly?: boolean
      readonly patchControl?: (
        entry: PolicyComparisonReplayInput['retainedResponses'][number],
      ) => PolicyComparisonReplayInput['retainedResponses'][number]
    },
  ): PolicyComparisonReplayInput => {
    const cp0 = base.replayInput.sessions[0]!.checkpoints[0]!
    return {
      ...base.replayInput,
      sessions: [
        {
          ...base.replayInput.sessions[0]!,
          checkpoints: [
            options?.exitAt === undefined ? cp0 : { ...cp0, exitAt: options.exitAt },
            ...(options?.extraCheckpoints ?? []),
          ],
        },
        {
          ...base.replayInput.sessions[1]!,
          checkpoints: [],
        },
      ],
      retainedResponses: base.replayInput.retainedResponses
        .filter(
          (entry) =>
            entry.sessionDate === '2026-12-29' &&
            entry.opportunityKey === 'opp-180' &&
            (options?.controlOnly !== true || entry.armId === 'CONTROL'),
        )
        .map((entry) =>
          entry.armId === 'CONTROL' && options?.patchControl !== undefined ? options.patchControl(entry) : entry,
        ),
    }
  }

  test('executes isolated replay through compiled --system-compare-policies CLI with deterministic reportHash', async () => {
    const f = buildReplayFixture()
    const direct = Result.getOrThrow(runPolicyComparisonReplay(f.replayInput, f.registrationHash, f.artifacts))
    expect(direct.scope).toBe('RESEARCH_ONLY')
    expect(direct.arms.treatment.sessions[0]?.selectionFunnel.alternativeExistsCount).toBe(1)
    expect(direct.arms.treatment.sessions[0]?.selectionFunnel.displacedCount).toBe(1)
    expect(direct.arms.treatment.sessions[0]?.selectionFunnel.unchangedWindowCount).toBe(1)
    expect(direct.arms.treatment.sessions[0]?.executionCount).toBeGreaterThan(0)
    expect(direct.arms.control.sessions[1]?.zeroTradeSession).toBe(true)
    expect(direct.arms.treatment.sessions[1]?.zeroTradeSession).toBe(true)
    expect(direct.arms.treatment.sessions[1]?.executionCount).toBe(0)
    expect(
      direct.arms.treatment.exclusionBreakdown.byDisposition[ExclusionDisposition.NoXenonProposal].checkCount,
    ).toBeGreaterThan(0)
    expect(direct.requestDiffSummary.observedRequestDiffCount).toBeGreaterThan(0)
    expect(direct.studySplit.firstDivergenceAt).not.toBeNull()
    expect(direct.studySplit.sharedAccountSimulation).toBe(false)
    expect(direct.arms.control.totalNetProfitMicros).not.toBe(direct.arms.treatment.totalNetProfitMicros)

    const dir = await mkdtemp(join(tmpdir(), 'bayn-policy-replay-packet-'))
    try {
      const artifactEntries: { sha256: string; path: string }[] = []
      for (const [digest, bytes] of f.artifacts.entries()) {
        const name = `${digest}.txt`
        await writeFile(join(dir, name), bytes)
        artifactEntries.push({ sha256: digest, path: name })
      }
      const packetPath = join(dir, 'packet.json')
      const packetText = JSON.stringify({ payload: f.replayInput, artifacts: artifactEntries })
      await writeFile(packetPath, packetText)
      const packetSha = sha256(packetText)
      await symlink(join(import.meta.dir, '../../node_modules'), join(dir, 'node_modules'), 'dir')
      const cli = join(dir, 'assessment.mjs')
      await copyFile(await getCliPath(), cli)

      const runCli = () =>
        JSON.parse(
          execFileSync(
            'node',
            [
              cli,
              '--system-compare-policies',
              packetPath,
              '--registration-sha256',
              f.registrationHash,
              '--packet-sha256',
              packetSha,
            ],
            { encoding: 'utf8' },
          ),
        ) as typeof direct

      const first = runCli()
      const second = runCli()
      expect(first.reportHash).toBe(second.reportHash)
      expect(first.arms.treatment.sessions[0]?.selectionFunnel.displacedCount).toBe(1)
      expect(first.arms.treatment.sessions[0]?.selectionFunnel.unchangedWindowCount).toBe(1)
      expect(first.arms.treatment.sessions[1]?.zeroTradeSession).toBe(true)

      // Tampered registration hash fails closed with non-zero exit code.
      expect(() =>
        execFileSync(
          'node',
          [
            cli,
            '--system-compare-policies',
            packetPath,
            '--registration-sha256',
            sha256('tampered-registration'),
            '--packet-sha256',
            packetSha,
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      ).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('missing retained response stays INCONCLUSIVE and wrong-arm retained response fails closed', () => {
    const f = buildReplayFixture()
    const missing = {
      ...f.replayInput,
      retainedResponses: f.replayInput.retainedResponses.slice(1),
    }
    const missingReport = Result.getOrThrow(runPolicyComparisonReplay(missing, f.registrationHash, f.artifacts))
    expect(missingReport.verdict).toBe('INCONCLUSIVE')
    expect(missingReport.incompleteReasons.some((r) => r.code === 'MISSING_RECEIPT')).toBe(true)

    const wrongArm = {
      ...f.replayInput,
      retainedResponses: f.replayInput.retainedResponses.map((entry, idx) =>
        idx === 0 ? { ...entry, protocolHash: sha256('wrong-arm-protocol') } : entry,
      ),
    }
    expect(Result.isFailure(runPolicyComparisonReplay(wrongArm, f.registrationHash, f.artifacts))).toBe(true)
  }, 30_000)

  test('chronological overlapping checkpoints, unsorted invariance, isolated holdings, delayed fees, input rejections, and performance', () => {
    const base = buildReplayFixture()

    // 1. Unsorted checkpoint order produces an identical reportHash.
    const reversedCheckpoints = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session) => ({
        ...session,
        checkpoints: [...session.checkpoints].toReversed(),
      })),
    }
    const orderedReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )
    const reversedReport = Result.getOrThrow(
      runPolicyComparisonReplay(reversedCheckpoints, base.registrationHash, base.artifacts),
    )
    expect(reversedReport.reportHash).toBe(orderedReport.reportHash)

    // 2. Overlapping checkpoints keep cp1 open while cp2 plans/executes; no future exit profit reused.
    const overlapping = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0 ? { ...cp, exitAt: '2026-12-29T18:30:00.000Z' } : cp,
              ),
            }
          : session,
      ),
    }
    const overlapReport = Result.getOrThrow(
      runPolicyComparisonReplay(overlapping, base.registrationHash, base.artifacts),
    )
    expect(overlapReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(overlapReport.arms.treatment.sessions[0]?.complete).toBe(true)
    expect(overlapReport.arms.treatment.sessions[0]?.executionCount).toBeGreaterThan(0)
    // Overlapping positions change the portfolio state seen at opp-210 compared to flat non-overlapping replay.
    expect(
      overlapReport.arms.control.exclusionBreakdown.byDisposition[ExclusionDisposition.AlreadyOccupied].checkCount,
    ).toBeGreaterThan(0)
    expect(overlapReport.reportHash).not.toBe(orderedReport.reportHash)

    // 3. Within-basket capital constraint prevents slot 1 from reusing slot 0's invested capital.
    const tightCapital = {
      ...base.replayInput,
      openingCashMicros: '1500000000', // $1,500 allows only a fraction of a full multi-leg basket
    }
    const tightReport = Result.getOrThrow(
      runPolicyComparisonReplay(tightCapital, base.registrationHash, base.artifacts),
    )
    expect(tightReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(tightReport.arms.treatment.sessions[0]?.complete).toBe(true)
    expect(tightReport.arms.treatment.sessions[0]?.executionCount).toBeLessThanOrEqual(
      orderedReport.arms.treatment.sessions[0]!.executionCount,
    )

    // 4. Source-account holdings, orders, and xenonFilledSymbols are stripped and never suppress isolated arms.
    const contaminatedObs = structuredClone(base.replayInput.sessions[0]!.checkpoints[0]!.observation)
    const srcAcctId = contaminatedObs.portfolio.brokerState.account.accountId
    const srcObservedAt = contaminatedObs.observedAt
    const phantomBrokerBase = {
      ...contaminatedObs.portfolio.brokerState,
      positions: [
        {
          schemaVersion: 'bayn.position.v2' as const,
          accountId: srcAcctId,
          symbol: 'NVDA',
          quantityAtoms: '10000000000',
          averageEntryPriceMicros: '100000000',
          costBasisMicros: '1000000000000',
          marketPriceMicros: '100000000',
          marketValueMicros: '1000000000000',
          unrealizedPnlMicros: '0',
          observedAt: srcObservedAt,
        },
      ],
      orders: [],
    }
    const { reconciliation: phantomRec, ...phantomWithoutRec } = phantomBrokerBase
    const phantomHash = Result.getOrThrow(reconciledStateHash(phantomWithoutRec))
    const contaminatedInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0
                  ? {
                      ...cp,
                      observation: Schema.decodeUnknownSync(JevObservationSchema)({
                        ...contaminatedObs,
                        xenonFilledSymbols: ['NVDA'],
                        portfolio: {
                          ...contaminatedObs.portfolio,
                          concurrentDisjointPositions: true,
                          brokerState: {
                            ...phantomWithoutRec,
                            reconciliation: {
                              ...phantomRec,
                              expectedHash: phantomHash,
                              observedHash: phantomHash,
                            },
                          },
                        },
                      }),
                    }
                  : cp,
              ),
            }
          : session,
      ),
    }
    const contaminatedReport = Result.getOrThrow(
      runPolicyComparisonReplay(contaminatedInput, base.registrationHash, base.artifacts),
    )
    expect(contaminatedReport.arms.control.totalNetProfitMicros).toBe(orderedReport.arms.control.totalNetProfitMicros)
    expect(contaminatedReport.arms.treatment.totalNetProfitMicros).toBe(
      orderedReport.arms.treatment.totalNetProfitMicros,
    )

    // 5. Delayed fees reduce replay equity marks, cash carried across sessions, and netEconomicPnlMicros exactly once.
    const feeMicros = 250_000n
    const withDelayedFee: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              delayedFees: {
                control: [],
                treatment: [
                  {
                    feeEventId: 'replay-dfee-1',
                    armId: 'TREATMENT',
                    accountId: base.registration.arms.treatment.accountId,
                    amountMicros: feeMicros.toString(),
                    verified: true,
                    incurredAt: '2026-12-29T21:30:00.000Z',
                  },
                ],
              },
            }
          : session,
      ),
    }
    const feeReport = Result.getOrThrow(
      runPolicyComparisonReplay(withDelayedFee, base.registrationHash, base.artifacts),
    )
    expect(feeReport.arms.treatment.sessions[0]?.delayedFeeMicros).toBe(feeMicros.toString())
    expect(BigInt(feeReport.arms.treatment.sessions[0]!.netEconomicPnlMicros!)).toBe(
      BigInt(orderedReport.arms.treatment.sessions[0]!.netEconomicPnlMicros!) - feeMicros,
    )
    expect(BigInt(feeReport.arms.treatment.totalNetProfitMicros!)).toBe(
      BigInt(orderedReport.arms.treatment.totalNetProfitMicros!) - feeMicros,
    )

    // Huge fee-induced loss breaches risk limits on replay equity marks.
    const hugeFeeMicros = BigInt(base.registration.arms.treatment.riskPolicy.maxDrawdownMicros) + 1_000_000n
    const withHugeFee: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              delayedFees: {
                control: [],
                treatment: [
                  {
                    feeEventId: 'replay-dfee-breach',
                    armId: 'TREATMENT',
                    accountId: base.registration.arms.treatment.accountId,
                    amountMicros: hugeFeeMicros.toString(),
                    verified: true,
                    incurredAt: '2026-12-29T21:30:00.000Z',
                  },
                ],
              },
            }
          : session,
      ),
    }
    const hugeFeeReport = Result.getOrThrow(
      runPolicyComparisonReplay(withHugeFee, base.registrationHash, base.artifacts),
    )
    expect(BigInt(hugeFeeReport.arms.treatment.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(base.registration.arms.treatment.riskPolicy.maxDrawdownMicros),
    )
    if (hugeFeeReport.checks !== null) {
      expect(hugeFeeReport.checks.withinRiskLimits).toBe(false)
    }

    // 6. Malformed/incomplete retained response inputs fail closed: wrong model, out-of-window startedAt, tampered receiptHash.
    const wrongModel = {
      ...base.replayInput,
      retainedResponses: base.replayInput.retainedResponses.map((entry, idx) =>
        idx === 0 ? { ...entry, response: { ...entry.response, model: 'unregistered-model' } } : entry,
      ),
    }
    expect(Result.isFailure(runPolicyComparisonReplay(wrongModel, base.registrationHash, base.artifacts))).toBe(true)

    const lateStartedAt = {
      ...base.replayInput,
      retainedResponses: base.replayInput.retainedResponses.map((entry, idx) =>
        idx === 0 ? { ...entry, startedAt: '2026-12-29T20:00:00.000Z' } : entry,
      ),
    }
    expect(Result.isFailure(runPolicyComparisonReplay(lateStartedAt, base.registrationHash, base.artifacts))).toBe(true)

    const missingReceiptHash = sha256('missing-external-receipt')
    const missingExtReceipt = {
      ...base.replayInput,
      retainedResponses: base.replayInput.retainedResponses.map((entry, idx) =>
        idx === 0 ? { ...entry, receiptHash: missingReceiptHash } : entry,
      ),
    }
    expect(Result.isFailure(runPolicyComparisonReplay(missingExtReceipt, base.registrationHash, base.artifacts))).toBe(
      true,
    )

    // 7. Bounded wall-clock latency for a multi-session isolated replay + assessment.
    const t0 = performance.now()
    const perfReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )
    const elapsedMs = performance.now() - t0
    expect(perfReport.reportHash).toBe(orderedReport.reportHash)
    expect(elapsedMs).toBeLessThan(15_000)
  }, 60_000)

  test('no-entry checkpoint drawdowns, intrawindow quotes, and missing prices without fabrication', () => {
    const base = buildReplayFixture()
    const decodeObs = (obs: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(obs.observation.payload)))

    // Widen synthetic statistical support bounds so realized protective-stop losses at $10 stay inside
    // support and evaluate to KEEP_INCUMBENT on risk-limit breach rather than STATISTICAL_SUPPORT_VIOLATED.
    const dropReg: PolicyComparisonRegistration = {
      ...base.registration,
      comparisonRule: {
        ...base.registration.comparisonRule,
        statisticalPlan: {
          ...base.registration.comparisonRule.statisticalPlan,
          supports: base.registration.comparisonRule.statisticalPlan.supports.map((support) => ({
            ...support,
            lowerMicros: '-100000000000',
            upperMicros: '100000000000',
          })),
        },
      },
    }
    const dropRegHash = hash(dropReg)
    // 1. No-entry checkpoint observes severe unrealized drawdown while cp1 stays open, then stops out at $10.
    const s1w2Drop = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) => ({ ...q, bidPrice: 10.0, askPrice: 10.02, bidSize: 5_000, askSize: 5_000 })),
    })
    const noEntryDropInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      registration: dropReg,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T18:30:00.000Z' },
                { ...session.checkpoints[1]!, observation: decodeObs(s1w2Drop) },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const noEntryDropReport = Result.getOrThrow(
      runPolicyComparisonReplay(noEntryDropInput, dropRegHash, base.artifacts),
    )
    expect(noEntryDropReport.arms.treatment.complete).toBe(true)
    expect(noEntryDropReport.arms.treatment.sessions[0]?.executionCount).toBeGreaterThan(0)
    expect(BigInt(noEntryDropReport.arms.treatment.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(base.registration.arms.treatment.riskPolicy.maxDrawdownMicros),
    )
    expect(BigInt(noEntryDropReport.arms.treatment.maxSessionLossMicros!)).toBeGreaterThan(
      BigInt(base.registration.arms.treatment.riskPolicy.maxDailyLossMicros),
    )
    expect(noEntryDropReport.checks).not.toBeNull()
    expect(noEntryDropReport.checks!.withinRiskLimits).toBe(false)
    expect(noEntryDropReport.verdict).toBe('KEEP_INCUMBENT')

    // 2. Intermediate no-entry checkpoint between cp1 and cp2 sees severe quote drop, then cp2 recovers before exit.
    const s1wMidDrop = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) => ({ ...q, bidPrice: 10.0, askPrice: 10.02, bidSize: 5_000, askSize: 5_000 })),
    })
    const s1w2Recovered = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) => ({ ...q, bidPrice: 101.0, askPrice: 101.02, bidSize: 5_000, askSize: 5_000 })),
    })
    const intraDropInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      registration: dropReg,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T18:30:00.000Z' },
                {
                  opportunityKey: 'opp-195-drop',
                  observation: decodeObs(s1wMidDrop),
                  exitPricesMicros: {},
                  exitAt: '2026-12-29T18:30:00.000Z',
                },
                { ...session.checkpoints[1]!, observation: decodeObs(s1w2Recovered) },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const intraDropReport = Result.getOrThrow(runPolicyComparisonReplay(intraDropInput, dropRegHash, base.artifacts))
    expect(BigInt(intraDropReport.arms.treatment.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(base.registration.arms.treatment.riskPolicy.maxDrawdownMicros),
    )
    expect(intraDropReport.verdict).toBe('KEEP_INCUMBENT')

    // 3. Withdrawn bid at no-entry cp2 yields INCONCLUSIVE + MISSING_MARK without fabricating $0.
    const s1w2Withdrawn = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA' ? { ...q, bidPrice: 0, bidSize: 0, askPrice: 101.0, askSize: 5_000 } : q,
        ),
    })
    const withdrawnInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T18:30:00.000Z' },
                { ...session.checkpoints[1]!, observation: decodeObs(s1w2Withdrawn) },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const withdrawnReport = Result.getOrThrow(
      runPolicyComparisonReplay(withdrawnInput, base.registrationHash, base.artifacts),
    )
    expect(withdrawnReport.verdict).toBe('INCONCLUSIVE')
    expect(withdrawnReport.incompleteReasons.some((r) => r.code === 'MISSING_MARK')).toBe(true)
    expect(withdrawnReport.arms.treatment.maxDrawdownMicros).toBeNull()

    // 4. Missing quote for an open trade at cp2 yields INCONCLUSIVE + MISSING_MARK without fabricating a price.
    const s1w2MissingQuote = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) => quotes.filter((q) => q.symbol !== 'NVDA'),
    })
    const missingQuoteInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T18:30:00.000Z' },
                { ...session.checkpoints[1]!, observation: decodeObs(s1w2MissingQuote) },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const missingQuoteReport = Result.getOrThrow(
      runPolicyComparisonReplay(missingQuoteInput, base.registrationHash, base.artifacts),
    )
    expect(missingQuoteReport.verdict).toBe('INCONCLUSIVE')
    expect(missingQuoteReport.incompleteReasons.some((r) => r.code === 'MISSING_MARK')).toBe(true)
    expect(missingQuoteReport.arms.control.maxDrawdownMicros).toBeNull()

    // 5. Missing exitPricesMicros[symbol] still enters and occupies capital across cp2, then stays INCONCLUSIVE.
    const missingExitInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) => {
                if (cIdx !== 0) return cp
                const { NVDA: _omitted, ...remainingExits } = cp.exitPricesMicros
                return { ...cp, exitAt: '2026-12-29T18:30:00.000Z', exitPricesMicros: remainingExits }
              }),
            }
          : session,
      ),
    }
    const missingExitReport = Result.getOrThrow(
      runPolicyComparisonReplay(missingExitInput, base.registrationHash, base.artifacts),
    )
    expect(missingExitReport.verdict).toBe('INCONCLUSIVE')
    expect(missingExitReport.incompleteReasons.some((r) => r.code === 'ABSENT_PRICE')).toBe(true)
    expect(missingExitReport.incompleteReasons.some((r) => r.code === 'MISSING_MARK')).toBe(true)
    expect(
      missingExitReport.arms.control.exclusionBreakdown.byDisposition[ExclusionDisposition.AlreadyOccupied].checkCount,
    ).toBeGreaterThan(0)
    expect(missingExitReport.arms.control.maxDrawdownMicros).toBeNull()
  }, 60_000)

  test('response availability, execution timestamps, executable new prices, intervening checkpoints, and same-clock ordering', async () => {
    const base = buildReplayFixture()
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt // 2026-12-29T17:31:01.000Z
    const patchCp1Control = (
      patch: Partial<PolicyComparisonReplayInput['retainedResponses'][number]>,
      cp1ExitAt = '2026-12-29T18:55:00.000Z',
    ): PolicyComparisonReplayInput => ({
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) => (cIdx === 0 ? { ...cp, exitAt: cp1ExitAt } : cp)),
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.map((entry) =>
        entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
          ? { ...entry, ...patch }
          : entry,
      ),
    })

    // 1. Delayed startedAt, completedAt, or executedAt without causal new price fails closed.
    const delayedStart = patchCp1Control({ startedAt: '2026-12-29T17:31:05.000Z' })
    expect(Result.isFailure(runPolicyComparisonReplay(delayedStart, base.registrationHash, base.artifacts))).toBe(true)

    const delayedComplete = patchCp1Control({ startedAt: cp1Cutoff, completedAt: '2026-12-29T17:31:05.000Z' })
    expect(Result.isFailure(runPolicyComparisonReplay(delayedComplete, base.registrationHash, base.artifacts))).toBe(
      true,
    )

    const delayedExec = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: cp1Cutoff,
      executedAt: '2026-12-29T17:31:05.000Z',
    })
    expect(Result.isFailure(runPolicyComparisonReplay(delayedExec, base.registrationHash, base.artifacts))).toBe(true)

    // 2. Stale/reused checkpoint quote, lookahead price, stale age, inverted clocks, and half-supplied fields fail closed.
    const staleReusedQuote = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:05.000Z',
      executedAt: '2026-12-29T17:31:05.000Z',
      executionPriceMicros: '100910000',
      executionPriceObservedAt: cp1Cutoff,
    })
    expect(Result.isFailure(runPolicyComparisonReplay(staleReusedQuote, base.registrationHash, base.artifacts))).toBe(
      true,
    )

    const lookaheadQuote = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:35:00.000Z',
      executedAt: '2026-12-29T17:35:00.000Z',
      executionPriceMicros: '100910000',
      executionPriceObservedAt: '2026-12-29T17:35:01.000Z',
    })
    expect(Result.isFailure(runPolicyComparisonReplay(lookaheadQuote, base.registrationHash, base.artifacts))).toBe(
      true,
    )

    const staleAgeQuote = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:35:00.000Z',
      executedAt: '2026-12-29T17:35:00.000Z',
      executionPriceMicros: '100910000',
      executionPriceObservedAt: '2026-12-29T17:34:40.000Z', // 20s > 10s max quote age
    })
    expect(Result.isFailure(runPolicyComparisonReplay(staleAgeQuote, base.registrationHash, base.artifacts))).toBe(true)

    const completedBeforeStart = patchCp1Control({
      startedAt: '2026-12-29T17:32:00.000Z',
      completedAt: '2026-12-29T17:31:59.000Z',
    })
    expect(
      Result.isFailure(runPolicyComparisonReplay(completedBeforeStart, base.registrationHash, base.artifacts)),
    ).toBe(true)

    const executedBeforeComplete = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:32:00.000Z',
      executedAt: '2026-12-29T17:31:59.000Z',
    })
    expect(
      Result.isFailure(runPolicyComparisonReplay(executedBeforeComplete, base.registrationHash, base.artifacts)),
    ).toBe(true)

    const completedAfterExit = patchCp1Control(
      {
        startedAt: cp1Cutoff,
        completedAt: '2026-12-29T18:56:00.000Z',
      },
      '2026-12-29T18:55:00.000Z',
    )
    expect(Result.isFailure(runPolicyComparisonReplay(completedAfterExit, base.registrationHash, base.artifacts))).toBe(
      true,
    )

    const halfPriceOnly = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:35:00.000Z',
      executedAt: '2026-12-29T17:35:00.000Z',
      executionPriceMicros: '100910000',
    })
    expect(Result.isFailure(runPolicyComparisonReplay(halfPriceOnly, base.registrationHash, base.artifacts))).toBe(true)

    const halfTsOnly = patchCp1Control({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:35:00.000Z',
      executedAt: '2026-12-29T17:35:00.000Z',
      executionPriceObservedAt: '2026-12-29T17:34:58.000Z',
    })
    expect(Result.isFailure(runPolicyComparisonReplay(halfTsOnly, base.registrationHash, base.artifacts))).toBe(true)

    // 3. Delayed cp1 entry (within 10s inferenceValidityMs) AFTER intervening cp1b (17:31:04Z):
    //    cp1b does NOT see cp1 as occupied. When cp1b still holds overlapping symbols at cp1's delayed executedAt
    //    (17:31:08Z), cp1 skips duplicates cleanly.
    const cp1ObsQuotes = base.replayInput.sessions[0]!.checkpoints[0]!.observation.rows.quotes
    const obsAskMicrosBySymbol = (symbol: string): bigint => {
      let best: { readonly event_at: string; readonly ask_price: string } | undefined
      for (const q of cp1ObsQuotes as readonly {
        readonly symbol: string
        readonly event_at: string
        readonly ask_price: string
      }[]) {
        if (q.symbol !== symbol) continue
        if (best === undefined || q.event_at >= best.event_at) best = q
      }
      if (best === undefined) throw new Error(`Missing observation quote for ${symbol}`)
      return BigInt(Math.round(Number(best.ask_price) * 1_000_000))
    }
    const cp1bObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      observedAtOffsetMs: 4_000,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
      quoteOverride: (quotes) =>
        quotes.map((q) => ({
          ...q,
          eventAt: '2026-12-29T17:31:03.000Z',
          ingestedAt: '2026-12-29T17:31:03.000Z',
          sourceOffset: String(900_000 + Number(q.sourceOffset || 0)),
        })),
    })
    const cp1bCutoff = cp1bObs.observedAt // 2026-12-29T17:31:04.000Z
    const cp1bOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(cp1bObs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const cp1bControlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(cp1bObs.owned.verified, { ...cp1bOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const cp1bTreatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(cp1bObs.owned.verified, {
        ...cp1bOpts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: base.registration.arms.control.accountId,
          researchAccountId: base.registration.arms.treatment.accountId,
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: base.registration.comparisonRule.maxPaidRequestsPerOpportunity,
        },
      }),
    )
    const cp1bRetained: PolicyComparisonReplayInput['retainedResponses'] = [
      ...cp1bControlPlan.featureContexts.map((ctx) => ({
        armId: 'CONTROL' as const,
        sessionDate: '2026-12-29' as const,
        opportunityKey: 'opp-180-b',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: base.registration.arms.control.policyMaterialHashes.protocolHash,
        response: makeAdmittedResponse(),
        startedAt: cp1bCutoff,
        completedAt: cp1bCutoff,
      })),
      ...cp1bTreatPlan.featureContexts.map((ctx) => ({
        armId: 'TREATMENT' as const,
        sessionDate: '2026-12-29' as const,
        opportunityKey: 'opp-180-b',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: base.registration.arms.treatment.policyMaterialHashes.protocolHash,
        response: makeAdmittedResponse(),
        startedAt: cp1bCutoff,
        completedAt: cp1bCutoff,
      })),
    ]
    const cp1bDecoded = Schema.decodeUnknownSync(JevObservationSchema)(
      JSON.parse(JSON.stringify(cp1bObs.observation.payload)),
    )
    const cp1bCheckpoint = {
      opportunityKey: 'opp-180-b',
      observation: cp1bDecoded,
      exitPricesMicros: base.replayInput.sessions[0]!.checkpoints[0]!.exitPricesMicros,
      exitAt: '2026-12-29T17:31:20.000Z',
    }
    const delayedAfterCp1bBase: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [{ ...session.checkpoints[0]!, exitAt: '2026-12-29T17:55:00.000Z' }, cp1bCheckpoint],
            }
          : session,
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses
          .filter((entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'))
          .map((entry) =>
            entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
              ? {
                  ...entry,
                  startedAt: cp1Cutoff,
                  completedAt: '2026-12-29T17:31:08.000Z',
                  executedAt: '2026-12-29T17:31:08.000Z',
                  executionPriceMicros: (obsAskMicrosBySymbol(entry.symbol) + 50_000n).toString(),
                  executionPriceObservedAt: '2026-12-29T17:31:07.000Z',
                }
              : entry,
          ),
        ...cp1bRetained,
      ],
    }
    const conflictReport = Result.getOrThrow(
      runPolicyComparisonReplay(delayedAfterCp1bBase, base.registrationHash, base.artifacts),
    )
    expect(conflictReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(
      conflictReport.arms.control.exclusionBreakdown.byDisposition[ExclusionDisposition.AlreadyOccupied].checkCount,
    ).toBe(0)

    // 4. Same-clock tie: cp1b exits at exact 17:31:08Z when cp1's delayed entry executes at 17:31:08Z.
    //    cp1b's exit frees symbols and cash FIRST, so cp1's delayed entry executes cleanly at 17:31:08Z.
    const sameClockExitThenEntry: PolicyComparisonReplayInput = {
      ...delayedAfterCp1bBase,
      sessions: delayedAfterCp1bBase.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 1 ? { ...cp, exitAt: '2026-12-29T17:31:08.000Z' } : cp,
              ),
            }
          : session,
      ),
    }
    const sameClockReport = Result.getOrThrow(
      runPolicyComparisonReplay(sameClockExitThenEntry, base.registrationHash, base.artifacts),
    )
    expect(sameClockReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(sameClockReport.arms.control.sessions[0]?.executionCount).toBeGreaterThan(
      conflictReport.arms.control.sessions[0]!.executionCount,
    )
    const sameClockRepriced: PolicyComparisonReplayInput = {
      ...sameClockExitThenEntry,
      retainedResponses: sameClockExitThenEntry.retainedResponses.map((entry) =>
        entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
          ? { ...entry, executionPriceMicros: (obsAskMicrosBySymbol(entry.symbol) + 80_000n).toString() }
          : entry,
      ),
    }
    const sameClockRepricedReport = Result.getOrThrow(
      runPolicyComparisonReplay(sameClockRepriced, base.registrationHash, base.artifacts),
    )
    expect(sameClockRepricedReport.arms.control.totalNetProfitMicros).not.toBe(
      sameClockReport.arms.control.totalNetProfitMicros,
    )

    // 5. Delayed cp1 entry completing at cp1b.observedAt (3s < 10s validity) with NO explicit executionPriceMicros
    //    resolves cp1b's fresh causal quote (> cp1.observedAt), executes BEFORE cp1b plans so cp1b sees
    //    AlreadyOccupied > 0, and is deterministic both directly and via the compiled --system-compare-policies CLI.
    const delayedAtCp2: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T17:31:20.000Z' },
                cp1bCheckpoint,
                session.checkpoints[1]!,
              ],
            }
          : session,
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses.map((entry) =>
          entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
            ? { ...entry, startedAt: cp1Cutoff, completedAt: cp1bCutoff }
            : entry,
        ),
        ...cp1bRetained,
      ],
    }
    const atCp2Report = Result.getOrThrow(
      runPolicyComparisonReplay(delayedAtCp2, base.registrationHash, base.artifacts),
    )
    expect(atCp2Report.arms.control.sessions[0]?.complete).toBe(true)
    expect(
      atCp2Report.arms.control.exclusionBreakdown.byDisposition[ExclusionDisposition.AlreadyOccupied].checkCount,
    ).toBeGreaterThan(0)

    const dir = await mkdtemp(join(tmpdir(), 'bayn-policy-replay-causal-cli-'))
    try {
      const artifactEntries: { sha256: string; path: string }[] = []
      for (const [digest, bytes] of base.artifacts.entries()) {
        const name = `${digest}.txt`
        await writeFile(join(dir, name), bytes)
        artifactEntries.push({ sha256: digest, path: name })
      }
      const packetPath = join(dir, 'packet.json')
      const packetText = JSON.stringify({ payload: delayedAtCp2, artifacts: artifactEntries })
      await writeFile(packetPath, packetText)
      const packetSha = sha256(packetText)
      await symlink(join(import.meta.dir, '../../node_modules'), join(dir, 'node_modules'), 'dir')
      const cli = join(dir, 'assessment.mjs')
      await copyFile(await getCliPath(), cli)
      const cliReport = JSON.parse(
        execFileSync(
          'node',
          [
            cli,
            '--system-compare-policies',
            packetPath,
            '--registration-sha256',
            base.registrationHash,
            '--packet-sha256',
            packetSha,
          ],
          { encoding: 'utf8' },
        ),
      ) as typeof atCp2Report
      expect(cliReport.reportHash).toBe(atCp2Report.reportHash)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('executes end-to-end v61 isolated replay with setupBinding verification and rolling slot selection', () => {
    const dates = ['2026-12-29'] as const
    const servingDigest = sha256('serving-v61-incumbent-digest')
    const control = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-v61-control-01',
      candidateJevProtocolV61Document,
      servingDigest,
    )
    const treatment = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-v61-treatment-01',
      candidateJevProtocolV61Document,
    )
    const artifacts = new Map<string, Uint8Array>()
    const retain = (label: string) => {
      const digest = sha256(label)
      artifacts.set(digest, new TextEncoder().encode(label))
      return digest
    }
    const minUsefulSourceHash = retain('v61-min-useful-source')
    const supportSourceHash = retain('v61-support-source')
    const costCoverageHash = retain('v61-cost-coverage')

    const registration: PolicyComparisonRegistration = {
      schemaVersion: 'bayn.jev-policy-comparison-registration.v1',
      experimentKind: 'SELECTION_ALTERNATIVE',
      registeredAt: '2026-12-28T12:00:00.000Z',
      attemptIndex: 1,
      registeredClaimCount: 2,
      calendar: makeCalendarForDates(dates),
      informationCutoffRule: 'DECISION_OBSERVED_AT_NO_LOOKAHEAD',
      primaryOutcome: 'PAIRED_NET_PROFIT_PER_REGISTERED_SESSION_AFTER_COSTS',
      treatment: {
        singleFactorScope: 'SELECTION',
        changedField: 'selector.lowestUnpinnedSlot',
        controlValue: 'baseline',
        treatmentValue: 'nextEligibleSameClusterSameSide',
        description: 'v61 rolling core leg replacement check',
      },
      arms: { control, treatment },
      costAllocationPlans: [],
      comparisonRule: {
        maxPaidRequestsPerOpportunity: 3,
        minimumUsefulNetImprovementPerSessionMicros: '1000',
        minimumUsefulSourceHash: minUsefulSourceHash,
        stoppingRule: {
          kind: 'FIXED_REGISTERED_CALENDAR_NO_INTERIM_STOP',
          minimumRegisteredSessions: 1,
          maximumBudgetMicros: '500000000',
        },
        statisticalPlan: {
          method: 'CONDITIONAL_HOEFFDING_V1',
          meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS',
          supports: [
            {
              policy: 'CONTROL',
              lowerMicros: '-5000000000',
              upperMicros: '5000000000',
              sourceHash: supportSourceHash,
              assumption: 'Bounded synthetic v61 control session PnL',
            },
            {
              policy: 'TREATMENT',
              lowerMicros: '-5000000000',
              upperMicros: '5000000000',
              sourceHash: supportSourceHash,
              assumption: 'Bounded synthetic v61 treatment session PnL',
            },
          ],
        },
      },
    }
    const registrationHash = hash(registration)
    const obs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV61Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    const scoreProbs = { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 }
    const collectV61Responses = (arm: ComparisonArmRegistration, withSelector: boolean) => {
      const opts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(obs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
      )
      const planned = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(obs.owned.verified, {
          ...opts,
          featureFlags: OBSERVED_FLAGS,
          ...(withSelector
            ? {
                rollingSlotAlternative: {
                  servingAccountId: control.accountId,
                  researchAccountId: arm.accountId,
                  questionPolicyHash: candidateJevProtocolV61Document.entryQuestionPolicyHash,
                  maxPaidRequestsPerOpportunity: 3,
                },
              }
            : {}),
        }),
      )
      expect(planned.featureContexts.length).toBeGreaterThan(0)
      if (withSelector) {
        expect(planned.rollingSlotSelection?.status).toBe('REPLACED_SLOT')
      }
      return planned.featureContexts.map((ctx) => {
        const entryInput = Result.getOrThrow(
          xenonV59RequestFromObservation(obs.owned.verified, ctx, {
            companionContexts: planned.featureContexts,
            featureFlags: OBSERVED_FLAGS,
          }),
        )
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input))
        const response = makeV59Response(built.jevRequest, {
          chartIdentifiable: 0.95,
          catalyst: 0.9,
          excursion: 0.9,
          exhaustionChase: 0.04,
          adverseReversal: 0.04,
          brokenTape: 0.03,
          scoreProbs,
        })
        return {
          armId: arm.armId,
          sessionDate: '2026-12-29' as const,
          opportunityKey: 'v61-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: arm.policyMaterialHashes.protocolHash,
          response,
          startedAt: obs.observedAt,
          completedAt: obs.observedAt,
        }
      })
    }
    const exitPricesMicros: Record<string, string> = Object.fromEntries(
      candidateJevProtocolV61Document.candidateSymbols.map((sym) => [sym, sym === 'AMD' ? '103000000' : '101500000']),
    )
    const asOf = '2026-12-29T23:00:00.000Z'
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const replayInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration,
      asOf,
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: servingDigest,
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'v61-opp-180',
              observation: decodeObs(obs),
              exitPricesMicros,
              exitAt: '2026-12-29T19:00:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(control.accountBindingHash, '2026-12-29', asOf, costCoverageHash),
            treatment: makeOperatingCosts(treatment.accountBindingHash, '2026-12-29', asOf, costCoverageHash),
          },
        },
      ],
      retainedResponses: [...collectV61Responses(control, false), ...collectV61Responses(treatment, true)],
    }

    const report = Result.getOrThrow(runPolicyComparisonReplay(replayInput, registrationHash, artifacts))
    expect(report.arms.control.protocolHash).toBe(control.policyMaterialHashes.protocolHash)
    expect(report.arms.treatment.protocolHash).toBe(treatment.policyMaterialHashes.protocolHash)
    expect(report.arms.control.sessions[0]?.complete).toBe(true)
    expect(report.arms.treatment.sessions[0]?.complete).toBe(true)
    expect(report.arms.treatment.sessions[0]?.selectionFunnel.alternativeExistsCount).toBe(1)
    expect(report.arms.treatment.sessions[0]?.selectionFunnel.displacedCount).toBe(1)
    expect(report.requestDiffSummary.observedRequestDiffCount).toBeGreaterThan(0)
    expect(report.arms.treatment.exclusionBreakdown.totalChecks).toBe(
      candidateJevProtocolV61Document.candidateSymbols.length,
    )
  })

  const makeLateQuoteReplayCase = (
    base: ReturnType<typeof buildReplayFixture>,
    secondQuote?: { readonly eventAt: string; readonly sourceOffset: string },
  ): PolicyComparisonReplayInput => {
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const cpMid1 = {
      opportunityKey: 'opp-180-good',
      observation: decodeObs(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          observedAtOffsetMs: 9_000,
          protocol: candidateJevProtocolV60Document,
          retFor: () => 0,
          quoteOverride: (quotes) =>
            quotes.map((q) =>
              q.symbol === 'NVDA'
                ? {
                    ...q,
                    eventAt: '2026-12-29T17:31:09.000Z',
                    ingestedAt: '2026-12-29T17:31:09.000Z',
                    bidPrice: 100.9,
                    askPrice: 100.92,
                    bidSize: 5_000,
                    askSize: 5_000,
                    sourceOffset: '999001',
                  }
                : q,
            ),
        }),
      ),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    const extraCheckpoints =
      secondQuote === undefined
        ? [cpMid1]
        : [
            cpMid1,
            {
              opportunityKey: 'opp-180-late',
              observation: decodeObs(
                makeRollingObservation({
                  sessionDate: '2026-12-29',
                  minute: 180,
                  observedAtOffsetMs: 11_000,
                  protocol: candidateJevProtocolV60Document,
                  retFor: () => 0,
                  quoteOverride: (quotes) =>
                    quotes.map((q) =>
                      q.symbol === 'NVDA'
                        ? {
                            ...q,
                            eventAt: secondQuote.eventAt,
                            ingestedAt: '2026-12-29T17:31:11.000Z',
                            bidPrice: 90.0,
                            askPrice: 90.02,
                            bidSize: 5_000,
                            askSize: 5_000,
                            sourceOffset: secondQuote.sourceOffset,
                          }
                        : q,
                    ),
                }),
              ),
              exitPricesMicros: {},
              exitAt: '2026-12-29T17:55:00.000Z',
            },
          ]
    return singleWindowInput(base, {
      extraCheckpoints,
      controlOnly: true,
      patchControl: (entry) => ({
        ...entry,
        response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
      }),
    })
  }

  test('review fix (PRRT_kwDOLkRLus7LRfgO): late-ingested older event_at quote does not overwrite newer quote or inflate drawdown', () => {
    const base = buildReplayFixture()
    const mid1OnlyReport = Result.getOrThrow(
      runPolicyComparisonReplay(makeLateQuoteReplayCase(base), base.registrationHash, base.artifacts),
    )
    const lateOldQuoteReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        makeLateQuoteReplayCase(base, { eventAt: '2026-12-29T17:31:07.000Z', sourceOffset: '999002' }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(lateOldQuoteReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(lateOldQuoteReport.arms.control.sessions[0]?.maxDrawdownMicros).toBe(
      mid1OnlyReport.arms.control.sessions[0]?.maxDrawdownMicros,
    )
  })

  test('review fix (PRRT_kwDOLkRLus7LRfgO): newer event_at quote ingested late updates mark and drawdown', () => {
    const base = buildReplayFixture()
    const mid1OnlyReport = Result.getOrThrow(
      runPolicyComparisonReplay(makeLateQuoteReplayCase(base), base.registrationHash, base.artifacts),
    )
    // A quote with a NEWER event_at (17:31:09.500Z ingested at 17:31:11Z) DOES update mark and drawdown.
    const newerDropReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        makeLateQuoteReplayCase(base, { eventAt: '2026-12-29T17:31:09.500Z', sourceOffset: '999003' }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(newerDropReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(BigInt(newerDropReport.arms.control.sessions[0]!.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(mid1OnlyReport.arms.control.sessions[0]!.maxDrawdownMicros!),
    )
  })

  test('review fix (PRRT_kwDOLkRLus7LRfgR): nonzero slippageBps charges adverse slippage on both entries and exits', () => {
    const base = buildReplayFixture()
    const input = singleWindowInput(base, {
      controlOnly: true,
      patchControl: (entry) => ({
        ...entry,
        response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
      }),
    })
    const slippageZero = Result.getOrThrow(runPolicyComparisonReplay(input, base.registrationHash, base.artifacts))
    const slippageTen = Result.getOrThrow(
      runPolicyComparisonReplay({ ...input, slippageBps: 10 }, base.registrationHash, base.artifacts),
    )
    expect(slippageTen.arms.control.sessions[0]?.complete).toBe(true)
    const zeroSlippageMicros = BigInt(slippageZero.arms.control.sessions[0]!.slippageMicros!)
    const tenSlippageMicros = BigInt(slippageTen.arms.control.sessions[0]!.slippageMicros!)
    const tenTurnoverMicros = BigInt(slippageTen.arms.control.sessions[0]!.turnoverNotionalMicros!)
    expect(zeroSlippageMicros).toBe(0n)
    // Round-trip 10bp slippage on total entry+exit turnover must substantially exceed entry-only (~5bp of turnover).
    expect(tenSlippageMicros).toBeGreaterThan((tenTurnoverMicros * 8n) / 10_000n)
    expect(BigInt(slippageTen.arms.control.totalNetProfitMicros!)).toBeLessThan(
      BigInt(slippageZero.arms.control.totalNetProfitMicros!),
    )
  })

  test('review fix (PRRT_kwDOLkRLus7LRfgV): deferred fill stop, minimum distance, and drift checks', () => {
    const base = buildReplayFixture()
    const cp1 = base.replayInput.sessions[0]!.checkpoints[0]!
    const cp1Cutoff = cp1.observation.observedAt // 2026-12-29T17:31:01.000Z
    const cp1Obs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    const cp1Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(cp1Obs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const cp1Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(cp1Obs.owned.verified, { ...cp1Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const nvdaCtx = cp1Plan.featureContexts.find((ctx) => ctx.order.symbol === 'NVDA')!
    expect(nvdaCtx.order.side).toBe('LONG')
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const baseReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )

    // Finding 3 (PRRT_kwDOLkRLus7LRfgV): deferred fill rechecks crossed stop, min stop distance, and drift (LONG + SHORT).
    const patchCp1Control = (
      symbol: string,
      patch: Partial<PolicyComparisonReplayInput['retainedResponses'][number]>,
    ): PolicyComparisonReplayInput => ({
      ...base.replayInput,
      retainedResponses: base.replayInput.retainedResponses.map((entry) =>
        entry.armId === 'CONTROL' &&
        entry.sessionDate === '2026-12-29' &&
        entry.opportunityKey === 'opp-180' &&
        entry.symbol === symbol
          ? { ...entry, ...patch }
          : entry,
      ),
    })
    const crossedStopLong = patchCp1Control('NVDA', {
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:05.000Z',
      executedAt: '2026-12-29T17:31:05.000Z',
      executionPriceMicros: (nvdaCtx.order.bracketMicros.stopPriceMicros - 10_000n).toString(),
      executionPriceObservedAt: '2026-12-29T17:31:04.000Z',
    })
    const crossedStopLongReport = Result.getOrThrow(
      runPolicyComparisonReplay(crossedStopLong, base.registrationHash, base.artifacts),
    )
    expect(crossedStopLongReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(crossedStopLongReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )

    const tooCloseStopLong = patchCp1Control('NVDA', {
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:05.000Z',
      executedAt: '2026-12-29T17:31:05.000Z',
      executionPriceMicros: (nvdaCtx.order.bracketMicros.stopPriceMicros + 50_000n).toString(), // ~5bp < 15bp min stop distance
      executionPriceObservedAt: '2026-12-29T17:31:04.000Z',
    })
    const tooCloseStopLongReport = Result.getOrThrow(
      runPolicyComparisonReplay(tooCloseStopLong, base.registrationHash, base.artifacts),
    )
    expect(tooCloseStopLongReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(tooCloseStopLongReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )

    const driftExceededLong = patchCp1Control('NVDA', {
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:05.000Z',
      executedAt: '2026-12-29T17:31:05.000Z',
      executionPriceMicros: '101500000', // >10bp above ~100.91 obs ask
      executionPriceObservedAt: '2026-12-29T17:31:04.000Z',
    })
    const driftExceededLongReport = Result.getOrThrow(
      runPolicyComparisonReplay(driftExceededLong, base.registrationHash, base.artifacts),
    )
    expect(driftExceededLongReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(driftExceededLongReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )

    // Deferred SHORT crossing protective stop above entry -> rejected as NO_TRADE.
    const shortObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return -90
        if (symbol === 'AMD') return -65
        if (symbol === 'MSFT') return -80
        if (symbol === 'QQQ') return -45
        return -40
      },
    })
    const shortOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        shortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortObs.owned.verified, { ...shortOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const shortCtx = shortPlan.featureContexts.find((ctx) => ctx.order.side === 'SHORT')!
    const shortSingleControl = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-short-ctrl-01',
      candidateJevProtocolV60Document,
      sha256('short-serving'),
    )
    const shortSingleTreatment = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-short-treat-01',
      candidateJevProtocolV60Document,
    )
    const shortReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar: makeCalendarForDates(['2026-12-29']),
      arms: { control: shortSingleControl, treatment: shortSingleTreatment },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const shortRegHash = hash(shortReg)
    const shortAdmit = makeAdmittedResponse()
    const shortReplayInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: shortReg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: sha256('short-serving'),
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'short-opp-180',
              observation: decodeObs(shortObs),
              exitPricesMicros: Object.fromEntries(
                candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '99000000']),
              ),
              exitAt: '2026-12-29T19:00:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              shortSingleControl.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              shortSingleTreatment.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: shortPlan.featureContexts.map((ctx) =>
        ctx.order.symbol === shortCtx.order.symbol
          ? {
              armId: 'CONTROL' as const,
              sessionDate: '2026-12-29' as const,
              opportunityKey: 'short-opp-180',
              symbol: shortCtx.order.symbol,
              side: 'SHORT' as const,
              protocolHash: shortSingleControl.policyMaterialHashes.protocolHash,
              response: shortAdmit,
              startedAt: shortObs.observedAt,
              completedAt: '2026-12-29T17:31:05.000Z',
              executedAt: '2026-12-29T17:31:05.000Z',
              executionPriceMicros: (shortCtx.order.bracketMicros.stopPriceMicros + 10_000n).toString(),
              executionPriceObservedAt: '2026-12-29T17:31:04.000Z',
            }
          : {
              armId: 'CONTROL' as const,
              sessionDate: '2026-12-29' as const,
              opportunityKey: 'short-opp-180',
              symbol: ctx.order.symbol,
              side: ctx.order.side,
              protocolHash: shortSingleControl.policyMaterialHashes.protocolHash,
              response: makeVetoResponse(),
              startedAt: shortObs.observedAt,
              completedAt: shortObs.observedAt,
            },
      ),
    }
    const shortCrossedReport = Result.getOrThrow(
      runPolicyComparisonReplay(shortReplayInput, shortRegHash, base.artifacts),
    )
    expect(shortCrossedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(shortCrossedReport.arms.control.sessions[0]?.executionCount).toBe(0)
  })

  test('review fix (PRRT_kwDOLkRLus7LRfgY): native holding period and phase-close exit deadlines', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const shortSingleControl = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-short-ctrl-01',
      candidateJevProtocolV60Document,
      sha256('short-serving'),
    )
    const shortSingleTreatment = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-short-treat-01',
      candidateJevProtocolV60Document,
    )
    const shortReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar: makeCalendarForDates(['2026-12-29']),
      arms: { control: shortSingleControl, treatment: shortSingleTreatment },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const shortRegHash = hash(shortReg)
    const shortAdmit = makeAdmittedResponse()

    // Finding 4 (PRRT_kwDOLkRLus7LRfgY): native P2 phase close (20:00:00Z) and maxHoldMinutes (149m) bound exitAt.
    const pastPhaseCloseInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0 ? { ...cp, exitAt: '2026-12-29T20:30:00.000Z' } : cp,
              ),
            }
          : session,
      ),
    }
    expect(
      Result.isFailure(runPolicyComparisonReplay(pastPhaseCloseInput, base.registrationHash, base.artifacts)),
    ).toBe(true)

    const exactPhaseCloseInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0 ? { ...cp, exitAt: '2026-12-29T20:00:00.000Z' } : cp,
              ),
            }
          : session,
      ),
    }
    expect(
      Result.isSuccess(runPolicyComparisonReplay(exactPhaseCloseInput, base.registrationHash, base.artifacts)),
    ).toBe(true)

    // Early rolling checkpoint (minute 60 -> 15:31:01Z + 149m = 18:00:01Z < 20:00:00Z phase close): exitAt 19:00:00Z fails closed.
    const earlyObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 60,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    const earlyOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        earlyObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const earlyPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(earlyObs.owned.verified, { ...earlyOpts, featureFlags: OBSERVED_FLAGS }),
    )
    expect(earlyPlan.featureContexts.length).toBeGreaterThan(0)
    const earlyMaxHoldInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: shortReg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: sha256('short-serving'),
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'early-opp-60',
              observation: decodeObs(earlyObs),
              exitPricesMicros: Object.fromEntries(
                candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '101500000']),
              ),
              exitAt: '2026-12-29T19:00:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              shortSingleControl.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              shortSingleTreatment.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: earlyPlan.featureContexts.map((ctx) => ({
        armId: 'CONTROL' as const,
        sessionDate: '2026-12-29' as const,
        opportunityKey: 'early-opp-60',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: shortSingleControl.policyMaterialHashes.protocolHash,
        response: shortAdmit,
        startedAt: earlyObs.observedAt,
        completedAt: earlyObs.observedAt,
      })),
    }
    expect(Result.isFailure(runPolicyComparisonReplay(earlyMaxHoldInput, shortRegHash, base.artifacts))).toBe(true)
    const earlyExactMaxHoldInput: PolicyComparisonReplayInput = {
      ...earlyMaxHoldInput,
      sessions: earlyMaxHoldInput.sessions.map((session) => ({
        ...session,
        checkpoints: session.checkpoints.map((cp) => ({ ...cp, exitAt: '2026-12-29T18:00:01.000Z' })),
      })),
    }
    expect(Result.isSuccess(runPolicyComparisonReplay(earlyExactMaxHoldInput, shortRegHash, base.artifacts))).toBe(true)
  })

  test('review fix (PRRT_kwDOLkRLus7LRsPx): native basket admission rejects unpaired F3_W1A leg and trades balanced pair', () => {
    const base = buildReplayFixture()
    const sessionDate = '2026-12-29' as const
    const protocol = candidateJevProtocolV60Document
    const calendar = makeCalendarForDates([sessionDate])
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
    const openMs = Date.parse(regularSession.openAt)
    const minute = 1
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
    const basePortfolio = xenonOpeningPortfolioAt(observedAt)
    const accountId = basePortfolio.brokerState.account.accountId
    const brokerStateBase = {
      ...basePortfolio.brokerState,
      account: {
        ...basePortfolio.brokerState.account,
        equityMicros: EQUITY_MICROS,
        cashMicros: EQUITY_MICROS,
        buyingPowerMicros: BP_MICROS,
        observedAt,
      },
      positions: [],
      positionsObservedAt: observedAt,
      orders: [],
      ordersObservedAt: observedAt,
      unknownOrderCount: 0,
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        entryRiskBudget: {
          sessionDrawdown: { highWaterEquityMicros: EQUITY_MICROS, maxDrawdownBpsFloor: 0, priorDenial: false },
          dayStartEquityMicros: EQUITY_MICROS,
          peakEquityMicros: EQUITY_MICROS,
          maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
          maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
          lastEquityMicros: EQUITY_MICROS,
        },
        brokerState: {
          ...brokerStateBase,
          reconciliation: {
            ...brokerStateBase.reconciliation,
            expectedHash: stateHash,
            observedHash: stateHash,
            reconciledAt: observedAt,
          },
        },
      }),
    )
    const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocol)
    const query = {
      ...baseQuery,
      calendar,
      sessionDate,
      rangeStartAt: regularSession.openAt,
      rangeEndAt: new Date(openMs + (minute + 1) * 60_000).toISOString(),
    }
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0),
      100,
      perSymbol(() => 10_000),
    )
    const rawBars = raw.bars.map((bar) => {
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      const idx = query.candidateSymbols.indexOf(bar.symbol)
      const rel = (idx - 8) * 0.0005
      const close = barMinute === 0 ? Number((100 * (1 + rel)).toFixed(4)) : 100
      const high = Math.max(100, close) + 0.05
      const low = Math.min(100, close) - 0.05
      return { ...bar, open: 100, close, high, low, vwap: Number(((high + low) / 2).toFixed(4)), volume: 50_000 }
    })
    const rawQuotes = raw.quotes.map((q) => ({
      ...q,
      bidPrice: 99.99,
      askPrice: 100.01,
      bidSize: 5_000,
      askSize: 5_000,
    }))
    const rawTrades = raw.trades.map((t) => ({ ...t, price: 100 }))
    const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
    const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, false)
    const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
      ...day,
      symbols: perSymbol(() => ({
        close: 100,
        volume: 100_000,
        rangeBps: 180,
        ...(i === 9
          ? {
              closingBars: Array.from({ length: 30 }, (_, j) => [30 - j, 100, 101, 99, 100, 1000] as const),
            }
          : {}),
      })),
    }))
    const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility: baseSession.equityShortEligibility,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(observation.payload))
    const opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(owned.verified, { ...opts, featureFlags: OBSERVED_FLAGS }),
    )
    const f3Long = plan.featureContexts.find((ctx) => ctx.order.tag === 'F3_W1A_L')
    const f3Short = plan.featureContexts.find((ctx) => ctx.order.tag === 'F3_W1A_S')
    expect(f3Long).toBeDefined()
    expect(f3Short).toBeDefined()

    const ctrlArm = buildArmReg('CONTROL', JevResearchPolicy.Incumbent, 'paper-f3-ctrl-01', protocol, sha256('f3-srv'))
    const treatArm = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-f3-treat-01', protocol)
    const f3Reg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar,
      arms: { control: ctrlArm, treatment: treatArm },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const f3RegHash = hash(f3Reg)
    const decodeObsPayload = Schema.decodeUnknownSync(JevObservationSchema)(
      JSON.parse(JSON.stringify(observation.payload)),
    )
    const admit = makeAdmittedResponse()
    const veto = makeVetoResponse()
    const buildF3Input = (admitShort: boolean): PolicyComparisonReplayInput => ({
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: f3Reg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: sha256('f3-srv'),
      sessions: [
        {
          sessionDate,
          checkpoints: [
            {
              opportunityKey: 'f3-opp-1',
              observation: decodeObsPayload,
              exitPricesMicros: Object.fromEntries(protocol.candidateSymbols.map((sym) => [sym, '100500000'])),
              exitAt: '2026-12-29T14:55:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              ctrlArm.accountBindingHash,
              sessionDate,
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              treatArm.accountBindingHash,
              sessionDate,
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: [ctrlArm, treatArm].flatMap((arm) =>
        plan.featureContexts.map((ctx) => ({
          armId: arm.armId,
          sessionDate,
          opportunityKey: 'f3-opp-1',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: arm.policyMaterialHashes.protocolHash,
          response: ctx.order.tag === 'F3_W1A_S' && !admitShort ? veto : admit,
          startedAt: observedAt,
          completedAt: observedAt,
        })),
      ),
    })

    // Case A: unpaired (F3_W1A_L admitted, F3_W1A_S vetoed) -> native basket rejects unpaired leg.
    const unpairedReport = Result.getOrThrow(runPolicyComparisonReplay(buildF3Input(false), f3RegHash, base.artifacts))
    expect(unpairedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(unpairedReport.arms.control.sessions[0]?.executionCount).toBe(0)

    // Case B: balanced pair (both F3_W1A_L and F3_W1A_S admitted) -> both legs enter and exit.
    const pairedReport = Result.getOrThrow(runPolicyComparisonReplay(buildF3Input(true), f3RegHash, base.artifacts))
    expect(pairedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(pairedReport.arms.control.sessions[0]?.executionCount).toBe(4)
  })

  test('review fix (PRRT_kwDOLkRLus7LRsPz): protective-stop crossings close LONG/SHORT before later recovery and mark stale crossings incomplete', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))

    // Case A: LONG entry with profitable supplied exit ($103), intermediate stop-crossing quote ($99), then recovery ($103).
    const baseCp1Only: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                {
                  ...session.checkpoints[0]!,
                  exitAt: '2026-12-29T17:55:00.000Z',
                  exitPricesMicros: {
                    ...session.checkpoints[0]!.exitPricesMicros,
                    NVDA: '103000000',
                  },
                },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const noStopReport = Result.getOrThrow(
      runPolicyComparisonReplay(baseCp1Only, base.registrationHash, base.artifacts),
    )
    const cpMidStop = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:00.000Z',
                bidPrice: 99.0,
                askPrice: 99.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '888001',
              }
            : q,
        ),
    })
    const cpMidRecover = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:46:00.000Z',
                ingestedAt: '2026-12-29T17:46:00.000Z',
                bidPrice: 103.0,
                askPrice: 103.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '888002',
              }
            : q,
        ),
    })
    const longStopOutInput: PolicyComparisonReplayInput = {
      ...baseCp1Only,
      sessions: baseCp1Only.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                ...session.checkpoints,
                {
                  opportunityKey: 'opp-189-stop',
                  observation: decodeObs(cpMidStop),
                  exitPricesMicros: {},
                  exitAt: '2026-12-29T17:55:00.000Z',
                },
                {
                  opportunityKey: 'opp-195-recover',
                  observation: decodeObs(cpMidRecover),
                  exitPricesMicros: {},
                  exitAt: '2026-12-29T17:55:00.000Z',
                },
              ],
            }
          : session,
      ),
    }
    const longStopOutReport = Result.getOrThrow(
      runPolicyComparisonReplay(longStopOutInput, base.registrationHash, base.artifacts),
    )
    expect(longStopOutReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(longStopOutReport.arms.control.sessions[0]?.executionCount).toBe(
      noStopReport.arms.control.sessions[0]!.executionCount,
    )
    expect(BigInt(longStopOutReport.arms.control.totalNetProfitMicros!)).toBeLessThan(
      BigInt(noStopReport.arms.control.totalNetProfitMicros!),
    )

    // Case B: SHORT entry with profitable supplied exit ($97), intermediate stop-crossing ask ($102), then recovery ($97).
    const shortObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return -90
        if (symbol === 'AMD') return -65
        if (symbol === 'MSFT') return -80
        if (symbol === 'QQQ') return -45
        return -40
      },
    })
    const shortOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        shortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortObs.owned.verified, { ...shortOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const shortCtx = shortPlan.featureContexts.find((ctx) => ctx.order.side === 'SHORT')!
    const shortCtrl = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-stop-short-ctrl',
      candidateJevProtocolV60Document,
      sha256('stop-short-srv'),
    )
    const shortTreat = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-stop-short-treat',
      candidateJevProtocolV60Document,
    )
    const shortReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar: makeCalendarForDates(['2026-12-29']),
      arms: { control: shortCtrl, treatment: shortTreat },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const shortRegHash = hash(shortReg)
    const shortBaseInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: shortReg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: sha256('stop-short-srv'),
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'short-stop-180',
              observation: decodeObs(shortObs),
              exitPricesMicros: Object.fromEntries(
                candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '97000000']),
              ),
              exitAt: '2026-12-29T17:55:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              shortCtrl.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              shortTreat.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: shortPlan.featureContexts.map((ctx) => ({
        armId: 'CONTROL' as const,
        sessionDate: '2026-12-29' as const,
        opportunityKey: 'short-stop-180',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: shortCtrl.policyMaterialHashes.protocolHash,
        response: ctx.order.symbol === shortCtx.order.symbol ? makeAdmittedResponse() : makeVetoResponse(),
        startedAt: shortObs.observedAt,
        completedAt: shortObs.observedAt,
      })),
    }
    const shortNoStopReport = Result.getOrThrow(runPolicyComparisonReplay(shortBaseInput, shortRegHash, base.artifacts))
    expect(shortNoStopReport.arms.control.sessions[0]?.executionCount).toBe(2)

    const shortMidStop = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === shortCtx.order.symbol
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:00.000Z',
                bidPrice: 101.98,
                askPrice: 102.0,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '888003',
              }
            : q,
        ),
    })
    const shortMidRecover = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === shortCtx.order.symbol
            ? {
                ...q,
                eventAt: '2026-12-29T17:46:00.000Z',
                ingestedAt: '2026-12-29T17:46:00.000Z',
                bidPrice: 96.98,
                askPrice: 97.0,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '888004',
              }
            : q,
        ),
    })
    const shortStopOutReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        {
          ...shortBaseInput,
          sessions: shortBaseInput.sessions.map((session) => ({
            ...session,
            checkpoints: [
              ...session.checkpoints,
              {
                opportunityKey: 'short-189-stop',
                observation: decodeObs(shortMidStop),
                exitPricesMicros: {},
                exitAt: '2026-12-29T17:55:00.000Z',
              },
              {
                opportunityKey: 'short-195-recover',
                observation: decodeObs(shortMidRecover),
                exitPricesMicros: {},
                exitAt: '2026-12-29T17:55:00.000Z',
              },
            ],
          })),
        },
        shortRegHash,
        base.artifacts,
      ),
    )
    expect(shortStopOutReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(shortStopOutReport.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(BigInt(shortStopOutReport.arms.control.totalNetProfitMicros!)).toBeLessThan(
      BigInt(shortNoStopReport.arms.control.totalNetProfitMicros!),
    )

    // Case C: stale/late-ingested stop-crossing quote (eventAt 30s before ingestedAt > maximumQuoteAgeMs)
    // marks the comparison incomplete instead of fabricating a fill or allowing recovery.
    const cpStaleStop = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 31_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:30.000Z',
                bidPrice: 99.0,
                askPrice: 99.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '888005',
              }
            : q,
        ),
    })
    const staleStopReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        {
          ...baseCp1Only,
          sessions: baseCp1Only.sessions.map((session, sIdx) =>
            sIdx === 0
              ? {
                  ...session,
                  checkpoints: [
                    ...session.checkpoints,
                    {
                      opportunityKey: 'opp-189-stale-stop',
                      observation: decodeObs(cpStaleStop),
                      exitPricesMicros: {},
                      exitAt: '2026-12-29T17:55:00.000Z',
                    },
                  ],
                }
              : session,
          ),
        },
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(staleStopReport.verdict).toBe('INCONCLUSIVE')
    expect(staleStopReport.arms.control.sessions[0]?.complete).toBe(false)
    expect(staleStopReport.incompleteReasons.some((r) => r.code === 'ABSENT_PRICE' || r.code === 'MISSING_MARK')).toBe(
      true,
    )
  })

  test('review fix (PRRT_kwDOLkRLus7LR6bN): enforces frozen inferenceValidityMs deadline while retaining late-call costs', () => {
    const base = buildReplayFixture()
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt // 2026-12-29T17:31:01.000Z
    const cp1ObsQuotes = base.replayInput.sessions[0]!.checkpoints[0]!.observation.rows.quotes as readonly {
      readonly symbol: string
      readonly event_at: string
      readonly ask_price: string
    }[]
    let nvdaAskMicros = 0n
    let latestEventAt = ''
    for (const q of cp1ObsQuotes) {
      if (q.symbol !== 'NVDA') continue
      if (q.event_at >= latestEventAt) {
        latestEventAt = q.event_at
        nvdaAskMicros = BigInt(Math.round(Number(q.ask_price) * 1_000_000))
      }
    }
    const baseReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )
    const patchNvdaControl = (patch: Partial<PolicyComparisonReplayInput['retainedResponses'][number]>) => ({
      ...base.replayInput,
      retainedResponses: base.replayInput.retainedResponses.map((entry) =>
        entry.armId === 'CONTROL' &&
        entry.sessionDate === '2026-12-29' &&
        entry.opportunityKey === 'opp-180' &&
        entry.symbol === 'NVDA'
          ? { ...entry, ...patch }
          : entry,
      ),
    })

    // Sub-case A: +9.999s (strictly before 10s inferenceValidityMs deadline) executes cleanly.
    const beforeDeadline = patchNvdaControl({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:10.999Z',
      executedAt: '2026-12-29T17:31:10.999Z',
      executionPriceMicros: (nvdaAskMicros + 50_000n).toString(),
      executionPriceObservedAt: '2026-12-29T17:31:09.000Z',
    })
    const beforeReport = Result.getOrThrow(
      runPolicyComparisonReplay(beforeDeadline, base.registrationHash, base.artifacts),
    )
    expect(beforeReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(beforeReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount,
    )

    // Sub-case B: exact +10.000s deadline rejects as NO_TRADE while retaining paid call count and tariff cost.
    const atDeadline = patchNvdaControl({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:11.000Z',
      executedAt: '2026-12-29T17:31:11.000Z',
      executionPriceMicros: (nvdaAskMicros + 50_000n).toString(),
      executionPriceObservedAt: '2026-12-29T17:31:09.000Z',
    })
    const atDeadlineReport = Result.getOrThrow(
      runPolicyComparisonReplay(atDeadline, base.registrationHash, base.artifacts),
    )
    expect(atDeadlineReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(atDeadlineReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )
    expect(atDeadlineReport.arms.control.totalInferenceCalls).toBe(baseReport.arms.control.totalInferenceCalls)
    expect(atDeadlineReport.arms.control.totalTariffCostMicros).toBe(baseReport.arms.control.totalTariffCostMicros)

    // Sub-case C: minutes past deadline (17:35:00Z with fresh quote) rejects as NO_TRADE while retaining cost.
    const minutesLate = patchNvdaControl({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:35:00.000Z',
      executedAt: '2026-12-29T17:35:00.000Z',
      executionPriceMicros: (nvdaAskMicros + 50_000n).toString(),
      executionPriceObservedAt: '2026-12-29T17:34:58.000Z',
    })
    const minutesLateReport = Result.getOrThrow(
      runPolicyComparisonReplay(minutesLate, base.registrationHash, base.artifacts),
    )
    expect(minutesLateReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(minutesLateReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )
    expect(minutesLateReport.arms.control.totalInferenceCalls).toBe(baseReport.arms.control.totalInferenceCalls)
    expect(minutesLateReport.arms.control.totalTariffCostMicros).toBe(baseReport.arms.control.totalTariffCostMicros)

    // Sub-case D: completedAt before deadline (17:31:05Z), executedAt past deadline (17:31:13Z) rejects as NO_TRADE.
    const execPastDeadline = patchNvdaControl({
      startedAt: cp1Cutoff,
      completedAt: '2026-12-29T17:31:05.000Z',
      executedAt: '2026-12-29T17:31:13.000Z',
      executionPriceMicros: (nvdaAskMicros + 50_000n).toString(),
      executionPriceObservedAt: '2026-12-29T17:31:12.000Z',
    })
    const execPastReport = Result.getOrThrow(
      runPolicyComparisonReplay(execPastDeadline, base.registrationHash, base.artifacts),
    )
    expect(execPastReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(execPastReport.arms.control.sessions[0]?.executionCount).toBe(
      baseReport.arms.control.sessions[0]!.executionCount - 2,
    )
    expect(execPastReport.arms.control.totalInferenceCalls).toBe(baseReport.arms.control.totalInferenceCalls)
    expect(execPastReport.arms.control.totalTariffCostMicros).toBe(baseReport.arms.control.totalTariffCostMicros)
  })

  test('review fix (PRRT_kwDOLkRLus7LR6bP): resets session drawdown high-water at each session open while keeping cumulative peak', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))

    // Session 1 (2026-12-29): close cp1 at $101.00 (~$100k), then incur a verified $6,000 delayed fee so
    // session 1 drawdown (~$6,000) exceeds the 400bp session drawdown halt ($4,000) while staying below the
    // $16,867.37 account-wide maxDrawdownMicros ceiling. Session 2 (2026-12-30) opens around ~$94k and must
    // retain fresh session drawdown headroom (NOT be halted by day 1's peak equity).
    const s2SignalObs = makeRollingObservation({
      sessionDate: '2026-12-30',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    const s2Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        s2SignalObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const s2CtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, { ...s2Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const s2TreatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, {
        ...s2Opts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: base.registration.arms.control.accountId,
          researchAccountId: base.registration.arms.treatment.accountId,
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: base.registration.comparisonRule.maxPaidRequestsPerOpportunity,
        },
      }),
    )
    expect(s2CtrlPlan.featureContexts.length).toBeGreaterThan(0)

    const s1ExitAt101 = Object.fromEntries(
      candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '101000000']),
    )
    const resetInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                {
                  ...session.checkpoints[0]!,
                  exitPricesMicros: s1ExitAt101,
                  exitAt: '2026-12-29T17:55:00.000Z',
                },
              ],
              delayedFees: {
                control: [
                  {
                    feeEventId: 'fee-s1-dd-ctrl',
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '6000000000',
                    verified: true,
                    incurredAt: '2026-12-29T18:10:00.000Z',
                  },
                ],
                treatment: [
                  {
                    feeEventId: 'fee-s1-dd-treat',
                    armId: 'TREATMENT',
                    accountId: base.registration.arms.treatment.accountId,
                    amountMicros: '6000000000',
                    verified: true,
                    incurredAt: '2026-12-29T18:10:00.000Z',
                  },
                ],
              },
            }
          : {
              ...session,
              checkpoints: [
                {
                  opportunityKey: 's2-opp-180',
                  observation: decodeObs(s2SignalObs),
                  exitPricesMicros: Object.fromEntries(
                    candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '101500000']),
                  ),
                  exitAt: '2026-12-30T17:55:00.000Z',
                },
              ],
            },
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses.filter(
          (entry) => entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180',
        ),
        ...s2CtrlPlan.featureContexts.map((ctx) => ({
          armId: 'CONTROL' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.control.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
        ...s2TreatPlan.featureContexts.map((ctx) => ({
          armId: 'TREATMENT' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.treatment.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
      ],
    }
    const resetReport = Result.getOrThrow(runPolicyComparisonReplay(resetInput, base.registrationHash, base.artifacts))
    // Confirm day 1's drawdown exceeded 400bp session drawdown while staying below account-wide maxDrawdownMicros.
    const day1MaxDd = BigInt(resetReport.arms.control.sessions[0]!.maxDrawdownMicros!)
    expect(day1MaxDd).toBeGreaterThan(4_000_000_000n)
    expect(day1MaxDd).toBeLessThan(BigInt(base.registration.arms.control.riskPolicy.maxDrawdownMicros))
    expect(resetReport.arms.control.sessions[1]?.complete).toBe(true)
    expect(resetReport.arms.control.sessions[1]?.executionCount).toBeGreaterThan(0)
  })

  test('review fix (PRRT_kwDOLkRLus7LSIyF): executes native profit-target exits chronologically for LONG/SHORT and marks stale crossings incomplete', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))

    // Case A: LONG entry with muted supplied exit ($100.40), fresh intermediate target-crossing bid ($120.00 > +15% safety TP), then reversal ($100.40).
    const baseCp1Only: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                {
                  ...session.checkpoints[0]!,
                  exitAt: '2026-12-29T17:55:00.000Z',
                  exitPricesMicros: {
                    ...session.checkpoints[0]!.exitPricesMicros,
                    NVDA: '100400000',
                  },
                },
              ],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
      ),
    }
    const noTargetReport = Result.getOrThrow(
      runPolicyComparisonReplay(baseCp1Only, base.registrationHash, base.artifacts),
    )
    const cpMidTarget = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:00.000Z',
                bidPrice: 120.0,
                askPrice: 120.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '991001',
              }
            : q,
        ),
    })
    const cpMidReverse = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:46:00.000Z',
                ingestedAt: '2026-12-29T17:46:00.000Z',
                bidPrice: 100.4,
                askPrice: 100.42,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '991002',
              }
            : q,
        ),
    })
    const longTargetReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        {
          ...baseCp1Only,
          sessions: baseCp1Only.sessions.map((session, sIdx) =>
            sIdx === 0
              ? {
                  ...session,
                  checkpoints: [
                    ...session.checkpoints,
                    {
                      opportunityKey: 'opp-189-target',
                      observation: decodeObs(cpMidTarget),
                      exitPricesMicros: {},
                      exitAt: '2026-12-29T17:55:00.000Z',
                    },
                    {
                      opportunityKey: 'opp-195-reverse',
                      observation: decodeObs(cpMidReverse),
                      exitPricesMicros: {},
                      exitAt: '2026-12-29T17:55:00.000Z',
                    },
                  ],
                }
              : session,
          ),
        },
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(longTargetReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(longTargetReport.arms.control.sessions[0]?.executionCount).toBe(
      noTargetReport.arms.control.sessions[0]!.executionCount,
    )
    expect(BigInt(longTargetReport.arms.control.totalNetProfitMicros!)).toBeGreaterThan(
      BigInt(noTargetReport.arms.control.totalNetProfitMicros!),
    )

    // Case B: SHORT entry with muted supplied exit ($99.50), fresh intermediate target-crossing ask ($80.00 < -15% safety TP), then bounce ($99.50).
    const shortObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return -90
        if (symbol === 'AMD') return -65
        if (symbol === 'MSFT') return -80
        if (symbol === 'QQQ') return -45
        return -40
      },
    })
    const shortOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        shortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortObs.owned.verified, { ...shortOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const shortCtx = shortPlan.featureContexts.find((ctx) => ctx.order.side === 'SHORT')!
    const shortCtrl = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-tp-short-ctrl',
      candidateJevProtocolV60Document,
      sha256('tp-short-srv'),
    )
    const shortTreat = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-tp-short-treat',
      candidateJevProtocolV60Document,
    )
    const shortReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar: makeCalendarForDates(['2026-12-29']),
      arms: { control: shortCtrl, treatment: shortTreat },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const shortRegHash = hash(shortReg)
    const shortBaseInput: PolicyComparisonReplayInput = {
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: shortReg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      incumbentServingDigestAfter: sha256('tp-short-srv'),
      sessions: [
        {
          sessionDate: '2026-12-29',
          checkpoints: [
            {
              opportunityKey: 'short-tp-180',
              observation: decodeObs(shortObs),
              exitPricesMicros: Object.fromEntries(
                candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '99500000']),
              ),
              exitAt: '2026-12-29T17:55:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              shortCtrl.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              shortTreat.accountBindingHash,
              '2026-12-29',
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: shortPlan.featureContexts.map((ctx) => ({
        armId: 'CONTROL' as const,
        sessionDate: '2026-12-29' as const,
        opportunityKey: 'short-tp-180',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: shortCtrl.policyMaterialHashes.protocolHash,
        response: ctx.order.symbol === shortCtx.order.symbol ? makeAdmittedResponse() : makeVetoResponse(),
        startedAt: shortObs.observedAt,
        completedAt: shortObs.observedAt,
      })),
    }
    const shortNoTargetReport = Result.getOrThrow(
      runPolicyComparisonReplay(shortBaseInput, shortRegHash, base.artifacts),
    )
    expect(shortNoTargetReport.arms.control.sessions[0]?.executionCount).toBe(2)

    const shortMidTarget = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === shortCtx.order.symbol
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:00.000Z',
                bidPrice: 79.98,
                askPrice: 80.0,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '991003',
              }
            : q,
        ),
    })
    const shortMidBounce = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === shortCtx.order.symbol
            ? {
                ...q,
                eventAt: '2026-12-29T17:46:00.000Z',
                ingestedAt: '2026-12-29T17:46:00.000Z',
                bidPrice: 99.48,
                askPrice: 99.5,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '991004',
              }
            : q,
        ),
    })
    const shortTargetReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        {
          ...shortBaseInput,
          sessions: shortBaseInput.sessions.map((session) => ({
            ...session,
            checkpoints: [
              ...session.checkpoints,
              {
                opportunityKey: 'short-189-target',
                observation: decodeObs(shortMidTarget),
                exitPricesMicros: {},
                exitAt: '2026-12-29T17:55:00.000Z',
              },
              {
                opportunityKey: 'short-195-bounce',
                observation: decodeObs(shortMidBounce),
                exitPricesMicros: {},
                exitAt: '2026-12-29T17:55:00.000Z',
              },
            ],
          })),
        },
        shortRegHash,
        base.artifacts,
      ),
    )
    expect(shortTargetReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(shortTargetReport.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(BigInt(shortTargetReport.arms.control.totalNetProfitMicros!)).toBeGreaterThan(
      BigInt(shortNoTargetReport.arms.control.totalNetProfitMicros!),
    )

    // Case C: stale/late-ingested target-crossing quote marks comparison incomplete instead of fabricating a fill.
    const cpStaleTarget = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 31_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:30.000Z',
                bidPrice: 120.0,
                askPrice: 120.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '991005',
              }
            : q,
        ),
    })
    const staleTargetReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        {
          ...baseCp1Only,
          sessions: baseCp1Only.sessions.map((session, sIdx) =>
            sIdx === 0
              ? {
                  ...session,
                  checkpoints: [
                    ...session.checkpoints,
                    {
                      opportunityKey: 'opp-189-stale-target',
                      observation: decodeObs(cpStaleTarget),
                      exitPricesMicros: {},
                      exitAt: '2026-12-29T17:55:00.000Z',
                    },
                  ],
                }
              : session,
          ),
        },
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(staleTargetReport.verdict).toBe('INCONCLUSIVE')
    expect(staleTargetReport.arms.control.sessions[0]?.complete).toBe(false)
    expect(
      staleTargetReport.incompleteReasons.some((r) => r.code === 'ABSENT_PRICE' || r.code === 'MISSING_MARK'),
    ).toBe(true)
  })

  test('review fix (PRRT_kwDOLkRLus7LST8Y): reconstructs arm-local session reentry history and post-stop cooldowns', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const controlArm = base.registration.arms.control
    const treatmentArm = base.registration.arms.treatment

    // Baseline check: two profitable LONG checkpoints (opp-180, opp-210) => 3 symbols * 2 fills * 2 checkpoints = 12.
    const baselineReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )
    expect(baselineReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(baselineReport.arms.control.sessions[0]?.executionCount).toBe(12)

    // Case 1: Losing close on NVDA at cp1 blocks NVDA reentry at cp2, while profitable MSFT/QQQ still reenter.
    const losingNvdaInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0
                  ? {
                      ...cp,
                      exitPricesMicros: {
                        ...cp.exitPricesMicros,
                        NVDA: '100400000',
                      },
                    }
                  : cp,
              ),
            }
          : session,
      ),
    }
    const losingNvdaReport = Result.getOrThrow(
      runPolicyComparisonReplay(losingNvdaInput, base.registrationHash, base.artifacts),
    )
    expect(losingNvdaReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(losingNvdaReport.arms.control.sessions[0]?.executionCount).toBe(10)

    // Case 2: Two completed profitable round trips cap the 3rd reentry attempt on the same symbols.
    const s1m195 = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 195,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    const s1m195Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(s1m195.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const s1m195CtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s1m195.owned.verified, { ...s1m195Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const s1m195TreatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s1m195.owned.verified, {
        ...s1m195Opts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: controlArm.accountId,
          researchAccountId: treatmentArm.accountId,
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: base.registration.comparisonRule.maxPaidRequestsPerOpportunity,
        },
      }),
    )
    const profitableExits = Object.fromEntries(
      candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, sym === 'AMD' ? '103000000' : '101500000']),
    )
    const threeRoundTripsInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T17:40:00.000Z' },
                {
                  opportunityKey: 'opp-195',
                  observation: decodeObs(s1m195),
                  exitPricesMicros: profitableExits,
                  exitAt: '2026-12-29T18:00:00.000Z',
                },
                { ...session.checkpoints[1]!, exitAt: '2026-12-29T19:00:00.000Z' },
              ],
            }
          : session,
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses,
        ...s1m195CtrlPlan.featureContexts.map((ctx) => ({
          armId: 'CONTROL' as const,
          sessionDate: '2026-12-29' as const,
          opportunityKey: 'opp-195',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: controlArm.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s1m195.observedAt,
          completedAt: s1m195.observedAt,
        })),
        ...s1m195TreatPlan.featureContexts.map((ctx) => ({
          armId: 'TREATMENT' as const,
          sessionDate: '2026-12-29' as const,
          opportunityKey: 'opp-195',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: treatmentArm.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s1m195.observedAt,
          completedAt: s1m195.observedAt,
        })),
      ],
    }
    const threeRoundTripsReport = Result.getOrThrow(
      runPolicyComparisonReplay(threeRoundTripsInput, base.registrationHash, base.artifacts),
    )
    expect(threeRoundTripsReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(threeRoundTripsReport.arms.control.sessions[0]?.executionCount).toBe(12)

    // Case 3: Opposite-side close blocks reversal reentry (cp1 LONG -> cp2 SHORT on overlapping symbol).
    const cp1ObsCtrl = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          protocol: candidateJevProtocolV60Document,
          retFor: (symbol) => {
            if (symbol === 'NVDA') return 90
            if (symbol === 'MSFT') return 60
            if (symbol === 'QQQ') return 45
            return 0
          },
        }).owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const cp1CtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          protocol: candidateJevProtocolV60Document,
          retFor: (symbol) => {
            if (symbol === 'NVDA') return 90
            if (symbol === 'MSFT') return 60
            if (symbol === 'QQQ') return 45
            return 0
          },
        }).owned.verified,
        { ...cp1ObsCtrl, featureFlags: OBSERVED_FLAGS },
      ),
    )
    const cp1LongSymbols = new Set(cp1CtrlPlan.featureContexts.map((ctx) => ctx.order.symbol))
    const revShortObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 210,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return -90
        if (symbol === 'AMD') return -65
        if (symbol === 'MSFT') return -80
        if (symbol === 'QQQ') return -45
        return -40
      },
    })
    const revShortOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        revShortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const revShortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(revShortObs.owned.verified, { ...revShortOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const revOverlapSymbols = revShortPlan.featureContexts
      .filter((ctx) => ctx.order.side === 'SHORT' && cp1LongSymbols.has(ctx.order.symbol))
      .map((ctx) => ctx.order.symbol)
    expect(revOverlapSymbols.length).toBeGreaterThan(0)
    const cp1ClosedTrips = [...cp1LongSymbols].map((symbol) => ({
      symbol,
      side: 'LONG' as const,
      netPnlMicros: '1000000',
      closedAt: '2026-12-29T17:55:00.000Z',
    }))
    const revShortWithHistoryOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        revShortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS, sessionClosedRoundTrips: cp1ClosedTrips },
        'verified',
      ),
    )
    const revShortWithHistoryPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(revShortObs.owned.verified, {
        ...revShortWithHistoryOpts,
        featureFlags: OBSERVED_FLAGS,
        sessionClosedRoundTrips: cp1ClosedTrips,
      }),
    )
    // Confirm every overlapping symbol from cp1 LONG is blocked from SHORT reversal reentry.
    expect(
      revShortWithHistoryPlan.featureContexts.some(
        (ctx) => ctx.order.side === 'SHORT' && cp1LongSymbols.has(ctx.order.symbol),
      ),
    ).toBe(false)
    const reversalInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                { ...session.checkpoints[0]!, exitAt: '2026-12-29T17:55:00.000Z' },
                {
                  opportunityKey: 'opp-210',
                  observation: decodeObs(revShortObs),
                  exitPricesMicros: Object.fromEntries(
                    candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '99500000']),
                  ),
                  exitAt: '2026-12-29T19:00:00.000Z',
                },
              ],
            }
          : session,
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses.filter(
          (entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'),
        ),
        ...revShortWithHistoryPlan.featureContexts.map((ctx) => ({
          armId: 'CONTROL' as const,
          sessionDate: '2026-12-29' as const,
          opportunityKey: 'opp-210',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: controlArm.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: revShortObs.observedAt,
          completedAt: revShortObs.observedAt,
        })),
      ],
    }
    const reversalReport = Result.getOrThrow(
      runPolicyComparisonReplay(reversalInput, base.registrationHash, base.artifacts),
    )
    expect(reversalReport.arms.control.sessions[0]?.complete).toBe(true)
    const cp1ExecCount = cp1CtrlPlan.featureContexts.length * 2
    expect(reversalReport.arms.control.sessions[0]?.executionCount).toBe(
      cp1ExecCount + revShortWithHistoryPlan.featureContexts.length * 2,
    )

    // Case 4a: Source-account sessionStoppedSides is stripped and does not block isolated arm entries.
    const sourceStoppedInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: session.checkpoints.map((cp, cIdx) =>
                cIdx === 0
                  ? {
                      ...cp,
                      observation: Schema.decodeUnknownSync(JevObservationSchema)({
                        ...cp.observation,
                        portfolio: {
                          ...cp.observation.portfolio,
                          sessionStoppedSides: [
                            { symbol: 'NVDA', side: 'LONG', stoppedAt: '2026-12-29T17:00:00.000Z' },
                          ],
                        },
                      }),
                    }
                  : cp,
              ),
            }
          : session,
      ),
    }
    const sourceStoppedReport = Result.getOrThrow(
      runPolicyComparisonReplay(sourceStoppedInput, base.registrationHash, base.artifacts),
    )
    expect(sourceStoppedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(sourceStoppedReport.arms.control.sessions[0]?.executionCount).toBe(12)

    // Case 4b: Simulated protective-stop exit on NVDA populates sessionStoppedSides and blocks reentry at cp2.
    const cpStopNvda = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 189,
      observedAtOffsetMs: 1_000,
      protocol: candidateJevProtocolV60Document,
      retFor: () => 0,
      quoteOverride: (quotes) =>
        quotes.map((q) =>
          q.symbol === 'NVDA'
            ? {
                ...q,
                eventAt: '2026-12-29T17:40:00.000Z',
                ingestedAt: '2026-12-29T17:40:00.000Z',
                bidPrice: 98.0,
                askPrice: 98.02,
                bidSize: 5_000,
                askSize: 5_000,
                sourceOffset: '992001',
              }
            : q,
        ),
    })
    const stoppedReentryInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [
                ...session.checkpoints,
                {
                  opportunityKey: 'opp-189-stop',
                  observation: decodeObs(cpStopNvda),
                  exitPricesMicros: {},
                  exitAt: '2026-12-29T17:55:00.000Z',
                },
              ],
            }
          : session,
      ),
    }
    const stoppedReentryReport = Result.getOrThrow(
      runPolicyComparisonReplay(stoppedReentryInput, base.registrationHash, base.artifacts),
    )
    expect(stoppedReentryReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(stoppedReentryReport.arms.control.sessions[0]?.executionCount).toBe(10)
  }, 60_000)

  test('review fix (PRRT_kwDOLkRLus7LST8c): derives session drawdown halt memory from isolated arm instead of source account', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const baselineReport = Result.getOrThrow(
      runPolicyComparisonReplay(base.replayInput, base.registrationHash, base.artifacts),
    )

    // Case 1: Source-account priorDenial=true and maxDrawdownBpsFloor=400 are ignored by isolated replay arms.
    const contaminatedDdInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session) => ({
        ...session,
        checkpoints: session.checkpoints.map((cp) =>
          cp.observation.portfolio.purpose !== JevPurpose.Entry ||
          cp.observation.portfolio.entryRiskBudget === undefined
            ? cp
            : {
                ...cp,
                observation: Schema.decodeUnknownSync(JevObservationSchema)({
                  ...cp.observation,
                  portfolio: {
                    ...cp.observation.portfolio,
                    entryRiskBudget: {
                      ...cp.observation.portfolio.entryRiskBudget,
                      sessionDrawdown: {
                        ...cp.observation.portfolio.entryRiskBudget.sessionDrawdown,
                        priorDenial: true,
                        maxDrawdownBpsFloor: 400,
                      },
                    },
                  },
                }),
              },
        ),
      })),
    }
    const contaminatedDdReport = Result.getOrThrow(
      runPolicyComparisonReplay(contaminatedDdInput, base.registrationHash, base.artifacts),
    )
    expect(contaminatedDdReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(contaminatedDdReport.arms.control.sessions[0]?.executionCount).toBe(
      baselineReport.arms.control.sessions[0]!.executionCount,
    )
    expect(contaminatedDdReport.arms.control.totalNetProfitMicros).toBe(
      baselineReport.arms.control.totalNetProfitMicros,
    )

    // Case 2: Isolated arm incurring >= 400bp drawdown in Session 1 halts remaining Session 1 entries, then resets in Session 2.
    const s2SignalObs = makeRollingObservation({
      sessionDate: '2026-12-30',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    const s2Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        s2SignalObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const s2CtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, { ...s2Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const s2TreatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, {
        ...s2Opts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: base.registration.arms.control.accountId,
          researchAccountId: base.registration.arms.treatment.accountId,
          questionPolicyHash: candidateJevProtocolV60Document.entryQuestionPolicyHash,
          maxPaidRequestsPerOpportunity: base.registration.comparisonRule.maxPaidRequestsPerOpportunity,
        },
      }),
    )
    const s1HaltedInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              delayedFees: {
                control: [
                  {
                    feeEventId: 'fee-s1-halt-ctrl',
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '5000000000',
                    verified: true,
                    incurredAt: '2026-12-29T17:56:00.000Z',
                  },
                ],
                treatment: [],
              },
            }
          : {
              ...session,
              checkpoints: [
                {
                  opportunityKey: 's2-opp-180',
                  observation: decodeObs(s2SignalObs),
                  exitPricesMicros: Object.fromEntries(
                    candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '101500000']),
                  ),
                  exitAt: '2026-12-30T17:55:00.000Z',
                },
              ],
            },
      ),
      retainedResponses: [
        ...base.replayInput.retainedResponses.filter((entry) => entry.sessionDate === '2026-12-29'),
        ...s2CtrlPlan.featureContexts.map((ctx) => ({
          armId: 'CONTROL' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.control.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
        ...s2TreatPlan.featureContexts.map((ctx) => ({
          armId: 'TREATMENT' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.treatment.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
      ],
    }
    const s1HaltedReport = Result.getOrThrow(
      runPolicyComparisonReplay(s1HaltedInput, base.registrationHash, base.artifacts),
    )
    expect(s1HaltedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(s1HaltedReport.arms.control.sessions[0]?.executionCount).toBe(6)
    expect(s1HaltedReport.arms.treatment.sessions[0]?.executionCount).toBe(12)
    expect(s1HaltedReport.arms.control.sessions[1]?.complete).toBe(true)
    expect(s1HaltedReport.arms.control.sessions[1]?.executionCount).toBeGreaterThan(0)
  }, 60_000)

  test('review fix (PRRT_kwDOLkRLus7LSYiS): rechecks execution-time arm risk and resizes or halts deferred entries at fill time', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt // 2026-12-29T17:31:01.000Z
    const cp1ObsQuotes = base.replayInput.sessions[0]!.checkpoints[0]!.observation.rows.quotes
    const obsAskMicrosBySymbol = (symbol: string): bigint => {
      let best: { readonly event_at: string; readonly ask_price: string } | undefined
      for (const q of cp1ObsQuotes as readonly {
        readonly symbol: string
        readonly event_at: string
        readonly ask_price: string
      }[]) {
        if (q.symbol !== symbol) continue
        if (best === undefined || q.event_at >= best.event_at) best = q
      }
      if (best === undefined) throw new Error(`Missing observation quote for ${symbol}`)
      return BigInt(Math.round(Number(best.ask_price) * 1_000_000))
    }

    const deferredBaseInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: base.replayInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              checkpoints: [{ ...session.checkpoints[0]!, exitAt: '2026-12-29T17:55:00.000Z' }],
            }
          : session,
      ),
      retainedResponses: base.replayInput.retainedResponses
        .filter((entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'))
        .map((entry) =>
          entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
            ? {
                ...entry,
                startedAt: cp1Cutoff,
                completedAt: '2026-12-29T17:31:08.000Z',
                executedAt: '2026-12-29T17:31:08.000Z',
                executionPriceMicros: (obsAskMicrosBySymbol(entry.symbol) + 50_000n).toString(),
                executionPriceObservedAt: '2026-12-29T17:31:07.000Z',
              }
            : entry,
        ),
    }

    // Baseline: deferred CONTROL entries execute all 3 legs at 17:31:08Z with no intervening shock.
    const baselineReport = Result.getOrThrow(
      runPolicyComparisonReplay(deferredBaseInput, base.registrationHash, base.artifacts),
    )
    expect(baselineReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(baselineReport.arms.control.sessions[0]?.executionCount).toBe(6)
    const baselineTurnover = BigInt(baselineReport.arms.control.sessions[0]!.turnoverNotionalMicros!)
    expect(baselineTurnover).toBeGreaterThan(0n)

    // Case 1: Intervening $5,000 (500bp >= 400bp) delayed fee at 17:31:05Z halts all deferred entries at 17:31:08Z.
    const haltFeeInput: PolicyComparisonReplayInput = {
      ...deferredBaseInput,
      sessions: deferredBaseInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              delayedFees: {
                control: [
                  {
                    feeEventId: 'fee-deferred-halt-ctrl',
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '5000000000',
                    verified: true,
                    incurredAt: '2026-12-29T17:31:05.000Z',
                  },
                ],
                treatment: [],
              },
            }
          : session,
      ),
    }
    const haltFeeReport = Result.getOrThrow(
      runPolicyComparisonReplay(haltFeeInput, base.registrationHash, base.artifacts),
    )
    expect(haltFeeReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(haltFeeReport.arms.control.sessions[0]?.executionCount).toBe(0)
    expect(haltFeeReport.arms.treatment.sessions[0]?.executionCount).toBe(6)

    // Case 2: Intervening $3,500 (350bp < 400bp) delayed fee leaves ~$500 session headroom -> execution-time downsizing.
    const partialFeeInput: PolicyComparisonReplayInput = {
      ...deferredBaseInput,
      sessions: deferredBaseInput.sessions.map((session, sIdx) =>
        sIdx === 0
          ? {
              ...session,
              delayedFees: {
                control: [
                  {
                    feeEventId: 'fee-deferred-partial-ctrl',
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '3500000000',
                    verified: true,
                    incurredAt: '2026-12-29T17:31:05.000Z',
                  },
                ],
                treatment: [],
              },
            }
          : session,
      ),
    }
    const partialFeeReport = Result.getOrThrow(
      runPolicyComparisonReplay(partialFeeInput, base.registrationHash, base.artifacts),
    )
    expect(partialFeeReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(partialFeeReport.arms.control.sessions[0]?.executionCount).toBeGreaterThan(0)
    const partialTurnover = BigInt(partialFeeReport.arms.control.sessions[0]!.turnoverNotionalMicros!)
    expect(partialTurnover).toBeLessThan(baselineTurnover)

    // Case 3: Intervening stop-out loss on MSFT+QQQ at 17:31:06Z consumes risk headroom and halts NVDA's deferred fill at 17:31:08Z.
    const cp1bObs = makeRollingObservation({
      sessionDate: '2026-12-29',
      minute: 180,
      observedAtOffsetMs: 4_000,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 60
        if (symbol === 'QQQ') return 45
        return 0
      },
      quoteOverride: (quotes) =>
        quotes.map((q) => ({
          ...q,
          eventAt: '2026-12-29T17:31:03.000Z',
          ingestedAt: '2026-12-29T17:31:03.000Z',
          sourceOffset: String(900_000 + Number(q.sourceOffset || 0)),
        })),
    })
    const cp1bOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(cp1bObs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const cp1bCtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(cp1bObs.owned.verified, { ...cp1bOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const makeCp1cObs = (msftQqqBid: number, sourceOffsetBase: number) =>
      makeRollingObservation({
        sessionDate: '2026-12-29',
        minute: 180,
        observedAtOffsetMs: 6_000,
        protocol: candidateJevProtocolV60Document,
        retFor: () => 0,
        quoteOverride: (quotes) =>
          quotes.map((q) =>
            q.symbol === 'MSFT' || q.symbol === 'QQQ'
              ? {
                  ...q,
                  eventAt: '2026-12-29T17:31:06.000Z',
                  ingestedAt: '2026-12-29T17:31:06.000Z',
                  bidPrice: msftQqqBid,
                  askPrice: msftQqqBid + 0.02,
                  bidSize: 5_000,
                  askSize: 5_000,
                  sourceOffset: String(sourceOffsetBase + Number(q.sourceOffset || 0)),
                }
              : {
                  ...q,
                  eventAt: '2026-12-29T17:31:06.000Z',
                  ingestedAt: '2026-12-29T17:31:06.000Z',
                  sourceOffset: String(sourceOffsetBase + Number(q.sourceOffset || 0)),
                },
          ),
      })
    const buildStopLossCase = (msftQqqBid: number, sourceOffsetBase: number): PolicyComparisonReplayInput => {
      const cp1cObs = makeCp1cObs(msftQqqBid, sourceOffsetBase)
      return {
        ...base.replayInput,
        sessions: base.replayInput.sessions.map((session, sIdx) =>
          sIdx === 0
            ? {
                ...session,
                checkpoints: [
                  { ...session.checkpoints[0]!, exitAt: '2026-12-29T17:55:00.000Z' },
                  {
                    opportunityKey: 'opp-180-b',
                    observation: decodeObs(cp1bObs),
                    exitPricesMicros: session.checkpoints[0]!.exitPricesMicros,
                    exitAt: '2026-12-29T17:55:00.000Z',
                  },
                  {
                    opportunityKey: 'opp-180-c',
                    observation: decodeObs(cp1cObs),
                    exitPricesMicros: {},
                    exitAt: '2026-12-29T17:55:00.000Z',
                  },
                ],
              }
            : session,
        ),
        retainedResponses: [
          ...base.replayInput.retainedResponses
            .filter((entry) => !(entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-210'))
            .map((entry) =>
              entry.armId === 'CONTROL' && entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180'
                ? {
                    ...entry,
                    response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
                    startedAt: cp1Cutoff,
                    completedAt: '2026-12-29T17:31:08.000Z',
                    executedAt: '2026-12-29T17:31:08.000Z',
                    executionPriceMicros: (obsAskMicrosBySymbol(entry.symbol) + 50_000n).toString(),
                    executionPriceObservedAt: '2026-12-29T17:31:07.000Z',
                  }
                : entry,
            ),
          ...cp1bCtrlPlan.featureContexts.map((ctx) => ({
            armId: 'CONTROL' as const,
            sessionDate: '2026-12-29' as const,
            opportunityKey: 'opp-180-b',
            symbol: ctx.order.symbol,
            side: ctx.order.side,
            protocolHash: base.registration.arms.control.policyMaterialHashes.protocolHash,
            response: ctx.order.symbol === 'NVDA' ? makeVetoResponse() : makeAdmittedResponse(),
            startedAt: cp1bObs.observedAt,
            completedAt: cp1bObs.observedAt,
          })),
        ],
      }
    }

    const flatOtherPositionsReport = Result.getOrThrow(
      runPolicyComparisonReplay(buildStopLossCase(101.0, 950_000), base.registrationHash, base.artifacts),
    )
    expect(flatOtherPositionsReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(flatOtherPositionsReport.arms.control.sessions[0]?.executionCount).toBe(6)

    const stoppedOtherPositionsReport = Result.getOrThrow(
      runPolicyComparisonReplay(buildStopLossCase(70.0, 960_000), base.registrationHash, base.artifacts),
    )
    expect(stoppedOtherPositionsReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(stoppedOtherPositionsReport.arms.control.sessions[0]?.executionCount).toBe(4)
  }, 60_000)

  test('review fix (PRRT_kwDOLkRLus7LSkAZ): applyExactQuoteSnapshotAt compares same-timestamp quote offsets numerically', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))

    const makeNvdaQuoteObs = (options: {
      readonly observedAtOffsetMs: number
      readonly eventAt: string
      readonly ingestedAt: string
      readonly bidPrice: number
      readonly askPrice: number
      readonly sourceOffset: string
    }) =>
      decodeObs(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          observedAtOffsetMs: options.observedAtOffsetMs,
          protocol: candidateJevProtocolV60Document,
          retFor: () => 0,
          quoteOverride: (quotes) => {
            const nvdaIndices = quotes.flatMap((q, idx) => (q.symbol === 'NVDA' ? [idx] : []))
            const targetIdx = nvdaIndices.at(-1)
            return quotes.map((q, idx) =>
              idx === targetIdx
                ? {
                    ...q,
                    eventAt: options.eventAt,
                    ingestedAt: options.ingestedAt,
                    bidPrice: options.bidPrice,
                    askPrice: options.askPrice,
                    bidSize: 5_000,
                    askSize: 5_000,
                    sourceOffset: options.sourceOffset,
                  }
                : { ...q, sourceOffset: String(1_000_000 + idx) },
            )
          },
        }),
      )

    const withMidCheckpoints = (
      extra: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][],
    ): PolicyComparisonReplayInput =>
      singleWindowInput(base, {
        extraCheckpoints: extra,
        exitAt: '2026-12-29T17:55:00.000Z',
        controlOnly: true,
        patchControl: (entry) => ({
          ...entry,
          response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
        }),
      })

    // Same event_at and same ingested_at: offset '10' (stop-crossing) must outrank offset '9' (non-crossing).
    const cp9 = {
      opportunityKey: 'opp-180-off9',
      observation: makeNvdaQuoteObs({
        observedAtOffsetMs: 5_000,
        eventAt: '2026-12-29T17:31:05.000Z',
        ingestedAt: '2026-12-29T17:31:05.000Z',
        bidPrice: 100.9,
        askPrice: 100.92,
        sourceOffset: '9',
      }),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    const cp10Same = {
      opportunityKey: 'opp-180-off10',
      observation: makeNvdaQuoteObs({
        observedAtOffsetMs: 5_000,
        eventAt: '2026-12-29T17:31:05.000Z',
        ingestedAt: '2026-12-29T17:31:05.000Z',
        bidPrice: 95.0,
        askPrice: 95.02,
        sourceOffset: '10',
      }),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    // Same event_at, offset '10' ingested slightly later after '9' is already lastAppliedMarkQuote.
    const cp10Later = {
      opportunityKey: 'opp-180-off10-later',
      observation: makeNvdaQuoteObs({
        observedAtOffsetMs: 6_000,
        eventAt: '2026-12-29T17:31:05.000Z',
        ingestedAt: '2026-12-29T17:31:06.000Z',
        bidPrice: 95.0,
        askPrice: 95.02,
        sourceOffset: '10',
      }),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }

    const only9Report = Result.getOrThrow(
      runPolicyComparisonReplay(withMidCheckpoints([cp9]), base.registrationHash, base.artifacts),
    )
    const only10Report = Result.getOrThrow(
      runPolicyComparisonReplay(withMidCheckpoints([cp10Same]), base.registrationHash, base.artifacts),
    )
    const bothSameReport = Result.getOrThrow(
      runPolicyComparisonReplay(withMidCheckpoints([cp9, cp10Same]), base.registrationHash, base.artifacts),
    )
    const bothLaterReport = Result.getOrThrow(
      runPolicyComparisonReplay(withMidCheckpoints([cp9, cp10Later]), base.registrationHash, base.artifacts),
    )

    expect(only9Report.arms.control.sessions[0]?.complete).toBe(true)
    expect(only10Report.arms.control.sessions[0]?.complete).toBe(true)
    expect(BigInt(only10Report.arms.control.sessions[0]!.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(only9Report.arms.control.sessions[0]!.maxDrawdownMicros!),
    )
    expect(bothSameReport.arms.control.sessions[0]?.maxDrawdownMicros).toBe(
      only10Report.arms.control.sessions[0]?.maxDrawdownMicros,
    )
    expect(bothSameReport.arms.control.totalNetProfitMicros).toBe(only10Report.arms.control.totalNetProfitMicros)
    expect(bothLaterReport.arms.control.sessions[0]?.maxDrawdownMicros).toBe(
      only10Report.arms.control.sessions[0]?.maxDrawdownMicros,
    )
    expect(bothLaterReport.arms.control.totalNetProfitMicros).toBe(only10Report.arms.control.totalNetProfitMicros)
  })

  test('review fix (PRRT_kwDOLkRLus7LSkAZ): findFreshCausalQuote selects higher numeric offset for delayed entry', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt

    const makeNvdaQuoteObs = (options: {
      readonly bidPrice: number
      readonly askPrice: number
      readonly sourceOffset: string
    }) =>
      decodeObs(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          observedAtOffsetMs: 4_000,
          protocol: candidateJevProtocolV60Document,
          retFor: () => 0,
          quoteOverride: (quotes) => {
            const nvdaIndices = quotes.flatMap((q, idx) => (q.symbol === 'NVDA' ? [idx] : []))
            const targetIdx = nvdaIndices.at(-1)
            return quotes.map((q, idx) =>
              idx === targetIdx
                ? {
                    ...q,
                    eventAt: '2026-12-29T17:31:04.000Z',
                    ingestedAt: '2026-12-29T17:31:04.000Z',
                    bidPrice: options.bidPrice,
                    askPrice: options.askPrice,
                    bidSize: 5_000,
                    askSize: 5_000,
                    sourceOffset: options.sourceOffset,
                  }
                : { ...q, sourceOffset: String(1_000_000 + idx) },
            )
          },
        }),
      )

    const deferredWithQuotes = (
      extra: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][],
    ): PolicyComparisonReplayInput =>
      singleWindowInput(base, {
        extraCheckpoints: extra,
        exitAt: '2026-12-29T17:55:00.000Z',
        controlOnly: true,
        patchControl: (entry) => ({
          ...entry,
          response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
          startedAt: cp1Cutoff,
          completedAt: '2026-12-29T17:31:05.000Z',
          executedAt: '2026-12-29T17:31:05.000Z',
        }),
      })

    const ecp9 = {
      opportunityKey: 'opp-180-eq9',
      observation: makeNvdaQuoteObs({ bidPrice: 100.88, askPrice: 100.9, sourceOffset: '9' }),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    const ecp10 = {
      opportunityKey: 'opp-180-eq10',
      observation: makeNvdaQuoteObs({ bidPrice: 100.93, askPrice: 100.95, sourceOffset: '10' }),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    const entry9Report = Result.getOrThrow(
      runPolicyComparisonReplay(deferredWithQuotes([ecp9]), base.registrationHash, base.artifacts),
    )
    const entry10Report = Result.getOrThrow(
      runPolicyComparisonReplay(deferredWithQuotes([ecp10]), base.registrationHash, base.artifacts),
    )
    const entryBothReport = Result.getOrThrow(
      runPolicyComparisonReplay(deferredWithQuotes([ecp9, ecp10]), base.registrationHash, base.artifacts),
    )

    expect(entry9Report.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(entry10Report.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(entry10Report.arms.control.sessions[0]?.turnoverNotionalMicros).not.toBe(
      entry9Report.arms.control.sessions[0]?.turnoverNotionalMicros,
    )
    expect(entryBothReport.arms.control.sessions[0]?.turnoverNotionalMicros).toBe(
      entry10Report.arms.control.sessions[0]?.turnoverNotionalMicros,
    )
    expect(entryBothReport.arms.control.totalNetProfitMicros).toBe(entry10Report.arms.control.totalNetProfitMicros)
  })

  test('review fix (PRRT_kwDOLkRLus7LSkAb): derives daily loss and drawdown caps from registered arm riskPolicy', () => {
    const base = buildReplayFixture()
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt
    const cp1ObsQuotes = base.replayInput.sessions[0]!.checkpoints[0]!.observation.rows.quotes
    const obsAskMicrosBySymbol = (symbol: string): bigint => {
      let best: { readonly event_at: string; readonly ask_price: string } | undefined
      for (const q of cp1ObsQuotes as readonly {
        readonly symbol: string
        readonly event_at: string
        readonly ask_price: string
      }[]) {
        if (q.symbol !== symbol) continue
        if (best === undefined || q.event_at >= best.event_at) best = q
      }
      if (best === undefined) throw new Error(`Missing observation quote for ${symbol}`)
      return BigInt(Math.round(Number(best.ask_price) * 1_000_000))
    }

    const withTinySourceCaps = (input: PolicyComparisonReplayInput): PolicyComparisonReplayInput => ({
      ...input,
      sessions: input.sessions.map((session) => ({
        ...session,
        checkpoints: session.checkpoints.map((cp) =>
          cp.observation.portfolio.purpose !== JevPurpose.Entry
            ? cp
            : {
                ...cp,
                observation: Schema.decodeUnknownSync(JevObservationSchema)({
                  ...cp.observation,
                  portfolio: {
                    ...cp.observation.portfolio,
                    entryRiskBudget: {
                      ...cp.observation.portfolio.entryRiskBudget!,
                      maxDailyLossMicros: '1',
                      maxDrawdownMicros: '1',
                    },
                  },
                }),
              },
        ),
      })),
    })

    // Immediate entries ignore tiny source maxDailyLossMicros / maxDrawdownMicros.
    const immBaseInput = singleWindowInput(base, { controlOnly: true })
    const baselineReport = Result.getOrThrow(
      runPolicyComparisonReplay(immBaseInput, base.registrationHash, base.artifacts),
    )
    const tinyCapsReport = Result.getOrThrow(
      runPolicyComparisonReplay(withTinySourceCaps(immBaseInput), base.registrationHash, base.artifacts),
    )
    expect(tinyCapsReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(tinyCapsReport.arms.control.sessions[0]?.executionCount).toBe(
      baselineReport.arms.control.sessions[0]!.executionCount,
    )
    expect(tinyCapsReport.arms.control.sessions[0]?.turnoverNotionalMicros).toBe(
      baselineReport.arms.control.sessions[0]!.turnoverNotionalMicros,
    )
    expect(tinyCapsReport.arms.control.totalNetProfitMicros).toBe(baselineReport.arms.control.totalNetProfitMicros)

    // Deferred execution-time entries also ignore tiny source caps.
    const deferredBaseInput = singleWindowInput(base, {
      exitAt: '2026-12-29T17:55:00.000Z',
      controlOnly: true,
      patchControl: (entry) => ({
        ...entry,
        startedAt: cp1Cutoff,
        completedAt: '2026-12-29T17:31:08.000Z',
        executedAt: '2026-12-29T17:31:08.000Z',
        executionPriceMicros: (obsAskMicrosBySymbol(entry.symbol) + 50_000n).toString(),
        executionPriceObservedAt: '2026-12-29T17:31:07.000Z',
      }),
    })
    const deferredBaselineReport = Result.getOrThrow(
      runPolicyComparisonReplay(deferredBaseInput, base.registrationHash, base.artifacts),
    )
    const deferredTinyCapsReport = Result.getOrThrow(
      runPolicyComparisonReplay(withTinySourceCaps(deferredBaseInput), base.registrationHash, base.artifacts),
    )
    expect(deferredTinyCapsReport.arms.control.sessions[0]?.executionCount).toBe(
      deferredBaselineReport.arms.control.sessions[0]!.executionCount,
    )
    expect(deferredTinyCapsReport.arms.control.sessions[0]?.turnoverNotionalMicros).toBe(
      deferredBaselineReport.arms.control.sessions[0]!.turnoverNotionalMicros,
    )
    expect(deferredTinyCapsReport.arms.control.totalNetProfitMicros).toBe(
      deferredBaselineReport.arms.control.totalNetProfitMicros,
    )
  })

  test('review fix (PRRT_kwDOLkRLus7LSkAb): synthesizes V60+V8 entryRiskBudget when source observation omits it', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const s2SignalObs = makeRollingObservation({
      sessionDate: '2026-12-30',
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 0
      },
    })
    const s2Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        s2SignalObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const s2CtrlPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, { ...s2Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const s2TreatPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(s2SignalObs.owned.verified, {
        ...s2Opts,
        featureFlags: OBSERVED_FLAGS,
        rollingSlotAlternative: {
          servingAccountId: base.registration.arms.control.accountId,
          researchAccountId: base.registration.arms.treatment.accountId,
          questionPolicyHash: base.registration.arms.treatment.policyMaterialHashes.promptsHash,
          maxPaidRequestsPerOpportunity: 3,
        },
      }),
    )
    const rawInput: PolicyComparisonReplayInput = {
      ...base.replayInput,
      sessions: [
        {
          ...base.replayInput.sessions[0]!,
          delayedFees: {
            control: [
              {
                feeEventId: 'fee-s1-no-source-budget-halt',
                armId: 'CONTROL',
                accountId: base.registration.arms.control.accountId,
                amountMicros: '5000000000',
                verified: true,
                incurredAt: '2026-12-29T17:45:00.000Z',
              },
            ],
            treatment: [],
          },
        },
        {
          ...base.replayInput.sessions[1]!,
          checkpoints: [
            {
              opportunityKey: 's2-opp-180',
              observation: decodeObs(s2SignalObs),
              exitPricesMicros: Object.fromEntries(
                candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, '101500000']),
              ),
              exitAt: '2026-12-30T17:55:00.000Z',
            },
          ],
        },
      ],
      retainedResponses: [
        ...base.replayInput.retainedResponses.filter((entry) => entry.sessionDate === '2026-12-29'),
        ...s2CtrlPlan.featureContexts.map((ctx) => ({
          armId: 'CONTROL' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.control.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
        ...s2TreatPlan.featureContexts.map((ctx) => ({
          armId: 'TREATMENT' as const,
          sessionDate: '2026-12-30' as const,
          opportunityKey: 's2-opp-180',
          symbol: ctx.order.symbol,
          side: ctx.order.side,
          protocolHash: base.registration.arms.treatment.policyMaterialHashes.protocolHash,
          response: makeAdmittedResponse(),
          startedAt: s2SignalObs.observedAt,
          completedAt: s2SignalObs.observedAt,
        })),
      ],
    }
    const strippedInput: PolicyComparisonReplayInput = {
      ...rawInput,
      sessions: rawInput.sessions.map((session) => ({
        ...session,
        checkpoints: session.checkpoints.map((cp) => {
          if (cp.observation.portfolio.purpose !== JevPurpose.Entry) return cp
          const { entryRiskBudget: _omitted, ...withoutBudget } = cp.observation.portfolio
          return {
            ...cp,
            observation: Schema.decodeUnknownSync(JevObservationSchema)({
              ...cp.observation,
              portfolio: withoutBudget,
            }),
          }
        }),
      })),
    }
    const s1HaltedReport = Result.getOrThrow(
      runPolicyComparisonReplay(strippedInput, base.registrationHash, base.artifacts),
    )
    expect(s1HaltedReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(s1HaltedReport.arms.control.sessions[0]?.executionCount).toBe(6)
    expect(s1HaltedReport.arms.treatment.sessions[0]?.executionCount).toBe(12)
    expect(s1HaltedReport.arms.control.sessions[1]?.complete).toBe(true)
    expect(s1HaltedReport.arms.control.sessions[1]?.executionCount).toBeGreaterThan(0)
  })

  test('review fix (PRRT_kwDOLkRLus7LSoct): executes W1B rebalance F3_W1B_DROP exit before successor ETF entry and marks missing exit quote incomplete', () => {
    const base = buildReplayFixture()
    const protocol = candidateJevProtocolV59Document
    const sessionDate = '2026-12-29' as const
    const calendar = makeCalendarForDates([sessionDate])
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
    const openMs = Date.parse(regularSession.openAt)
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(protocol.candidateSymbols.map((symbol) => [symbol, get(symbol)]))

    const makeV59Obs = (options: {
      readonly minute: number
      readonly barAt: (
        symbol: string,
        barMinute: number,
      ) => {
        readonly open: number
        readonly close: number
        readonly high: number
        readonly low: number
      }
      readonly quoteAt?: (symbol: string) =>
        | {
            readonly bidPrice: number
            readonly askPrice: number
            readonly bidSize: number
            readonly askSize: number
          }
        | undefined
      readonly tradePrice?: number
      readonly sourceOffsetBase?: number
      readonly positions?: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
      }[]
    }) => {
      const observedAt = new Date(openMs + (options.minute + 1) * 60_000 + 1_000).toISOString()
      const basePortfolio = xenonOpeningPortfolioAt(observedAt)
      const accountId = basePortfolio.brokerState.account.accountId
      const heldPositions = (options.positions ?? []).map((pos) => {
        const signedQty = pos.side === 'LONG' ? 100_000_000_000n : -100_000_000_000n
        const signedBasis = pos.side === 'LONG' ? 10_000_000_000n : -10_000_000_000n
        return {
          schemaVersion: 'bayn.position.v2' as const,
          accountId,
          symbol: pos.symbol,
          quantityAtoms: signedQty.toString(),
          averageEntryPriceMicros: '100000000',
          costBasisMicros: signedBasis.toString(),
          marketPriceMicros: '100000000',
          marketValueMicros: signedBasis.toString(),
          unrealizedPnlMicros: '0',
          observedAt,
        }
      })
      const brokerStateBase = {
        ...basePortfolio.brokerState,
        account: {
          ...basePortfolio.brokerState.account,
          equityMicros: EQUITY_MICROS,
          cashMicros: EQUITY_MICROS,
          buyingPowerMicros: BP_MICROS,
          observedAt,
        },
        positions: heldPositions,
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        unknownOrderCount: 0,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          concurrentDisjointPositions: true,
          brokerState: {
            ...brokerStateBase,
            reconciliation: {
              ...brokerStateBase.reconciliation,
              expectedHash: stateHash,
              observedHash: stateHash,
              reconciledAt: observedAt,
            },
          },
        }),
      )
      const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocol)
      const query = {
        ...baseQuery,
        calendar,
        sessionDate,
        rangeStartAt: regularSession.openAt,
        rangeEndAt: new Date(openMs + (options.minute + 1) * 60_000).toISOString(),
      }
      const raw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        perSymbol(() => 0),
        100,
        perSymbol(() => 10_000),
      )
      const rawBars = raw.bars.map((bar) => {
        const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
        const b = options.barAt(bar.symbol, barMinute)
        return {
          ...bar,
          open: b.open,
          close: b.close,
          high: b.high,
          low: b.low,
          vwap: Number(((b.high + b.low) / 2).toFixed(4)),
          volume: 50_000,
        }
      })
      const offsetBase = options.sourceOffsetBase ?? 0
      const rawQuotes = raw.quotes.map((q, idx) => {
        const override = options.quoteAt?.(q.symbol)
        return {
          ...q,
          bidPrice: override?.bidPrice ?? 99.99,
          askPrice: override?.askPrice ?? 100.01,
          bidSize: override?.bidSize ?? 5_000,
          askSize: override?.askSize ?? 5_000,
          sourceOffset: String(offsetBase + idx + 1),
        }
      })
      const rawTrades = raw.trades.map((t) => ({ ...t, price: options.tradePrice ?? 100 }))
      const { snapshot } = streamingFixtureFromRaw(
        { ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades },
        query,
      )
      const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, false)
      const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
        ...day,
        symbols: perSymbol(() => ({
          close: 100,
          volume: 100_000,
          rangeBps: 180,
          ...(i === 9
            ? { closingBars: Array.from({ length: 30 }, (_, j) => [30 - j, 100, 101, 99, 100, 1000] as const) }
            : {}),
        })),
      }))
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
      const observation = Result.getOrThrow(
        makeJevObservation({
          cycleId: draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          portfolio,
          protocol,
          snapshot,
          xenonHistory,
          equityShortEligibility: baseSession.equityShortEligibility,
        }),
      )
      return { observation, owned: Result.getOrThrow(ownJevObservation(observation.payload)), observedAt }
    }

    const w1aBarAt = (symbol: string, barMinute: number) => {
      const idx = (protocol.candidateSymbols as readonly string[]).indexOf(symbol)
      const rel = (idx - 8) * 0.0005
      const close = barMinute === 0 ? Number((100 * (1 + rel)).toFixed(4)) : 100
      return { open: 100, close, high: Math.max(100, close) + 0.05, low: Math.min(100, close) - 0.05 }
    }
    const w1bBarAt = (_symbol: string, barMinute: number) => {
      const close = Number((100 - (barMinute + 1) * 0.05).toFixed(4))
      const open = barMinute === 0 ? 100 : Number((100 - barMinute * 0.05).toFixed(4))
      return { open, close, high: Math.max(open, close) + 0.05, low: Math.min(open, close) - 0.05 }
    }

    const w1aObs = makeV59Obs({ minute: 1, barAt: w1aBarAt, sourceOffsetBase: 10_000 })
    const w1aOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(w1aObs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const w1aPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(w1aObs.owned.verified, { ...w1aOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const w1aPositions = w1aPlan.featureContexts.map((ctx) => ({ symbol: ctx.order.symbol, side: ctx.order.side }))
    expect(w1aPositions.filter((p) => p.side === 'LONG')).toHaveLength(2)
    expect(w1aPositions.filter((p) => p.side === 'SHORT')).toHaveLength(2)

    // Probe minute 29 with the 4 held W1A positions to discover the exact F3_W1B_DROP leg and post-drop F3_W1B_ETF leg.
    const w1bObsFor = (options?: {
      readonly dropExitQuote?: {
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
      }
      readonly positions?: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
      }[]
    }) =>
      makeV59Obs({
        minute: 29,
        barAt: w1bBarAt,
        tradePrice: 98.5,
        sourceOffsetBase: 50_000,
        ...(options?.positions === undefined ? {} : { positions: options.positions }),
        quoteAt: (symbol) =>
          options?.dropExitQuote !== undefined && symbol === dropSym
            ? options.dropExitQuote
            : { bidPrice: 98.49, askPrice: 98.51, bidSize: 5_000, askSize: 5_000 },
      })

    const w1bProbe = makeV59Obs({
      minute: 29,
      barAt: w1bBarAt,
      tradePrice: 98.5,
      sourceOffsetBase: 50_000,
      positions: w1aPositions,
      quoteAt: () => ({ bidPrice: 98.49, askPrice: 98.51, bidSize: 5_000, askSize: 5_000 }),
    })
    const w1bProbeOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        w1bProbe.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const w1bProbePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(w1bProbe.owned.verified, { ...w1bProbeOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const dropOrder = w1bProbePlan.fullOriginatingOrders.find((o) => o.action === 'EXIT' && o.tag === 'F3_W1B_DROP')
    expect(dropOrder).toBeDefined()
    const dropSym = dropOrder!.symbol
    const dropSide = w1aPositions.find((p) => p.symbol === dropSym)!.side

    const postDropProbe = w1bObsFor({ positions: w1aPositions.filter((p) => p.symbol !== dropSym) })
    const postDropOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        postDropProbe.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const postDropPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(postDropProbe.owned.verified, { ...postDropOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const etfCtx = postDropPlan.featureContexts.find((ctx) => ctx.order.tag === 'F3_W1B_ETF')
    expect(etfCtx).toBeDefined()

    const ctrlArm = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-w1b-ctrl-01',
      protocol,
      sha256('w1b-srv'),
    )
    const treatArm = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-w1b-treat-01', protocol)
    const w1bReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar,
      arms: { control: ctrlArm, treatment: treatArm },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        maxPaidRequestsPerOpportunity: 4,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const w1bRegHash = hash(w1bReg)
    const decodeObs = (o: ReturnType<typeof makeV59Obs>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const admit = makeAdmittedResponse()
    const buildW1bInput = (options: {
      readonly dropExitPriceMicros: string
      readonly withdrawDropQuote: boolean
    }): PolicyComparisonReplayInput => {
      const w1bObs = w1bObsFor({
        dropExitQuote: options.withdrawDropQuote
          ? dropSide === 'SHORT'
            ? { bidPrice: 98.9, askPrice: 0, bidSize: 5_000, askSize: 0 }
            : { bidPrice: 0, askPrice: 99.1, bidSize: 0, askSize: 5_000 }
          : { bidPrice: 98.99, askPrice: 99.01, bidSize: 5_000, askSize: 5_000 },
      })
      const exitPricesMicros = Object.fromEntries(
        protocol.candidateSymbols.map((sym) => [sym, sym === dropSym ? options.dropExitPriceMicros : '100500000']),
      )
      return {
        schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
        registration: w1bReg,
        asOf: '2026-12-29T23:00:00.000Z',
        openingCashMicros: EQUITY_MICROS,
        incumbentServingDigestAfter: sha256('w1b-srv'),
        sessions: [
          {
            sessionDate,
            checkpoints: [
              {
                opportunityKey: 'w1a-opp',
                observation: decodeObs(w1aObs),
                exitPricesMicros,
                exitAt: '2026-12-29T15:30:00.000Z',
              },
              {
                opportunityKey: 'w1b-opp',
                observation: decodeObs(w1bObs),
                exitPricesMicros,
                exitAt: '2026-12-29T15:30:00.000Z',
              },
            ],
            operatingCosts: {
              control: makeOperatingCosts(
                ctrlArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
              ),
              treatment: makeOperatingCosts(
                treatArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
              ),
            },
          },
        ],
        retainedResponses: [
          ...w1aPlan.featureContexts.map((ctx) => ({
            armId: 'CONTROL' as const,
            sessionDate,
            opportunityKey: 'w1a-opp',
            symbol: ctx.order.symbol,
            side: ctx.order.side,
            protocolHash: ctrlArm.policyMaterialHashes.protocolHash,
            response: admit,
            startedAt: w1aObs.observedAt,
            completedAt: w1aObs.observedAt,
          })),
          {
            armId: 'CONTROL' as const,
            sessionDate,
            opportunityKey: 'w1b-opp',
            symbol: etfCtx!.order.symbol,
            side: etfCtx!.order.side,
            protocolHash: ctrlArm.policyMaterialHashes.protocolHash,
            response: admit,
            startedAt: w1bObs.observedAt,
            completedAt: w1bObs.observedAt,
          },
        ],
      }
    }

    // Case 1: executable minute-29 closing quote exits dropSym immediately and admits successor F3_W1B_ETF.
    const reportHighExit = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildW1bInput({ dropExitPriceMicros: '105000000', withdrawDropQuote: false }),
        w1bRegHash,
        base.artifacts,
      ),
    )
    const reportLowExit = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildW1bInput({ dropExitPriceMicros: '95000000', withdrawDropQuote: false }),
        w1bRegHash,
        base.artifacts,
      ),
    )
    const sHigh = reportHighExit.arms.control.sessions[0]!
    expect(sHigh.complete).toBe(true)
    expect(sHigh.executionCount).toBe(10)
    expect(sHigh.concentration.distinctTradedSymbols).toBe(5)
    // Varying dropSym's later exitAt price must not change PnL because dropSym already exited on F3_W1B_DROP.
    expect(reportHighExit.arms.control.totalNetProfitMicros).toBe(reportLowExit.arms.control.totalNetProfitMicros)

    // Case 2: withdrawn closing quote marks the arm incomplete and blocks successor F3_W1B_ETF admission.
    const withdrawnReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildW1bInput({ dropExitPriceMicros: '105000000', withdrawDropQuote: true }),
        w1bRegHash,
        base.artifacts,
      ),
    )
    const sWithdrawn = withdrawnReport.arms.control.sessions[0]!
    expect(sWithdrawn.complete).toBe(false)
    expect(sWithdrawn.incompleteReasons.some((r) => r.code === 'MISSING_MARK' || r.code === 'ABSENT_PRICE')).toBe(true)
    expect(sWithdrawn.concentration.distinctTradedSymbols).toBe(4)
  })

  test('PRRT_kwDOLkRLus7LSxzC: derives isolated buying power and status from arm state, not source account', () => {
    const base = buildReplayFixture()
    const baseInput = singleWindowInput(base)
    const baseline = Result.getOrThrow(runPolicyComparisonReplay(baseInput, base.registrationHash, base.artifacts))
    expect(baseline.arms.control.sessions[0]!.executionCount).toBeGreaterThan(0)
    expect(baseline.arms.treatment.sessions[0]!.executionCount).toBeGreaterThan(0)

    const resignSourceAccount = (
      input: PolicyComparisonReplayInput,
      patch: { readonly buyingPowerMicros: string; readonly status?: AccountStatus },
    ): PolicyComparisonReplayInput => ({
      ...input,
      sessions: input.sessions.map((session, sIdx) =>
        sIdx !== 0
          ? session
          : {
              ...session,
              checkpoints: session.checkpoints.map((cp) => {
                if (cp.observation.portfolio.purpose !== JevPurpose.Entry) return cp
                const { reconciliation, ...brokerStateWithoutRec } = cp.observation.portfolio.brokerState
                const nextBrokerStateBase = {
                  ...brokerStateWithoutRec,
                  account: {
                    ...brokerStateWithoutRec.account,
                    buyingPowerMicros: patch.buyingPowerMicros,
                    ...(patch.status === undefined ? {} : { status: patch.status }),
                  },
                }
                const nextHash = Result.getOrThrow(reconciledStateHash(nextBrokerStateBase))
                return {
                  ...cp,
                  observation: {
                    ...cp.observation,
                    portfolio: {
                      ...cp.observation.portfolio,
                      brokerState: {
                        ...nextBrokerStateBase,
                        reconciliation: {
                          ...reconciliation,
                          expectedHash: nextHash,
                          observedHash: nextHash,
                        },
                      },
                    },
                  },
                }
              }),
            },
      ),
    })

    const zeroBpRestricted = resignSourceAccount(baseInput, {
      buyingPowerMicros: '0',
      status: AccountStatus.Restricted,
    })
    const zeroReport = Result.getOrThrow(
      runPolicyComparisonReplay(zeroBpRestricted, base.registrationHash, base.artifacts),
    )
    expect(zeroReport.reportHash).toBe(baseline.reportHash)
    expect(zeroReport.arms.control.sessions[0]!.executionCount).toBe(baseline.arms.control.sessions[0]!.executionCount)
    expect(zeroReport.arms.control.totalNetProfitMicros).toBe(baseline.arms.control.totalNetProfitMicros)
    expect(zeroReport.arms.treatment.sessions[0]!.executionCount).toBe(
      baseline.arms.treatment.sessions[0]!.executionCount,
    )
    expect(zeroReport.arms.treatment.totalNetProfitMicros).toBe(baseline.arms.treatment.totalNetProfitMicros)

    const inflatedBp = resignSourceAccount(baseInput, {
      buyingPowerMicros: '1000000000000',
    })
    const inflatedReport = Result.getOrThrow(
      runPolicyComparisonReplay(inflatedBp, base.registrationHash, base.artifacts),
    )
    expect(inflatedReport.reportHash).toBe(baseline.reportHash)

    // Lowering the arm's own opening cash strictly caps execution buying power even when source BP is $200k.
    const smallCashMicros = '10000000000'
    const smallCashReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        { ...baseInput, openingCashMicros: smallCashMicros },
        base.registrationHash,
        base.artifacts,
      ),
    )
    for (const [arm, baseArm] of [
      [smallCashReport.arms.control, baseline.arms.control],
      [smallCashReport.arms.treatment, baseline.arms.treatment],
    ] as const) {
      const smallSession = arm.sessions[0]!
      const baseSession = baseArm.sessions[0]!
      const smallTurnover = BigInt(smallSession.turnoverNotionalMicros!)
      const baseTurnover = BigInt(baseSession.turnoverNotionalMicros!)
      expect(smallSession.executionCount).toBeGreaterThan(0)
      // 1x cash-funded $10k opening cash bounds both entry and exit legs even when source BP is $200k.
      expect(smallTurnover).toBeLessThanOrEqual(21_000_000_000n)
      expect(smallTurnover).toBeLessThan(baseTurnover / 2n)
    }
  })

  const buildSharedQuoteFixture = () => {
    const base = buildReplayFixture()
    const decodeObs = (obs: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(obs.observation.payload)))
    const exitPricesS1: Record<string, string> = Object.fromEntries(
      candidateJevProtocolV60Document.candidateSymbols.map((sym) => [sym, sym === 'AMD' ? '103000000' : '101500000']),
    )
    const retForS1w1 = (symbol: string) => {
      if (symbol === 'NVDA') return 90
      if (symbol === 'AMD') return 65
      if (symbol === 'MSFT') return 80
      if (symbol === 'QQQ') return 45
      return 40
    }
    const makeSharedQuoteObs = (
      observedAtOffsetMs: number,
      retFor: (symbol: string) => number,
      shared: {
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
        readonly ingestedOffsetMs?: number
      },
    ) =>
      makeRollingObservation({
        sessionDate: '2026-12-29',
        minute: 180,
        observedAtOffsetMs,
        protocol: candidateJevProtocolV60Document,
        retFor,
        quoteOverride: (quotes, openMs) => {
          const eventMs = openMs + 181 * 60_000
          const eventAt = new Date(eventMs).toISOString()
          const ingestedAt = new Date(eventMs + (shared.ingestedOffsetMs ?? 0)).toISOString()
          return quotes.map((quote) =>
            quote.symbol !== 'NVDA'
              ? quote
              : {
                  ...quote,
                  eventAt,
                  ingestedAt,
                  sourceOffset: '999999',
                  bidPrice: shared.bidPrice,
                  askPrice: shared.askPrice,
                  bidSize: shared.bidSize,
                  askSize: shared.askSize,
                },
          )
        },
      })
    const baseShared = { bidPrice: 100.89, askPrice: 100.91, bidSize: 5_000, askSize: 5_000 }
    const cp0 = {
      opportunityKey: 'opp-180',
      observation: decodeObs(makeSharedQuoteObs(1_000, retForS1w1, baseShared)),
      exitPricesMicros: exitPricesS1,
      exitAt: '2026-12-29T17:55:00.000Z',
    }
    const makeCp1 = (obs: ReturnType<typeof makeRollingObservation>) => ({
      opportunityKey: 'opp-180b',
      observation: decodeObs(obs),
      exitPricesMicros: {},
      exitAt: '2026-12-29T18:30:00.000Z',
    })
    const makeInput = (
      checkpoints: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][],
    ): PolicyComparisonReplayInput => ({
      ...base.replayInput,
      sessions: [
        { ...base.replayInput.sessions[0]!, checkpoints },
        { ...base.replayInput.sessions[1]!, checkpoints: [] },
      ],
      retainedResponses: base.replayInput.retainedResponses.filter(
        (entry) => entry.sessionDate === '2026-12-29' && entry.opportunityKey === 'opp-180',
      ),
    })
    return { base, baseShared, cp0, makeSharedQuoteObs, makeCp1, makeInput }
  }

  let cachedSharedQuoteFixture: ReturnType<typeof buildSharedQuoteFixture> | undefined
  const getSharedQuoteFixture = () => {
    cachedSharedQuoteFixture ??= buildSharedQuoteFixture()
    return cachedSharedQuoteFixture
  }

  test('PRRT_kwDOLkRLus7LSxzF: accepts identical repeated quote payloads with order-invariant reportHash', () => {
    const f = getSharedQuoteFixture()
    const cp1Identical = f.makeCp1(f.makeSharedQuoteObs(2_000, () => 0, f.baseShared))
    const okForward = Result.getOrThrow(
      runPolicyComparisonReplay(f.makeInput([f.cp0, cp1Identical]), f.base.registrationHash, f.base.artifacts),
    )
    const okReverse = Result.getOrThrow(
      runPolicyComparisonReplay(f.makeInput([cp1Identical, f.cp0]), f.base.registrationHash, f.base.artifacts),
    )
    expect(okReverse.reportHash).toBe(okForward.reportHash)
  })

  test('PRRT_kwDOLkRLus7LSxzF: rejects conflicting price, size, or ingestedAt identically across checkpoint orderings', () => {
    const f = getSharedQuoteFixture()
    const conflictVariants = [
      { ...f.baseShared, bidPrice: 99.5, askPrice: 99.52 },
      { ...f.baseShared, bidSize: 2_000, askSize: 5_000 },
      { ...f.baseShared, ingestedOffsetMs: 500 },
    ]
    for (const variant of conflictVariants) {
      const cp1Conflict = f.makeCp1(f.makeSharedQuoteObs(2_000, () => 0, variant))
      const failForward = runPolicyComparisonReplay(
        f.makeInput([f.cp0, cp1Conflict]),
        f.base.registrationHash,
        f.base.artifacts,
      )
      const failReverse = runPolicyComparisonReplay(
        f.makeInput([cp1Conflict, f.cp0]),
        f.base.registrationHash,
        f.base.artifacts,
      )
      expect(Result.isFailure(failForward)).toBe(true)
      expect(Result.isFailure(failReverse)).toBe(true)
      if (Result.isFailure(failForward) && Result.isFailure(failReverse)) {
        const fwdMsg = 'message' in failForward.failure ? failForward.failure.message : ''
        const revMsg = 'message' in failReverse.failure ? failReverse.failure.message : ''
        expect(fwdMsg).toContain('Conflicting quote payload')
        expect(fwdMsg).toBe(revMsg)
      }
    }
  })

  test('PRRT_kwDOLkRLus7LS4uu: preserves nanosecond precision for intermediate marks and stop-before-recovery exits', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const makeNvdaNsQuoteCp = (options: {
      readonly opportunityKey: string
      readonly eventAt: string
      readonly bidPrice: number
      readonly askPrice: number
      readonly sourceOffset: string
      readonly offsetBase: number
      readonly observedAtOffsetMs: number
    }) => ({
      opportunityKey: options.opportunityKey,
      observation: decodeObs(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 181,
          observedAtOffsetMs: options.observedAtOffsetMs,
          protocol: candidateJevProtocolV60Document,
          retFor: () => 0,
          quoteOverride: (quotes) => {
            const targetIdx = quotes.findLastIndex((q) => q.symbol === 'NVDA')
            return quotes.map((q, idx) =>
              idx === targetIdx
                ? {
                    ...q,
                    eventAt: options.eventAt,
                    ingestedAt: options.eventAt,
                    bidPrice: options.bidPrice,
                    askPrice: options.askPrice,
                    bidSize: 5_000,
                    askSize: 5_000,
                    sourceOffset: options.sourceOffset,
                  }
                : { ...q, sourceOffset: String(options.offsetBase + idx) },
            )
          },
        }),
      ),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    })

    const nvdaOnly = (extra: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][]) =>
      singleWindowInput(base, {
        extraCheckpoints: extra,
        exitAt: '2026-12-29T17:55:00.000Z',
        controlOnly: true,
        patchControl: (entry) => ({
          ...entry,
          response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
        }),
      })

    // 1. Intermediate nanosecond drawdown dip followed 1ns later by recovery flows through marks and assessment.
    const dipBase = Result.getOrThrow(runPolicyComparisonReplay(nvdaOnly([]), base.registrationHash, base.artifacts))
    const dipCp = makeNvdaNsQuoteCp({
      opportunityKey: 'opp-ns-dip',
      eventAt: '2026-12-29T17:32:00.000000001Z',
      bidPrice: 100.4,
      askPrice: 100.42,
      sourceOffset: '9101',
      offsetBase: 1_000_000,
      observedAtOffsetMs: 1_000,
    })
    const recoverCp = makeNvdaNsQuoteCp({
      opportunityKey: 'opp-ns-recover',
      eventAt: '2026-12-29T17:32:00.000000002Z',
      bidPrice: 100.9,
      askPrice: 100.92,
      sourceOffset: '9102',
      offsetBase: 2_000_000,
      observedAtOffsetMs: 2_000,
    })
    const dipReport = Result.getOrThrow(
      runPolicyComparisonReplay(nvdaOnly([dipCp, recoverCp]), base.registrationHash, base.artifacts),
    )
    expect(dipReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(BigInt(dipReport.arms.control.sessions[0]!.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(dipBase.arms.control.sessions[0]!.maxDrawdownMicros!),
    )

    // 2. Nanosecond protective stop crossing fires before 1ns-later recovery and preserves nanosecond executedAt.
    const stopCp = makeNvdaNsQuoteCp({
      opportunityKey: 'opp-ns-stop',
      eventAt: '2026-12-29T17:32:00.000000001Z',
      bidPrice: 95.0,
      askPrice: 95.02,
      sourceOffset: '9201',
      offsetBase: 3_000_000,
      observedAtOffsetMs: 3_000,
    })
    const stopReport = Result.getOrThrow(
      runPolicyComparisonReplay(nvdaOnly([recoverCp, stopCp]), base.registrationHash, base.artifacts),
    )
    expect(stopReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(stopReport.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(BigInt(stopReport.arms.control.totalNetProfitMicros!)).toBeLessThan(0n)
  })

  test('PRRT_kwDOLkRLus7LS4uu: blocks sub-millisecond future quote from leaking into delayed entry', () => {
    const base = buildReplayFixture()
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const cp1Cutoff = base.replayInput.sessions[0]!.checkpoints[0]!.observation.observedAt
    const makeNvdaNsEntryCp = (options: {
      readonly opportunityKey: string
      readonly eventAt: string
      readonly bidPrice: number
      readonly askPrice: number
      readonly sourceOffset: string
      readonly offsetBase: number
      readonly observedAtOffsetMs: number
    }) => ({
      opportunityKey: options.opportunityKey,
      observation: decodeObs(
        makeRollingObservation({
          sessionDate: '2026-12-29',
          minute: 180,
          observedAtOffsetMs: options.observedAtOffsetMs,
          protocol: candidateJevProtocolV60Document,
          retFor: () => 0,
          quoteOverride: (quotes) => {
            const targetIdx = quotes.findLastIndex((q) => q.symbol === 'NVDA')
            return quotes.map((q, idx) =>
              idx === targetIdx
                ? {
                    ...q,
                    eventAt: options.eventAt,
                    ingestedAt: options.eventAt,
                    bidPrice: options.bidPrice,
                    askPrice: options.askPrice,
                    bidSize: 5_000,
                    askSize: 5_000,
                    sourceOffset: options.sourceOffset,
                  }
                : { ...q, sourceOffset: String(options.offsetBase + idx) },
            )
          },
        }),
      ),
      exitPricesMicros: {},
      exitAt: '2026-12-29T17:55:00.000Z',
    })

    const deferredWith = (extra: readonly PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][]) =>
      singleWindowInput(base, {
        extraCheckpoints: extra,
        exitAt: '2026-12-29T17:55:00.000Z',
        controlOnly: true,
        patchControl: (entry) => ({
          ...entry,
          response: entry.symbol === 'NVDA' ? makeAdmittedResponse() : makeVetoResponse(),
          startedAt: cp1Cutoff,
          completedAt: '2026-12-29T17:31:05.000Z',
          executedAt: '2026-12-29T17:31:05.000Z',
        }),
      })

    const causalCp = makeNvdaNsEntryCp({
      opportunityKey: 'opp-ns-causal',
      eventAt: '2026-12-29T17:31:05.000000000Z',
      bidPrice: 100.88,
      askPrice: 100.9,
      sourceOffset: '9301',
      offsetBase: 1_000_000,
      observedAtOffsetMs: 5_100,
    })
    const future1nsCp = makeNvdaNsEntryCp({
      opportunityKey: 'opp-ns-future-1ns',
      eventAt: '2026-12-29T17:31:05.000000001Z',
      bidPrice: 100.93,
      askPrice: 100.95,
      sourceOffset: '9302',
      offsetBase: 2_000_000,
      observedAtOffsetMs: 5_200,
    })

    const causalOnly = Result.getOrThrow(
      runPolicyComparisonReplay(deferredWith([causalCp]), base.registrationHash, base.artifacts),
    )
    const withFuture = Result.getOrThrow(
      runPolicyComparisonReplay(deferredWith([causalCp, future1nsCp]), base.registrationHash, base.artifacts),
    )
    expect(withFuture.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(withFuture.arms.control.sessions[0]?.turnoverNotionalMicros).toBe(
      causalOnly.arms.control.sessions[0]?.turnoverNotionalMicros,
    )
    expect(withFuture.arms.control.totalNetProfitMicros).toBe(causalOnly.arms.control.totalNetProfitMicros)
  })

  test('review fix (PRRT_kwDOLkRLus7LTDR-): binds supplied receipt responseHash to replayed answer across arms, timings, outcomes, and duplicates', () => {
    const base = buildReplayFixture()
    const sessionDate = '2026-12-29' as const
    const protocol = candidateJevProtocolV60Document
    const calendar = makeCalendarForDates([sessionDate])
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
    const openMs = Date.parse(regularSession.openAt)
    const minute = 1
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
    const makePairObsFor = (accountId: string, authorityGenerationHash: string) => {
      const basePortfolio = xenonOpeningPortfolioAt(observedAt)
      const brokerStateBase = {
        ...basePortfolio.brokerState,
        account: {
          ...basePortfolio.brokerState.account,
          accountId,
          equityMicros: EQUITY_MICROS,
          cashMicros: EQUITY_MICROS,
          buyingPowerMicros: BP_MICROS,
          observedAt,
        },
        positions: [],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        unknownOrderCount: 0,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          concurrentDisjointPositions: true,
          entryRiskBudget: {
            sessionDrawdown: { highWaterEquityMicros: EQUITY_MICROS, maxDrawdownBpsFloor: 0, priorDenial: false },
            dayStartEquityMicros: EQUITY_MICROS,
            peakEquityMicros: EQUITY_MICROS,
            maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
            maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
            lastEquityMicros: EQUITY_MICROS,
          },
          brokerState: {
            ...brokerStateBase,
            reconciliation: {
              ...brokerStateBase.reconciliation,
              accountId,
              expectedHash: stateHash,
              observedHash: stateHash,
              reconciledAt: observedAt,
            },
          },
        }),
      )
      const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocol)
      const query = {
        ...baseQuery,
        calendar,
        sessionDate,
        rangeStartAt: regularSession.openAt,
        rangeEndAt: new Date(openMs + (minute + 1) * 60_000).toISOString(),
      }
      const perSymbol = <T>(get: (symbol: string) => T) =>
        Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
      const raw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        perSymbol(() => 0),
        100,
        perSymbol(() => 10_000),
      )
      const rawBars = raw.bars.map((bar) => {
        const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
        const idx = query.candidateSymbols.indexOf(bar.symbol)
        const rel = (idx - 8) * 0.0005
        const close = barMinute === 0 ? Number((100 * (1 + rel)).toFixed(4)) : 100
        const high = Math.max(100, close) + 0.05
        const low = Math.min(100, close) - 0.05
        return { ...bar, open: 100, close, high, low, vwap: Number(((high + low) / 2).toFixed(4)), volume: 50_000 }
      })
      const rawQuotes = raw.quotes.map((q) => ({
        ...q,
        bidPrice: 99.99,
        askPrice: 100.01,
        bidSize: 5_000,
        askSize: 5_000,
      }))
      const rawTrades = raw.trades.map((t) => ({ ...t, price: 100 }))
      const { snapshot } = streamingFixtureFromRaw(
        { ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades },
        query,
      )
      const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, false)
      const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
        ...day,
        symbols: perSymbol(() => ({
          close: 100,
          volume: 100_000,
          rangeBps: 180,
          ...(i === 9
            ? { closingBars: Array.from({ length: 30 }, (_, j) => [30 - j, 100, 101, 99, 100, 1000] as const) }
            : {}),
        })),
      }))
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
      const observation = Result.getOrThrow(
        makeJevObservation({
          cycleId: draft.identity.cycleId,
          authorityGenerationHash,
          portfolio,
          protocol,
          snapshot,
          xenonHistory,
          equityShortEligibility: baseSession.equityShortEligibility,
        }),
      )
      const owned = Result.getOrThrow(ownJevObservation(observation.payload))
      const opts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
      )
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(owned.verified, { ...opts, featureFlags: OBSERVED_FLAGS }),
      )
      const requestHashes = plan.featureContexts.map((ctx) => {
        const entryInput = Result.getOrThrow(
          xenonV59RequestFromObservation(owned.verified, ctx, {
            companionContexts: plan.featureContexts,
            featureFlags: OBSERVED_FLAGS,
          }),
        )
        return Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input)).jevRequestHash
      })
      return { observation, plan, requestHashes }
    }

    const ctrlArm = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-rcpt-ctrl-01',
      protocol,
      sha256('rcpt-srv'),
    )
    const treatArm = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-rcpt-treat-01', protocol)
    const reg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar,
      arms: { control: ctrlArm, treatment: treatArm },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const regHash = hash(reg)
    const ctrlBuilt = makePairObsFor(ctrlArm.accountId, ctrlArm.authorityGenerationHash)
    const treatBuilt = makePairObsFor(treatArm.accountId, treatArm.authorityGenerationHash)
    const decodedObs = Schema.decodeUnknownSync(JevObservationSchema)(
      JSON.parse(JSON.stringify(ctrlBuilt.observation.payload)),
    )
    const admit = makeAdmittedResponse()
    const veto = makeVetoResponse()
    const admitHash = hash(admit)
    const vetoHash = hash(veto)
    const opportunityKey = 'rcpt-opp-1'
    const putReceipt = (
      artifacts: Map<string, Uint8Array>,
      payload: {
        readonly armId: ComparisonArmRegistration['armId']
        readonly protocolHash: string
        readonly requestHash: string
        readonly responseHash?: string
        readonly opportunityKey: string
        readonly judgmentId: string
      },
    ) => {
      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      const digest = sha256(bytes)
      artifacts.set(digest, bytes)
      return digest
    }

    const buildWithReceipts = (options?: {
      readonly arm?: 'CONTROL' | 'TREATMENT'
      readonly response?: typeof admit
      readonly receiptResponseHash?: string | null
      readonly completedAt?: string
      readonly executedAt?: string
      readonly executionPriceMicros?: string
      readonly executionPriceObservedAt?: string
      readonly duplicateMode?: 'identical' | 'conflicting'
    }) => {
      const artifacts = new Map(base.artifacts)
      const targetArm = options?.arm ?? 'CONTROL'
      const retainedResponses: PolicyComparisonReplayInput['retainedResponses'][number][] = []
      for (const [arm, built] of [
        [ctrlArm, ctrlBuilt],
        [treatArm, treatBuilt],
      ] as const) {
        built.plan.featureContexts.forEach((ctx, slotIndex) => {
          const isTarget = arm.armId === targetArm && slotIndex === 0
          const response = isTarget ? (options?.response ?? admit) : admit
          const legOpportunityKey = `${opportunityKey}#slot-${slotIndex}`
          const receiptResponseHash =
            isTarget && options?.receiptResponseHash !== undefined ? options.receiptResponseHash : hash(response)
          const receiptHash = putReceipt(artifacts, {
            armId: arm.armId,
            protocolHash: arm.policyMaterialHashes.protocolHash,
            requestHash: built.requestHashes[slotIndex]!,
            ...(receiptResponseHash === null ? {} : { responseHash: receiptResponseHash }),
            opportunityKey: legOpportunityKey,
            judgmentId: `${arm.armId}-${sessionDate}-${legOpportunityKey}-j`,
          })
          const entry: PolicyComparisonReplayInput['retainedResponses'][number] = {
            armId: arm.armId,
            sessionDate,
            opportunityKey,
            symbol: ctx.order.symbol,
            side: ctx.order.side,
            protocolHash: arm.policyMaterialHashes.protocolHash,
            requestHash: built.requestHashes[slotIndex]!,
            receiptHash,
            response,
            startedAt: observedAt,
            completedAt: isTarget ? (options?.completedAt ?? observedAt) : observedAt,
            ...(isTarget && options?.executedAt !== undefined ? { executedAt: options.executedAt } : {}),
            ...(isTarget && options?.executionPriceMicros !== undefined
              ? { executionPriceMicros: options.executionPriceMicros }
              : {}),
            ...(isTarget && options?.executionPriceObservedAt !== undefined
              ? { executionPriceObservedAt: options.executionPriceObservedAt }
              : {}),
          }
          retainedResponses.push(entry)
          if (isTarget && options?.duplicateMode === 'identical') {
            retainedResponses.push({ ...entry })
          } else if (isTarget && options?.duplicateMode === 'conflicting') {
            retainedResponses.push({ ...entry, response: veto })
          }
        })
      }
      const input: PolicyComparisonReplayInput = {
        schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
        registration: reg,
        asOf: '2026-12-29T23:00:00.000Z',
        openingCashMicros: EQUITY_MICROS,
        incumbentServingDigestAfter: sha256('rcpt-srv'),
        sessions: [
          {
            sessionDate,
            checkpoints: [
              {
                opportunityKey,
                observation: decodedObs,
                exitPricesMicros: Object.fromEntries(protocol.candidateSymbols.map((sym) => [sym, '100500000'])),
                exitAt: '2026-12-29T14:55:00.000Z',
              },
            ],
            operatingCosts: {
              control: makeOperatingCosts(
                ctrlArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
              ),
              treatment: makeOperatingCosts(
                treatArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
              ),
            },
          },
        ],
        retainedResponses,
      }
      return { input, artifacts }
    }

    // Valid matching receipts pass across CONTROL, TREATMENT, and identical duplicate.
    const validRun = buildWithReceipts({ duplicateMode: 'identical' })
    const validReport = Result.getOrThrow(runPolicyComparisonReplay(validRun.input, regHash, validRun.artifacts))
    expect(validReport.arms.control.sessions[0]?.complete).toBe(true)
    expect(validReport.arms.control.sessions[0]?.executionCount).toBe(4)
    expect(validReport.arms.treatment.sessions[0]?.executionCount).toBe(4)

    // Mismatched responseHash fails closed for immediate entry (CONTROL & TREATMENT), delayed entry, expired PASS, and VETO.
    const delayedAt = new Date(Date.parse(observedAt) + 2_000).toISOString()
    const delayedQuoteAt = new Date(Date.parse(observedAt) + 1_500).toISOString()
    const expiredAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs + 1_000).toISOString()
    for (const bad of [
      buildWithReceipts({ arm: 'CONTROL', response: admit, receiptResponseHash: vetoHash }),
      buildWithReceipts({ arm: 'TREATMENT', response: admit, receiptResponseHash: vetoHash }),
      buildWithReceipts({
        arm: 'CONTROL',
        response: admit,
        receiptResponseHash: vetoHash,
        completedAt: delayedAt,
        executedAt: delayedAt,
        executionPriceMicros: '100020000',
        executionPriceObservedAt: delayedQuoteAt,
      }),
      buildWithReceipts({ arm: 'CONTROL', response: admit, receiptResponseHash: vetoHash, completedAt: expiredAt }),
      buildWithReceipts({ arm: 'CONTROL', response: veto, receiptResponseHash: admitHash }),
      buildWithReceipts({ arm: 'CONTROL', response: admit, receiptResponseHash: null }),
      buildWithReceipts({ arm: 'CONTROL', duplicateMode: 'conflicting' }),
    ]) {
      expect(Result.isFailure(runPolicyComparisonReplay(bad.input, regHash, bad.artifacts))).toBe(true)
    }
  })

  test('review fix (PRRT_kwDOLkRLus7LTDR7): gates basket admission on companion response availability', () => {
    const base = buildReplayFixture()
    const sessionDate = '2026-12-29' as const
    const protocol = candidateJevProtocolV60Document
    const calendar = makeCalendarForDates([sessionDate])
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
    const openMs = Date.parse(regularSession.openAt)
    const minute = 1
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
    const tPlus1s = new Date(Date.parse(observedAt) + 1_000).toISOString()
    const tPlus5s = new Date(Date.parse(observedAt) + 5_000).toISOString()
    const tExpired = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs + 1_000).toISOString()
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(protocol.candidateSymbols.map((symbol) => [symbol, get(symbol)]))

    const makePairObs = (options: {
      readonly minute: number
      readonly observedAtOffsetMs?: number
      readonly sourceOffsetBase: number
      readonly quoteEventAt?: string
      readonly bidPrice?: number
      readonly askPrice?: number
      readonly flat?: boolean
    }) => {
      const obsAt = new Date(
        openMs + (options.minute + 1) * 60_000 + (options.observedAtOffsetMs ?? 1_000),
      ).toISOString()
      const basePortfolio = xenonOpeningPortfolioAt(obsAt)
      const accountId = basePortfolio.brokerState.account.accountId
      const brokerStateBase = {
        ...basePortfolio.brokerState,
        account: {
          ...basePortfolio.brokerState.account,
          equityMicros: EQUITY_MICROS,
          cashMicros: EQUITY_MICROS,
          buyingPowerMicros: BP_MICROS,
          observedAt: obsAt,
        },
        positions: [],
        positionsObservedAt: obsAt,
        orders: [],
        ordersObservedAt: obsAt,
        unknownOrderCount: 0,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          concurrentDisjointPositions: true,
          entryRiskBudget: {
            sessionDrawdown: { highWaterEquityMicros: EQUITY_MICROS, maxDrawdownBpsFloor: 0, priorDenial: false },
            dayStartEquityMicros: EQUITY_MICROS,
            peakEquityMicros: EQUITY_MICROS,
            maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
            maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
            lastEquityMicros: EQUITY_MICROS,
          },
          brokerState: {
            ...brokerStateBase,
            reconciliation: {
              ...brokerStateBase.reconciliation,
              expectedHash: stateHash,
              observedHash: stateHash,
              reconciledAt: obsAt,
            },
          },
        }),
      )
      const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, obsAt, protocol)
      const query = {
        ...baseQuery,
        calendar,
        sessionDate,
        rangeStartAt: regularSession.openAt,
        rangeEndAt: new Date(openMs + (options.minute + 1) * 60_000).toISOString(),
      }
      const raw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        perSymbol(() => 0),
        100,
        perSymbol(() => 10_000),
      )
      const rawBars = raw.bars.map((bar) => {
        const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
        const idx = query.candidateSymbols.indexOf(bar.symbol)
        const rel = options.flat === true ? 0 : (idx - 8) * 0.0005
        const close = barMinute === 0 ? Number((100 * (1 + rel)).toFixed(4)) : 100
        const high = Math.max(100, close) + 0.05
        const low = Math.min(100, close) - 0.05
        return { ...bar, open: 100, close, high, low, vwap: Number(((high + low) / 2).toFixed(4)), volume: 50_000 }
      })
      const rawQuotes = raw.quotes.map((q, idx) => ({
        ...q,
        ...(options.quoteEventAt === undefined
          ? {}
          : { eventAt: options.quoteEventAt, ingestedAt: options.quoteEventAt }),
        bidPrice: options.bidPrice ?? 99.99,
        askPrice: options.askPrice ?? 100.01,
        bidSize: 5_000,
        askSize: 5_000,
        sourceOffset: String(options.sourceOffsetBase + idx + 1),
      }))
      const rawTrades = raw.trades.map((t) => ({ ...t, price: 100 }))
      const { snapshot } = streamingFixtureFromRaw(
        { ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades },
        query,
      )
      const baseSession = v59SessionFixture(query.candidateSymbols, accountId, obsAt, openMs, true, false)
      const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
        ...day,
        symbols: perSymbol(() => ({
          close: 100,
          volume: 100_000,
          rangeBps: 180,
          ...(i === 9
            ? { closingBars: Array.from({ length: 30 }, (_, j) => [30 - j, 100, 101, 99, 100, 1000] as const) }
            : {}),
        })),
      }))
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
      const observation = Result.getOrThrow(
        makeJevObservation({
          cycleId: draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          portfolio,
          protocol,
          snapshot,
          xenonHistory,
          equityShortEligibility: baseSession.equityShortEligibility,
        }),
      )
      return { observation, owned: Result.getOrThrow(ownJevObservation(observation.payload)) }
    }

    const f3Obs = makePairObs({ minute: 1, sourceOffsetBase: 10_000 })
    const opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(f3Obs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(f3Obs.owned.verified, { ...opts, featureFlags: OBSERVED_FLAGS }),
    )
    const ctrlArm = buildArmReg('CONTROL', JevResearchPolicy.Incumbent, 'paper-cb-ctrl-01', protocol, sha256('cb-srv'))
    const treatArm = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-cb-treat-01', protocol)
    const f3Reg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar,
      arms: { control: ctrlArm, treatment: treatArm },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const f3RegHash = hash(f3Reg)
    const decodePayload = (o: ReturnType<typeof makePairObs>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const admit = makeAdmittedResponse()
    const veto = makeVetoResponse()
    const exitPricesMicros = Object.fromEntries(protocol.candidateSymbols.map((sym) => [sym, '100500000']))

    const buildStaggered = (options: {
      readonly quote1s?: { readonly bid: number; readonly ask: number }
      readonly quote5s?: { readonly bid: number; readonly ask: number }
      readonly patchLong?: (
        entry: PolicyComparisonReplayInput['retainedResponses'][number],
      ) => PolicyComparisonReplayInput['retainedResponses'][number]
      readonly patchShort?: (
        entry: PolicyComparisonReplayInput['retainedResponses'][number],
      ) => PolicyComparisonReplayInput['retainedResponses'][number]
    }): PolicyComparisonReplayInput => {
      const extraCheckpoints: PolicyComparisonReplayInput['sessions'][number]['checkpoints'][number][] = []
      if (options.quote1s !== undefined) {
        const q1 = makePairObs({
          minute: 1,
          observedAtOffsetMs: 2_000,
          sourceOffsetBase: 20_000,
          quoteEventAt: tPlus1s,
          bidPrice: options.quote1s.bid,
          askPrice: options.quote1s.ask,
          flat: true,
        })
        extraCheckpoints.push({
          opportunityKey: 'q-1s',
          observation: decodePayload(q1),
          exitPricesMicros: {},
          exitAt: '2026-12-29T14:55:00.000Z',
        })
      }
      if (options.quote5s !== undefined) {
        const q5 = makePairObs({
          minute: 1,
          observedAtOffsetMs: 6_000,
          sourceOffsetBase: 30_000,
          quoteEventAt: tPlus5s,
          bidPrice: options.quote5s.bid,
          askPrice: options.quote5s.ask,
          flat: true,
        })
        extraCheckpoints.push({
          opportunityKey: 'q-5s',
          observation: decodePayload(q5),
          exitPricesMicros: {},
          exitAt: '2026-12-29T14:55:00.000Z',
        })
      }
      return {
        schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
        registration: f3Reg,
        asOf: '2026-12-29T23:00:00.000Z',
        openingCashMicros: EQUITY_MICROS,
        incumbentServingDigestAfter: sha256('cb-srv'),
        sessions: [
          {
            sessionDate,
            checkpoints: [
              {
                opportunityKey: 'f3-cb-opp',
                observation: decodePayload(f3Obs),
                exitPricesMicros,
                exitAt: '2026-12-29T14:55:00.000Z',
              },
              ...extraCheckpoints,
            ],
            operatingCosts: {
              control: makeOperatingCosts(
                ctrlArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
              ),
              treatment: makeOperatingCosts(
                treatArm.accountBindingHash,
                sessionDate,
                '2026-12-29T23:00:00.000Z',
                base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
              ),
            },
          },
        ],
        retainedResponses: plan.featureContexts.map((ctx) => {
          const baseEntry: PolicyComparisonReplayInput['retainedResponses'][number] = {
            armId: 'CONTROL',
            sessionDate,
            opportunityKey: 'f3-cb-opp',
            symbol: ctx.order.symbol,
            side: ctx.order.side,
            protocolHash: ctrlArm.policyMaterialHashes.protocolHash,
            response: admit,
            startedAt: observedAt,
            completedAt: ctx.order.tag === 'F3_W1A_L' ? tPlus1s : tPlus5s,
          }
          if (ctx.order.tag === 'F3_W1A_L' && options.patchLong !== undefined) return options.patchLong(baseEntry)
          if (ctx.order.tag === 'F3_W1A_S' && options.patchShort !== undefined) return options.patchShort(baseEntry)
          return baseEntry
        }),
      }
    }

    // 1. Early long leg cannot execute explicitly at t+1s before short companion arrives at t+5s.
    const earlyFill = buildStaggered({
      quote1s: { bid: 99.99, ask: 100.01 },
      quote5s: { bid: 100.09, ask: 100.11 },
      patchLong: (e) => ({ ...e, executedAt: tPlus1s }),
      patchShort: (e) => ({ ...e, executedAt: tPlus5s }),
    })
    expect(Result.isFailure(runPolicyComparisonReplay(earlyFill, f3RegHash, base.artifacts))).toBe(true)

    // 2. Omitted executedAt defers both legs to t+5s: varying t+1s quote does not affect PnL; varying t+5s quote does.
    const deferredBase = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildStaggered({ quote1s: { bid: 99.99, ask: 100.01 }, quote5s: { bid: 100.09, ask: 100.11 } }),
        f3RegHash,
        base.artifacts,
      ),
    )
    const deferredVary1s = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildStaggered({ quote1s: { bid: 99.69, ask: 99.71 }, quote5s: { bid: 100.09, ask: 100.11 } }),
        f3RegHash,
        base.artifacts,
      ),
    )
    const deferredVary5s = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildStaggered({ quote1s: { bid: 99.99, ask: 100.01 }, quote5s: { bid: 100.19, ask: 100.21 } }),
        f3RegHash,
        base.artifacts,
      ),
    )
    expect(deferredBase.arms.control.sessions[0]?.complete).toBe(true)
    expect(deferredBase.arms.control.sessions[0]?.executionCount).toBe(4)
    expect(deferredVary1s.arms.control.totalNetProfitMicros).toBe(deferredBase.arms.control.totalNetProfitMicros)
    expect(deferredVary5s.arms.control.totalNetProfitMicros).not.toBe(deferredBase.arms.control.totalNetProfitMicros)

    // 3. Early leg at cutoff with cutoff-time executionPriceObservedAt cannot reuse it when deferred to t+5s.
    const staleCutoffPrice = buildStaggered({
      patchLong: (e) => ({
        ...e,
        completedAt: observedAt,
        executionPriceMicros: '100010000',
        executionPriceObservedAt: observedAt,
      }),
    })
    expect(Result.isFailure(runPolicyComparisonReplay(staleCutoffPrice, f3RegHash, base.artifacts))).toBe(true)

    // 4. Expired or vetoed companion produces zero trades.
    const expiredCompanion = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildStaggered({ patchShort: (e) => ({ ...e, completedAt: tExpired }) }),
        f3RegHash,
        base.artifacts,
      ),
    )
    const vetoedCompanion = Result.getOrThrow(
      runPolicyComparisonReplay(
        buildStaggered({ patchShort: (e) => ({ ...e, response: veto }) }),
        f3RegHash,
        base.artifacts,
      ),
    )
    expect(expiredCompanion.arms.control.sessions[0]?.executionCount).toBe(0)
    expect(vetoedCompanion.arms.control.sessions[0]?.executionCount).toBe(0)

    // 5. Staggered P2 legs: leg1 arrives at t+1s and fills before $5,000 drawdown-halt fee at t+3s halts leg2 at t+5s.
    const p2Base = singleWindowInput(base, { controlOnly: true })
    const p2Cutoff = p2Base.sessions[0]!.checkpoints[0]!.observation.observedAt
    const p2T1 = new Date(Date.parse(p2Cutoff) + 1_000).toISOString()
    const p2T1Px = new Date(Date.parse(p2Cutoff) + 500).toISOString()
    const p2T3 = new Date(Date.parse(p2Cutoff) + 3_000).toISOString()
    const p2T5 = new Date(Date.parse(p2Cutoff) + 5_000).toISOString()
    const p2T5Px = new Date(Date.parse(p2Cutoff) + 4_500).toISOString()
    const p2Symbols = p2Base.retainedResponses.map((r) => r.symbol)
    const p2Staggered: PolicyComparisonReplayInput = {
      ...p2Base,
      sessions: p2Base.sessions.map((session, idx) =>
        idx !== 0
          ? session
          : {
              ...session,
              delayedFees: {
                control: [
                  {
                    feeEventId: 'fee-p2-halt-midwindow',
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '5000000000',
                    verified: true,
                    incurredAt: p2T3,
                  },
                ],
                treatment: [],
              },
            },
      ),
      retainedResponses: p2Base.retainedResponses.map((entry) => {
        if (entry.symbol === p2Symbols[0]) {
          return {
            ...entry,
            startedAt: p2Cutoff,
            completedAt: p2T1,
            executionPriceMicros: '100020000',
            executionPriceObservedAt: p2T1Px,
          }
        }
        if (entry.symbol === p2Symbols[1]) {
          return {
            ...entry,
            startedAt: p2Cutoff,
            completedAt: p2T5,
            executionPriceMicros: '100020000',
            executionPriceObservedAt: p2T5Px,
          }
        }
        return { ...entry, response: veto }
      }),
    }
    const p2Report = Result.getOrThrow(runPolicyComparisonReplay(p2Staggered, base.registrationHash, base.artifacts))
    expect(p2Report.arms.control.sessions[0]?.complete).toBe(true)
    expect(p2Report.arms.control.sessions[0]?.executionCount).toBe(2)
  })

  test('review fix (PRRT_kwDOLkRLus7LTRvN): enforces execution-time risk, halt, sizing, and bracket bounds on immediate LONG/SHORT fills under nonzero slippage', () => {
    const base = buildReplayFixture()
    const protocol = candidateJevProtocolV60Document
    const sessionDate = '2026-12-29' as const
    const cp0 = base.replayInput.sessions[0]!.checkpoints[0]!
    const cp0Cutoff = cp0.observation.observedAt
    const applySlip = (priceMicros: bigint, side: 'LONG' | 'SHORT', bps: number): bigint => {
      if (bps === 0) return priceMicros
      const factor = side === 'LONG' ? 10_000n + BigInt(bps) : 10_000n - BigInt(bps)
      const adjusted = (priceMicros * factor) / 10_000n
      return adjusted > 0n ? adjusted : 1n
    }
    const quoteMicrosFor = (obs: typeof JevObservationSchema.Type, symbol: string, side: 'LONG' | 'SHORT'): bigint => {
      let best: { readonly event_at: string; readonly bid_price: string; readonly ask_price: string } | undefined
      for (const q of obs.rows.quotes as readonly {
        readonly symbol: string
        readonly event_at: string
        readonly bid_price: string
        readonly ask_price: string
      }[]) {
        if (q.symbol !== symbol) continue
        if (best === undefined || q.event_at >= best.event_at) best = q
      }
      if (best === undefined) throw new Error(`Missing quote for ${symbol}`)
      return BigInt(Math.round(Number(side === 'LONG' ? best.ask_price : best.bid_price) * 1_000_000))
    }

    const cp0Obs = makeRollingObservation({
      sessionDate,
      minute: 180,
      protocol,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return 90
        if (symbol === 'AMD') return 65
        if (symbol === 'MSFT') return 80
        if (symbol === 'QQQ') return 45
        return 40
      },
    })
    const cp0Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(cp0Obs.owned.verified, undefined, { featureFlags: OBSERVED_FLAGS }, 'verified'),
    )
    const cp0Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(cp0Obs.owned.verified, { ...cp0Opts, featureFlags: OBSERVED_FLAGS }),
    )
    const nvdaCtx = cp0Plan.featureContexts.find((ctx) => ctx.order.symbol === 'NVDA')!
    expect(nvdaCtx.order.side).toBe('LONG')
    const nvdaRefEntry = quoteMicrosFor(cp0.observation, 'NVDA', 'LONG')
    const nvdaRefExit = BigInt(cp0.exitPricesMicros['NVDA']!)
    const perOrderRiskBudgetMicros = (BigInt(EQUITY_MICROS) * 70n) / 10_000n // 70bp on $100k = $700

    const singleLongInput = (options?: {
      readonly slippageBps?: number
      readonly delayedFeeMicros?: string
      readonly patchNvda?: Partial<PolicyComparisonReplayInput['retainedResponses'][number]>
    }): PolicyComparisonReplayInput => {
      const delayedFeeMicros = options?.delayedFeeMicros
      const baseSingle = singleWindowInput(base, {
        controlOnly: true,
        patchControl: (entry) =>
          entry.symbol === 'NVDA'
            ? { ...entry, response: makeAdmittedResponse(), ...options?.patchNvda }
            : { ...entry, response: makeVetoResponse() },
      })
      return {
        ...baseSingle,
        ...(options?.slippageBps === undefined ? {} : { slippageBps: options.slippageBps }),
        ...(delayedFeeMicros === undefined
          ? {}
          : {
              sessions: baseSingle.sessions.map((session, sIdx) =>
                sIdx !== 0
                  ? session
                  : {
                      ...session,
                      delayedFees: {
                        control: [
                          {
                            feeEventId: `fee-imm-long-${delayedFeeMicros}`,
                            armId: 'CONTROL',
                            accountId: base.registration.arms.control.accountId,
                            amountMicros: delayedFeeMicros,
                            verified: true,
                            incurredAt: '2026-12-29T17:30:00.000Z',
                          },
                        ],
                        treatment: [],
                      },
                    },
              ),
            }),
      }
    }

    // 1. Immediate LONG nonzero slippage resizes shares by stop-loss risk budget, not just ~1% notional.
    const longZero = Result.getOrThrow(
      runPolicyComparisonReplay(singleLongInput({ slippageBps: 0 }), base.registrationHash, base.artifacts),
    )
    const longSlip100 = Result.getOrThrow(
      runPolicyComparisonReplay(singleLongInput({ slippageBps: 100 }), base.registrationHash, base.artifacts),
    )
    expect(longZero.arms.control.sessions[0]?.complete).toBe(true)
    expect(longSlip100.arms.control.sessions[0]?.complete).toBe(true)
    expect(longZero.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(longSlip100.arms.control.sessions[0]?.executionCount).toBe(2)
    const longZeroTurnover = BigInt(longZero.arms.control.sessions[0]!.turnoverNotionalMicros!)
    const longSlip100Turnover = BigInt(longSlip100.arms.control.sessions[0]!.turnoverNotionalMicros!)
    const longZeroUnit = nvdaRefEntry + nvdaRefExit
    const longSlip100Entry = applySlip(nvdaRefEntry, 'LONG', 100)
    const longSlip100Exit = applySlip(nvdaRefExit, 'SHORT', 100)
    const longSlip100Unit = longSlip100Entry + longSlip100Exit
    expect(longZeroTurnover % longZeroUnit).toBe(0n)
    expect(longSlip100Turnover % longSlip100Unit).toBe(0n)
    const longZeroShares = longZeroTurnover / longZeroUnit
    const longSlip100Shares = longSlip100Turnover / longSlip100Unit
    const notionalOnlyShares = (longZeroShares * nvdaRefEntry) / longSlip100Entry
    expect(longSlip100Shares).toBeGreaterThan(0n)
    expect(longSlip100Shares).toBeLessThan(notionalOnlyShares)
    const longSlip100Econ = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol,
        symbol: 'NVDA',
        side: 'LONG',
        feeAt: cp0Cutoff,
        entryPriceMicros: longSlip100Entry,
        exposurePriceMicros: longSlip100Entry,
        stopLimitPriceMicros: nvdaCtx.order.bracketMicros.stopLimitPriceMicros,
        shares: longSlip100Shares,
      }),
    )
    expect(longSlip100Econ.conservativeStopLossMicros).toBeLessThanOrEqual(perOrderRiskBudgetMicros)

    // 2. Immediate SHORT nonzero slippage resizes shares against slipped short fill and higher bid exposure price.
    const shortObs = makeRollingObservation({
      sessionDate,
      minute: 180,
      protocol,
      retFor: (symbol) => {
        if (symbol === 'NVDA') return -90
        if (symbol === 'AMD') return -65
        if (symbol === 'MSFT') return -80
        if (symbol === 'QQQ') return -45
        return -40
      },
    })
    const shortOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        shortObs.owned.verified,
        undefined,
        { featureFlags: OBSERVED_FLAGS },
        'verified',
      ),
    )
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortObs.owned.verified, { ...shortOpts, featureFlags: OBSERVED_FLAGS }),
    )
    const shortCtx = shortPlan.featureContexts.find((ctx) => ctx.order.side === 'SHORT')!
    const shortCtrl = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-imm-short-ctrl-01',
      protocol,
      sha256('imm-short-srv'),
    )
    const shortTreat = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-imm-short-treat-01', protocol)
    const shortReg: PolicyComparisonRegistration = {
      ...base.replayInput.registration,
      calendar: makeCalendarForDates([sessionDate]),
      arms: { control: shortCtrl, treatment: shortTreat },
      comparisonRule: {
        ...base.replayInput.registration.comparisonRule,
        stoppingRule: { ...base.replayInput.registration.comparisonRule.stoppingRule, minimumRegisteredSessions: 1 },
      },
    }
    const shortRegHash = hash(shortReg)
    const decodeObs = (o: ReturnType<typeof makeRollingObservation>) =>
      Schema.decodeUnknownSync(JevObservationSchema)(JSON.parse(JSON.stringify(o.observation.payload)))
    const shortPayload = decodeObs(shortObs)
    const shortRefEntry = quoteMicrosFor(shortPayload, shortCtx.order.symbol, 'SHORT')
    const shortRefExit = 99_000_000n
    const shortReplayInput = (slippageBps: number): PolicyComparisonReplayInput => ({
      schemaVersion: 'bayn.jev-policy-comparison-replay.v1',
      registration: shortReg,
      asOf: '2026-12-29T23:00:00.000Z',
      openingCashMicros: EQUITY_MICROS,
      slippageBps,
      incumbentServingDigestAfter: sha256('imm-short-srv'),
      sessions: [
        {
          sessionDate,
          checkpoints: [
            {
              opportunityKey: 'imm-short-opp-180',
              observation: shortPayload,
              exitPricesMicros: Object.fromEntries(protocol.candidateSymbols.map((sym) => [sym, '99000000'])),
              exitAt: '2026-12-29T17:55:00.000Z',
            },
          ],
          operatingCosts: {
            control: makeOperatingCosts(
              shortCtrl.accountBindingHash,
              sessionDate,
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash!,
            ),
            treatment: makeOperatingCosts(
              shortTreat.accountBindingHash,
              sessionDate,
              '2026-12-29T23:00:00.000Z',
              base.replayInput.sessions[0]!.operatingCosts.treatment.coverage[0]!.sourceHash!,
            ),
          },
        },
      ],
      retainedResponses: shortPlan.featureContexts.map((ctx) => ({
        armId: 'CONTROL' as const,
        sessionDate,
        opportunityKey: 'imm-short-opp-180',
        symbol: ctx.order.symbol,
        side: ctx.order.side,
        protocolHash: shortCtrl.policyMaterialHashes.protocolHash,
        response: ctx.order.symbol === shortCtx.order.symbol ? makeAdmittedResponse() : makeVetoResponse(),
        startedAt: shortObs.observedAt,
        completedAt: shortObs.observedAt,
      })),
    })

    const shortZero = Result.getOrThrow(runPolicyComparisonReplay(shortReplayInput(0), shortRegHash, base.artifacts))
    const shortSlip100 = Result.getOrThrow(
      runPolicyComparisonReplay(shortReplayInput(100), shortRegHash, base.artifacts),
    )
    expect(shortZero.arms.control.sessions[0]?.complete).toBe(true)
    expect(shortSlip100.arms.control.sessions[0]?.complete).toBe(true)
    expect(shortZero.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(shortSlip100.arms.control.sessions[0]?.executionCount).toBe(2)
    const shortZeroTurnover = BigInt(shortZero.arms.control.sessions[0]!.turnoverNotionalMicros!)
    const shortSlip100Turnover = BigInt(shortSlip100.arms.control.sessions[0]!.turnoverNotionalMicros!)
    const shortZeroUnit = shortRefEntry + shortRefExit
    const shortSlip100Entry = applySlip(shortRefEntry, 'SHORT', 100)
    const shortSlip100Exit = applySlip(shortRefExit, 'LONG', 100)
    const shortSlip100Unit = shortSlip100Entry + shortSlip100Exit
    expect(shortZeroTurnover % shortZeroUnit).toBe(0n)
    expect(shortSlip100Turnover % shortSlip100Unit).toBe(0n)
    const shortZeroShares = shortZeroTurnover / shortZeroUnit
    const shortSlip100Shares = shortSlip100Turnover / shortSlip100Unit
    expect(shortSlip100Shares).toBeGreaterThan(0n)
    expect(shortSlip100Shares).toBeLessThan(shortZeroShares)
    const shortSlip100Econ = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol,
        symbol: shortCtx.order.symbol,
        side: 'SHORT',
        feeAt: shortObs.observedAt,
        entryPriceMicros: shortSlip100Entry,
        exposurePriceMicros: shortRefEntry,
        stopLimitPriceMicros: shortCtx.order.bracketMicros.stopLimitPriceMicros,
        shares: shortSlip100Shares,
      }),
    )
    expect(shortSlip100Econ.conservativeStopLossMicros).toBeLessThanOrEqual(perOrderRiskBudgetMicros)

    // 3. Immediate multi-leg basket with partial session headroom ($3,500 delayed fee) and nonzero slippage.
    const basketSingle = singleWindowInput(base, { controlOnly: true })
    const withPartialFee = (slippageBps: number): PolicyComparisonReplayInput => ({
      ...basketSingle,
      slippageBps,
      sessions: basketSingle.sessions.map((session, sIdx) =>
        sIdx !== 0
          ? session
          : {
              ...session,
              delayedFees: {
                control: [
                  {
                    feeEventId: `fee-imm-basket-${slippageBps}`,
                    armId: 'CONTROL',
                    accountId: base.registration.arms.control.accountId,
                    amountMicros: '3500000000',
                    verified: true,
                    incurredAt: '2026-12-29T17:30:00.000Z',
                  },
                ],
                treatment: [],
              },
            },
      ),
    })
    const basketZero = Result.getOrThrow(
      runPolicyComparisonReplay(withPartialFee(0), base.registrationHash, base.artifacts),
    )
    const basketSlip100 = Result.getOrThrow(
      runPolicyComparisonReplay(withPartialFee(100), base.registrationHash, base.artifacts),
    )
    expect(basketZero.arms.control.sessions[0]?.complete).toBe(true)
    expect(basketSlip100.arms.control.sessions[0]?.complete).toBe(true)
    expect(basketZero.arms.control.sessions[0]?.executionCount).toBeGreaterThan(0)
    expect(basketSlip100.arms.control.sessions[0]?.executionCount).toBeGreaterThan(0)
    const basketZeroTurnover = BigInt(basketZero.arms.control.sessions[0]!.turnoverNotionalMicros!)
    const basketSlip100Turnover = BigInt(basketSlip100.arms.control.sessions[0]!.turnoverNotionalMicros!)
    // Notional-only resizing at +100bp would barely reduce turnover (~0%); stop-risk resizing shrinks it substantially.
    expect(basketSlip100Turnover).toBeLessThan((basketZeroTurnover * 90n) / 100n)

    // 4. Immediate tight-headroom boundary (1 share fits at 0bp, 0 shares fit at 150bp) and hard halt (400bp fee).
    const oneShareZero = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol,
        symbol: 'NVDA',
        side: 'LONG',
        feeAt: cp0Cutoff,
        entryPriceMicros: nvdaRefEntry,
        exposurePriceMicros: nvdaRefEntry,
        stopLimitPriceMicros: nvdaCtx.order.bracketMicros.stopLimitPriceMicros,
        shares: 1n,
      }),
    )
    const nvdaSlip150Entry = applySlip(nvdaRefEntry, 'LONG', 150)
    const oneShareSlip150 = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol,
        symbol: 'NVDA',
        side: 'LONG',
        feeAt: cp0Cutoff,
        entryPriceMicros: nvdaSlip150Entry,
        exposurePriceMicros: nvdaSlip150Entry,
        stopLimitPriceMicros: nvdaCtx.order.bracketMicros.stopLimitPriceMicros,
        shares: 1n,
      }),
    )
    const boundaryHeadroom = oneShareZero.conservativeStopLossMicros + 100_000n
    expect(oneShareSlip150.conservativeStopLossMicros).toBeGreaterThan(boundaryHeadroom)
    const boundaryFee = (4_000_000_000n - boundaryHeadroom).toString()
    const boundaryZero = Result.getOrThrow(
      runPolicyComparisonReplay(
        singleLongInput({ slippageBps: 0, delayedFeeMicros: boundaryFee }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    const boundarySlip150 = Result.getOrThrow(
      runPolicyComparisonReplay(
        singleLongInput({ slippageBps: 150, delayedFeeMicros: boundaryFee }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    const hardHalted = Result.getOrThrow(
      runPolicyComparisonReplay(
        singleLongInput({ slippageBps: 0, delayedFeeMicros: '4000000000' }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(boundaryZero.arms.control.sessions[0]?.complete).toBe(true)
    expect(boundaryZero.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(boundarySlip150.arms.control.sessions[0]?.complete).toBe(true)
    expect(boundarySlip150.arms.control.sessions[0]?.executionCount).toBe(0)
    expect(hardHalted.arms.control.sessions[0]?.complete).toBe(true)
    expect(hardHalted.arms.control.sessions[0]?.executionCount).toBe(0)

    // 5. Immediate LONG/SHORT bracket boundaries reject crossed target, crossed stop, min stop distance, and drift cleanly.
    for (const [label, bad] of [
      [
        'long-slip-1520',
        runPolicyComparisonReplay(singleLongInput({ slippageBps: 1520 }), base.registrationHash, base.artifacts),
      ],
      ['short-slip-1520', runPolicyComparisonReplay(shortReplayInput(1520), shortRegHash, base.artifacts)],
      ['short-slip-10000', runPolicyComparisonReplay(shortReplayInput(10_000), shortRegHash, base.artifacts)],
      [
        'long-crossed-stop',
        runPolicyComparisonReplay(
          singleLongInput({
            patchNvda: {
              executionPriceMicros: (nvdaCtx.order.bracketMicros.stopPriceMicros - 10_000n).toString(),
              executionPriceObservedAt: cp0Cutoff,
            },
          }),
          base.registrationHash,
          base.artifacts,
        ),
      ],
      [
        'long-min-stop-distance',
        runPolicyComparisonReplay(
          singleLongInput({
            patchNvda: {
              executionPriceMicros: (nvdaCtx.order.bracketMicros.stopPriceMicros + 50_000n).toString(),
              executionPriceObservedAt: cp0Cutoff,
            },
          }),
          base.registrationHash,
          base.artifacts,
        ),
      ],
      [
        'long-drift-exceeded',
        runPolicyComparisonReplay(
          singleLongInput({
            patchNvda: {
              executionPriceMicros: '101500000',
              executionPriceObservedAt: cp0Cutoff,
            },
          }),
          base.registrationHash,
          base.artifacts,
        ),
      ],
    ] as const) {
      const report = Result.getOrThrow(bad)
      expect({ label, complete: report.arms.control.sessions[0]?.complete }).toEqual({ label, complete: true })
      expect({ label, executionCount: report.arms.control.sessions[0]?.executionCount }).toEqual({
        label,
        executionCount: 0,
      })
    }

    // 6. Deferred LONG fill with nonzero slippage matches immediate LONG sizing at the same ref price.
    const deferredSlip100 = Result.getOrThrow(
      runPolicyComparisonReplay(
        singleLongInput({
          slippageBps: 100,
          patchNvda: {
            startedAt: cp0Cutoff,
            completedAt: '2026-12-29T17:31:05.000Z',
            executedAt: '2026-12-29T17:31:05.000Z',
            executionPriceMicros: nvdaRefEntry.toString(),
            executionPriceObservedAt: '2026-12-29T17:31:04.000Z',
          },
        }),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(deferredSlip100.arms.control.sessions[0]?.complete).toBe(true)
    expect(deferredSlip100.arms.control.sessions[0]?.executionCount).toBe(2)
    expect(deferredSlip100.arms.control.sessions[0]?.turnoverNotionalMicros).toBe(
      longSlip100.arms.control.sessions[0]!.turnoverNotionalMicros,
    )
  }, 60_000)

  test('review fix (PRRT_kwDOLkRLus7LTd2x): applies prior-session opening-boundary delayed fees before baseline while keeping same-clock current-session fees separate across sessions', () => {
    const base = buildReplayFixture()
    const ctrlAccountId = base.registration.arms.control.accountId
    const ctrlAccountBindingHash = base.registration.arms.control.accountBindingHash
    const treatAccountBindingHash = base.registration.arms.treatment.accountBindingHash
    const costCoverageHash = base.replayInput.sessions[0]!.operatingCosts.control.coverage[0]!.sourceHash
    if (costCoverageHash === null) throw new Error('Expected non-null cost coverage sourceHash')
    const baseSingle = singleWindowInput(base, { controlOnly: true })

    const makeFee = (
      feeEventId: string,
      amountMicros: bigint,
      incurredAt: string,
    ): PolicyComparisonReplayInput['sessions'][number]['delayedFees'] extends
      | { readonly control: readonly (infer F)[] }
      | undefined
      ? F
      : never => ({
      feeEventId,
      armId: 'CONTROL',
      accountId: ctrlAccountId,
      amountMicros: amountMicros.toString(),
      verified: true,
      incurredAt,
    })

    const withFeesBySession = (
      input: PolicyComparisonReplayInput,
      feesBySession: readonly (readonly ReturnType<typeof makeFee>[])[],
    ): PolicyComparisonReplayInput => ({
      ...input,
      sessions: input.sessions.map((session, sIdx) => ({
        ...session,
        delayedFees: {
          control: feesBySession[sIdx] ?? [],
          treatment: [],
        },
      })),
    })

    const baseReport = Result.getOrThrow(runPolicyComparisonReplay(baseSingle, base.registrationHash, base.artifacts))
    const baseS0Net = BigInt(baseReport.arms.control.sessions[0]!.netEconomicPnlMicros!)
    const baseS1Net = BigInt(baseReport.arms.control.sessions[1]!.netEconomicPnlMicros!)
    const baseTotalNet = BigInt(baseReport.arms.control.totalNetProfitMicros!)

    // 1. Isolation: prior-session fee at open_1 vs same-clock current-session fee at open_1 vs both.
    const f0AtOpen1 = 1_100_000n
    const f1AtOpen1 = 2_200_000n
    const onlyF0 = Result.getOrThrow(
      runPolicyComparisonReplay(
        withFeesBySession(baseSingle, [[makeFee('f0-at-open1', f0AtOpen1, '2026-12-30T14:30:00.000Z')], []]),
        base.registrationHash,
        base.artifacts,
      ),
    )
    const onlyF1 = Result.getOrThrow(
      runPolicyComparisonReplay(
        withFeesBySession(baseSingle, [[], [makeFee('f1-at-open1', f1AtOpen1, '2026-12-30T14:30:00.000Z')]]),
        base.registrationHash,
        base.artifacts,
      ),
    )
    const bothOpen1 = Result.getOrThrow(
      runPolicyComparisonReplay(
        withFeesBySession(baseSingle, [
          [makeFee('f0-at-open1', f0AtOpen1, '2026-12-30T14:30:00.000Z')],
          [makeFee('f1-at-open1', f1AtOpen1, '2026-12-30T14:30:00.000Z')],
        ]),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(onlyF0.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(onlyF0.arms.control.sessions[0]?.delayedFeeMicros).toBe(f0AtOpen1.toString())
    expect(onlyF0.arms.control.sessions[1]?.delayedFeeMicros).toBe('0')
    expect(onlyF0.arms.control.sessions[1]?.maxSessionLossMicros).toBe('0')
    expect(BigInt(onlyF0.arms.control.sessions[0]!.netEconomicPnlMicros!)).toBe(baseS0Net - f0AtOpen1)
    expect(BigInt(onlyF0.arms.control.totalNetProfitMicros!)).toBe(baseTotalNet - f0AtOpen1)

    expect(onlyF1.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(onlyF1.arms.control.sessions[0]?.delayedFeeMicros).toBe('0')
    expect(onlyF1.arms.control.sessions[1]?.delayedFeeMicros).toBe(f1AtOpen1.toString())
    expect(onlyF1.arms.control.sessions[1]?.maxSessionLossMicros).toBe(f1AtOpen1.toString())
    expect(BigInt(onlyF1.arms.control.sessions[1]!.netEconomicPnlMicros!)).toBe(baseS1Net - f1AtOpen1)
    expect(BigInt(onlyF1.arms.control.totalNetProfitMicros!)).toBe(baseTotalNet - f1AtOpen1)

    expect(bothOpen1.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(bothOpen1.arms.control.sessions[0]?.delayedFeeMicros).toBe(f0AtOpen1.toString())
    expect(bothOpen1.arms.control.sessions[1]?.delayedFeeMicros).toBe(f1AtOpen1.toString())
    expect(bothOpen1.arms.control.sessions[1]?.maxSessionLossMicros).toBe(f1AtOpen1.toString())
    expect(BigInt(bothOpen1.arms.control.sessions[0]!.netEconomicPnlMicros!)).toBe(baseS0Net - f0AtOpen1)
    expect(BigInt(bothOpen1.arms.control.sessions[1]!.netEconomicPnlMicros!)).toBe(baseS1Net - f1AtOpen1)
    expect(BigInt(bothOpen1.arms.control.totalNetProfitMicros!)).toBe(baseTotalNet - f0AtOpen1 - f1AtOpen1)

    // 2. Boundary neighbors: post-close0, exact open_1 (both sessions), in-s1, and post-close1.
    const f0PostClose0 = 300_000n
    const f0InS1 = 400_000n
    const f0AfterClose1 = 500_000n
    const f0NeighborTotal = f0PostClose0 + f0AtOpen1 + f0InS1 + f0AfterClose1
    const neighborsInput = withFeesBySession(baseSingle, [
      [
        makeFee('f0-post-close0', f0PostClose0, '2026-12-29T21:30:00.000Z'),
        makeFee('f0-at-open1', f0AtOpen1, '2026-12-30T14:30:00.000Z'),
        makeFee('f0-in-s1', f0InS1, '2026-12-30T16:00:00.000Z'),
        makeFee('f0-after-close1', f0AfterClose1, '2026-12-30T21:30:00.000Z'),
      ],
      [makeFee('f1-at-open1', f1AtOpen1, '2026-12-30T14:30:00.000Z')],
    ])
    const neighborsRun1 = Result.getOrThrow(
      runPolicyComparisonReplay(neighborsInput, base.registrationHash, base.artifacts),
    )
    const neighborsRun2 = Result.getOrThrow(
      runPolicyComparisonReplay(neighborsInput, base.registrationHash, base.artifacts),
    )
    expect(neighborsRun1.reportHash).toBe(neighborsRun2.reportHash)
    expect(neighborsRun1.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(neighborsRun1.arms.control.sessions[0]?.delayedFeeMicros).toBe(f0NeighborTotal.toString())
    expect(neighborsRun1.arms.control.sessions[1]?.delayedFeeMicros).toBe(f1AtOpen1.toString())
    expect(BigInt(neighborsRun1.arms.control.sessions[0]!.netEconomicPnlMicros!)).toBe(baseS0Net - f0NeighborTotal)
    expect(BigInt(neighborsRun1.arms.control.sessions[1]!.netEconomicPnlMicros!)).toBe(baseS1Net - f1AtOpen1)
    expect(BigInt(neighborsRun1.arms.control.totalNetProfitMicros!)).toBe(baseTotalNet - f0NeighborTotal - f1AtOpen1)
    expect(neighborsRun1.arms.control.sessions[1]?.maxSessionLossMicros).toBe(
      (f1AtOpen1 + f0InS1 + f0AfterClose1).toString(),
    )

    // 3. Large prior-session fee at open_1 triggers risk breach while reconciling cleanly without error.
    const breachFee = BigInt(base.registration.arms.control.riskPolicy.maxDrawdownMicros) + 1_000_000n
    const breachReport = Result.getOrThrow(
      runPolicyComparisonReplay(
        withFeesBySession(baseSingle, [[makeFee('f0-breach-open1', breachFee, '2026-12-30T14:30:00.000Z')], []]),
        base.registrationHash,
        base.artifacts,
      ),
    )
    expect(breachReport.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(BigInt(breachReport.arms.control.maxDrawdownMicros!)).toBeGreaterThan(
      BigInt(base.registration.arms.control.riskPolicy.maxDrawdownMicros),
    )
    expect(breachReport.arms.control.sessions[1]?.maxSessionLossMicros).toBe('0')
    if (breachReport.checks !== null) {
      expect(breachReport.checks.withinRiskLimits).toBe(false)
    }

    // 4. 3-session replay: prior-session fees at open_1 and open_2 + same-clock session-2 fee, zero double-charging.
    const threeDates = ['2026-12-29', '2026-12-30', '2026-12-31'] as const
    const threeAsOf = '2026-12-31T23:00:00.000Z'
    const threeReg: PolicyComparisonRegistration = {
      ...base.registration,
      calendar: makeCalendarForDates(threeDates),
    }
    const threeRegHash = hash(threeReg)
    const f0AtOpen2 = 700_000n
    const f1AtOpen2 = 800_000n
    const f2AtOpen2 = 900_000n
    const threeInput: PolicyComparisonReplayInput = {
      ...baseSingle,
      registration: threeReg,
      asOf: threeAsOf,
      retainedResponses: [],
      sessions: threeDates.map((sessionDate, sIdx) => ({
        sessionDate,
        checkpoints: [],
        delayedFees: {
          control:
            sIdx === 0
              ? [
                  makeFee('s0-at-open1', f0AtOpen1, '2026-12-30T14:30:00.000Z'),
                  makeFee('s0-at-open2', f0AtOpen2, '2026-12-31T14:30:00.000Z'),
                ]
              : sIdx === 1
                ? [makeFee('s1-at-open2', f1AtOpen2, '2026-12-31T14:30:00.000Z')]
                : [makeFee('s2-at-open2', f2AtOpen2, '2026-12-31T14:30:00.000Z')],
          treatment: [],
        },
        operatingCosts: {
          control: makeOperatingCosts(ctrlAccountBindingHash, sessionDate, threeAsOf, costCoverageHash),
          treatment: makeOperatingCosts(treatAccountBindingHash, sessionDate, threeAsOf, costCoverageHash),
        },
      })),
    }
    const threeReport = Result.getOrThrow(runPolicyComparisonReplay(threeInput, threeRegHash, base.artifacts))
    expect(threeReport.arms.control.sessions.length).toBe(3)
    expect(threeReport.arms.control.sessions.every((s) => s.complete)).toBe(true)
    expect(threeReport.arms.control.sessions[0]?.delayedFeeMicros).toBe((f0AtOpen1 + f0AtOpen2).toString())
    expect(threeReport.arms.control.sessions[1]?.delayedFeeMicros).toBe(f1AtOpen2.toString())
    expect(threeReport.arms.control.sessions[2]?.delayedFeeMicros).toBe(f2AtOpen2.toString())
    expect(threeReport.arms.control.sessions[0]?.netEconomicPnlMicros).toBe((-(f0AtOpen1 + f0AtOpen2)).toString())
    expect(threeReport.arms.control.sessions[1]?.netEconomicPnlMicros).toBe((-f1AtOpen2).toString())
    expect(threeReport.arms.control.sessions[2]?.netEconomicPnlMicros).toBe((-f2AtOpen2).toString())
    expect(threeReport.arms.control.totalNetProfitMicros).toBe(
      (-(f0AtOpen1 + f0AtOpen2 + f1AtOpen2 + f2AtOpen2)).toString(),
    )
    expect(threeReport.arms.control.sessions[1]?.maxSessionLossMicros).toBe('0')
    expect(threeReport.arms.control.sessions[2]?.maxSessionLossMicros).toBe(f2AtOpen2.toString())
    expect(threeReport.arms.control.maxDrawdownMicros).toBe((f0AtOpen1 + f0AtOpen2 + f1AtOpen2 + f2AtOpen2).toString())
  })
})
