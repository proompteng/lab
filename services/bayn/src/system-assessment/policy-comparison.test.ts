import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV61Document,
  jevBehaviorHashForProtocol,
} from '../jev/protocol'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { costAttributionRule } from './cost-attribution'
import {
  assessPolicyComparison,
  classifyOpeningRangePosition,
  evaluateExitPolicyComparison,
  ExclusionDisposition,
  NoXenonProposalReason,
  summarizeExclusionBreakdown,
  validatePolicyComparisonRegistration,
  type ComparisonArmEvidence,
  type ComparisonArmRegistration,
  type PolicyComparisonEvidence,
  type PolicyComparisonRegistration,
} from './policy-comparison'
import { selectRollingSlotAlternative } from './policy-comparison-experiments'
import { exactStrategyPolicyMaterial, makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
type DeepMutable<T> = { -readonly [K in keyof T]: DeepMutable<T[K]> }
const cloneMutable = <T>(value: T): DeepMutable<T> => structuredClone(value) as DeepMutable<T>

const buildCalendar = () =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          { date: '2026-12-29', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
          { date: '2026-12-30', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
        ],
        { start: '2026-12-29', end: '2026-12-30' },
      ),
    ),
  )

const buildArmReg = (
  armId: 'CONTROL' | 'TREATMENT' | 'RANK_ONLY',
  role: JevResearchPolicy,
  accountId: string,
  protocol:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
    | typeof candidateJevProtocolV61Document,
  incumbentServingDigest?: string,
): ComparisonArmRegistration => {
  const binding = Result.getOrThrow(
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
  )
  const material = Result.getOrThrow(exactStrategyPolicyMaterial(binding))
  const riskPolicy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, protocol.universe))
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
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      effectiveUntil: '2027-01-31T00:00:00.000Z',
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

const makeComparisonFixture = (options?: {
  readonly experimentKind?: PolicyComparisonRegistration['experimentKind']
  readonly includeRankOnly?: boolean
  readonly samePolicy?: boolean
  readonly treatmentProtocol?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
    | typeof candidateJevProtocolV61Document
  readonly requestDiff?: boolean
  readonly controlPnls?: readonly [string, string]
  readonly treatmentPnls?: readonly [string, string]
  readonly rankOnlyPnls?: readonly [string, string]
  readonly servingDigest?: string
  readonly supportBounds?: readonly [string, string]
  readonly minimumUsefulMicros?: string
  readonly changedField?: string
  readonly prospective?: boolean
}) => {
  const experimentKind = options?.experimentKind ?? 'SELECTION_ALTERNATIVE'
  const scope =
    experimentKind === 'SELECTION_ALTERNATIVE'
      ? 'SELECTION'
      : experimentKind === 'EVIDENCE_OPENING_RANGE'
        ? 'EVIDENCE'
        : experimentKind === 'EXIT_MANAGEMENT'
          ? 'EXIT'
          : 'PLUMBING'
  const servingDigest = options?.servingDigest ?? sha256('serving-incumbent-digest-v1')
  const controlProtocol = candidateJevProtocolV60Document
  const treatmentProtocol =
    options?.treatmentProtocol ??
    (experimentKind === 'EVIDENCE_OPENING_RANGE' && options?.samePolicy !== true
      ? candidateJevProtocolV60OrderFlowDocument
      : candidateJevProtocolV60Document)

  const control = buildArmReg(
    'CONTROL',
    JevResearchPolicy.Incumbent,
    'paper-control-01',
    controlProtocol,
    servingDigest,
  )
  const treatment = buildArmReg('TREATMENT', JevResearchPolicy.Candidate, 'paper-treatment-01', treatmentProtocol)
  const rankOnly = options?.includeRankOnly
    ? buildArmReg('RANK_ONLY', JevResearchPolicy.Incumbent, 'paper-rank-only-01', controlProtocol)
    : undefined

  const artifacts = new Map<string, Uint8Array>()
  const retain = (label: string) => {
    const digest = sha256(label)
    artifacts.set(digest, new TextEncoder().encode(label))
    return digest
  }
  const retainReceipt = (receipt: {
    readonly armId: ComparisonArmRegistration['armId']
    readonly protocolHash: string
    readonly requestHash: string
    readonly opportunityKey: string
    readonly judgmentId: string
  }) => {
    const bytes = new TextEncoder().encode(JSON.stringify(receipt))
    const digest = sha256(bytes)
    artifacts.set(digest, bytes)
    return digest
  }
  const minUsefulSourceHash = retain('min-useful-source-artifact')
  const supportSourceHash = retain('support-source-artifact')
  const costCoverageHash = retain('cost-coverage-source-artifact')
  const witnessHash = retain('incumbent-store-witness-artifact')
  const pairSealHash = retain('candidate-pair-seal-artifact')
  const [supportLow, supportHigh] = options?.supportBounds ?? ['-50000000', '50000000']

  const registration: PolicyComparisonRegistration = {
    schemaVersion: 'bayn.jev-policy-comparison-registration.v1',
    experimentKind,
    registeredAt: '2026-12-28T12:00:00.000Z',
    attemptIndex: 1,
    registeredClaimCount: rankOnly === undefined ? 2 : 3,
    calendar: buildCalendar(),
    informationCutoffRule: 'DECISION_OBSERVED_AT_NO_LOOKAHEAD',
    primaryOutcome: 'PAIRED_NET_PROFIT_PER_REGISTERED_SESSION_AFTER_COSTS',
    treatment: {
      singleFactorScope: scope,
      changedField:
        options?.changedField ??
        (experimentKind === 'SELECTION_ALTERNATIVE'
          ? 'selector.lowestUnpinnedSlot'
          : experimentKind === 'EVIDENCE_OPENING_RANGE'
            ? 'evidence.openingRangePosition'
            : experimentKind === 'EXIT_MANAGEMENT'
              ? 'exit.managementAdvice'
              : 'plumbing.noop'),
      controlValue: experimentKind === 'PLUMBING_IDENTICAL_ARM' ? 'baseline' : 'baseline',
      treatmentValue: experimentKind === 'PLUMBING_IDENTICAL_ARM' ? 'baseline' : 'treatment',
      description: 'Single-factor isolated policy comparison',
    },
    arms: {
      control,
      treatment,
      ...(rankOnly === undefined ? {} : { rankOnly }),
    },
    costAllocationPlans: [],
    comparisonRule: {
      maxPaidRequestsPerOpportunity: 1,
      minimumUsefulNetImprovementPerSessionMicros: options?.minimumUsefulMicros ?? '1000000',
      minimumUsefulSourceHash: minUsefulSourceHash,
      stoppingRule: {
        kind: 'FIXED_REGISTERED_CALENDAR_NO_INTERIM_STOP',
        minimumRegisteredSessions: 2,
        maximumBudgetMicros: '100000000',
      },
      statisticalPlan: {
        method: 'CONDITIONAL_HOEFFDING_V1',
        meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS',
        supports: [
          {
            policy: 'CONTROL',
            lowerMicros: supportLow,
            upperMicros: supportHigh,
            sourceHash: supportSourceHash,
            assumption: 'Bounded synthetic control session PnL',
          },
          {
            policy: 'TREATMENT',
            lowerMicros: supportLow,
            upperMicros: supportHigh,
            sourceHash: supportSourceHash,
            assumption: 'Bounded synthetic treatment session PnL',
          },
          ...(rankOnly === undefined
            ? []
            : [
                {
                  policy: 'RANK_ONLY' as const,
                  lowerMicros: supportLow,
                  upperMicros: supportHigh,
                  sourceHash: supportSourceHash,
                  assumption: 'Bounded synthetic rank-only session PnL',
                },
              ]),
        ],
      },
    },
    ...(options?.prospective
      ? {
          prospectiveQualification: {
            incumbentStoreId: 'pg-incumbent-store-1',
            candidateStoreId: 'pg-candidate-store-2',
            incumbentAccountId: control.accountId,
            candidateAccountId: treatment.accountId,
            incumbentWitnessHash: witnessHash,
            pairSealHash,
          },
        }
      : {}),
  }

  const registrationHash = hash(registration)
  const asOf = '2026-12-30T23:00:00.000Z'
  const dates = ['2026-12-29', '2026-12-30'] as const

  const makeArmEvidence = (
    arm: ComparisonArmRegistration,
    runLabel: string,
    pnls: readonly [string, string],
    stateSalt: string,
    decisionOutcome: 'ENTER_LONG' | 'PASS',
  ): ComparisonArmEvidence => {
    let runningEquity = 100_000_000_000n
    return {
      armId: arm.armId,
      accountId: arm.accountId,
      authorityGenerationHash: arm.authorityGenerationHash,
      protocolHash: arm.policyMaterialHashes.protocolHash,
      runId: sha256(runLabel),
      sessions: dates.map((sessionDate, index) => {
        const requestHash = sha256(`${stateSalt}:${sessionDate}:req`)
        const stateHash = sha256(`${stateSalt}:${sessionDate}:state`)
        const questionsHash = sha256(`${stateSalt}:${sessionDate}:questions`)
        const qtyAtoms = '10000000000' // 10 shares
        const entryPrice = '100000000' // $100
        const realizedPnl = pnls[index] ?? '0'
        const openEquity = runningEquity
        const closeEquity = openEquity + BigInt(realizedPnl)
        runningEquity = closeEquity
        const executedAt = `${sessionDate}T15:30:00.000Z`
        const orderId = `${arm.armId}-${sessionDate}-ord-1`
        return {
          sessionDate,
          scheduledWork: [{ workId: `${arm.armId}-${sessionDate}-w1`, completedOnTime: true }],
          attempts: [
            { attemptId: `${arm.armId}-${sessionDate}-a1`, workId: `${arm.armId}-${sessionDate}-w1`, succeeded: true },
          ],
          plans: [
            {
              planId: `${arm.armId}-${sessionDate}-p1`,
              opportunityKey: 'opp-15:00',
              maxPaidRequestsPerOpportunity: 1,
              symbolChecks: [
                {
                  planId: `${arm.armId}-${sessionDate}-p1`,
                  symbol: 'NVDA',
                  disposition: ExclusionDisposition.ReachedJev,
                  message: 'Reached Jev evaluation',
                },
              ],
            },
          ],
          judgments: [
            {
              judgmentId: `${arm.armId}-${sessionDate}-j1`,
              opportunityKey: 'opp-15:00',
              armId: arm.armId,
              protocolHash: arm.policyMaterialHashes.protocolHash,
              requestHash,
              questionsHash,
              stateHash,
              imageReferences: ['bayn_chart_image_' + 'f'.repeat(64)],
              decisionCutoffAt: `${sessionDate}T15:00:00.000Z`,
              evidenceCutoffAt: `${sessionDate}T14:59:59.000Z`,
              receiptArmId: arm.armId,
              receiptRequestHash: requestHash,
              receiptHash: retainReceipt({
                armId: arm.armId,
                protocolHash: arm.policyMaterialHashes.protocolHash,
                requestHash,
                opportunityKey: 'opp-15:00',
                judgmentId: `${arm.armId}-${sessionDate}-j1`,
              }),
              decisionOutcome,
            },
          ],
          decisions: [
            {
              decisionId: `${arm.armId}-${sessionDate}-d1`,
              opportunityKey: 'opp-15:00',
              armId: arm.armId,
              protocolHash: arm.policyMaterialHashes.protocolHash,
              action: 'TRADE',
            },
          ],
          orders: [
            {
              brokerOrderId: orderId,
              armId: arm.armId,
              accountId: arm.accountId,
              symbol: 'NVDA',
              side: 'LONG',
              requestedQuantityAtoms: qtyAtoms,
              filledQuantityAtoms: qtyAtoms,
              status: 'FILLED',
            },
          ],
          executions: [
            {
              brokerEventId: `${arm.armId}-${sessionDate}-fill-1`,
              brokerOrderId: orderId,
              armId: arm.armId,
              accountId: arm.accountId,
              symbol: 'NVDA',
              side: 'LONG',
              quantityAtoms: qtyAtoms,
              priceMicros: entryPrice,
              referencePriceMicros: entryPrice,
              executionFeeMicros: '0',
              feeVerified: true,
              realizedPnlMicros: realizedPnl,
              adverseExcursionMicros: '250000',
              executedAt,
            },
          ],
          delayedFees: [],
          transfers: [],
          marks: [
            {
              markId: `${arm.armId}-${sessionDate}-m1`,
              at: `${sessionDate}T14:30:00.000Z`,
              equityMicros: openEquity.toString(),
            },
            {
              markId: `${arm.armId}-${sessionDate}-m2`,
              at: `${sessionDate}T21:00:00.000Z`,
              equityMicros: closeEquity.toString(),
            },
          ],
          inferenceCalls: [
            {
              callId: `${arm.armId}-${sessionDate}-call-1`,
              opportunityKey: 'opp-15:00',
              armId: arm.armId,
              accountId: arm.accountId,
              protocolHash: arm.policyMaterialHashes.protocolHash,
              requestHash,
              provider: 'typesafe',
              model: arm.frozenModel,
              startedAt: `${sessionDate}T15:00:00.000Z`,
              inputTokens: 1000,
              outputTokens: 50,
              paid: true,
            },
          ],
          operatingCosts: makeOperatingCosts(arm.accountBindingHash, sessionDate, asOf, costCoverageHash),
        }
      }),
    }
  }

  const controlSalt = 'shared-request'
  const treatmentSalt = options?.requestDiff === false ? 'shared-request' : 'treatment-request'
  const evidence: PolicyComparisonEvidence = {
    schemaVersion: 'bayn.jev-policy-comparison-evidence.v1',
    registration,
    asOf,
    incumbentServingDigestAfter: servingDigest,
    arms: {
      control: makeArmEvidence(
        control,
        'run-control-1',
        options?.controlPnls ?? ['1000000', '1000000'],
        controlSalt,
        'PASS',
      ),
      treatment: makeArmEvidence(
        treatment,
        'run-treatment-1',
        options?.treatmentPnls ?? ['15000000', '15000000'],
        treatmentSalt,
        options?.requestDiff === false ? 'PASS' : 'ENTER_LONG',
      ),
      ...(rankOnly === undefined
        ? {}
        : {
            rankOnly: makeArmEvidence(
              rankOnly,
              'run-rank-only-1',
              options?.rankOnlyPnls ?? ['2000000', '2000000'],
              'rank-only-request',
              'ENTER_LONG',
            ),
          }),
    },
  }
  return { registration, registrationHash, evidence, artifacts, retain, retainReceipt }
}

let cliDir: string | undefined
let cliPath: Promise<string> | undefined
const getCliPath = () => {
  cliPath ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-policy-compare-cli-'))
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

describe('policy comparison experiments', () => {
  test('exclusion breakdown reports checks, distinct symbols, plans, and granular no-proposal reasons', () => {
    const records = [
      {
        planId: 'p1',
        symbol: 'IWM',
        disposition: ExclusionDisposition.ReachedJev,
        message: 'sent to jev',
      },
      {
        planId: 'p1',
        symbol: 'NVDA',
        disposition: ExclusionDisposition.NoXenonProposal,
        noProposalReason: NoXenonProposalReason.NoSignal,
        message: 'no signal',
      },
      {
        planId: 'p2',
        symbol: 'NVDA',
        disposition: ExclusionDisposition.NoXenonProposal,
        noProposalReason: NoXenonProposalReason.UnclassifiedLegacy,
        message: 'legacy no xenon proposal',
      },
      // Exact duplicate counts once.
      {
        planId: 'p1',
        symbol: 'IWM',
        disposition: ExclusionDisposition.ReachedJev,
        message: 'sent to jev',
      },
    ]
    const breakdown = Result.getOrThrow(summarizeExclusionBreakdown(records))
    expect(breakdown.totalChecks).toBe(3)
    expect(breakdown.distinctSymbols).toBe(2)
    expect(breakdown.distinctPlans).toBe(2)
    expect(breakdown.byDisposition.NO_XENON_PROPOSAL).toEqual({
      checkCount: 2,
      distinctSymbolCount: 1,
      planCount: 2,
      symbols: ['NVDA'],
    })
    expect(breakdown.noProposalBreakdown.NO_SIGNAL.checkCount).toBe(1)
    expect(breakdown.noProposalBreakdown.UNCLASSIFIED_LEGACY.checkCount).toBe(1)

    // Conflicting duplicate at same (planId, symbol) fails closed.
    expect(
      Result.isFailure(
        summarizeExclusionBreakdown([records[0], { ...records[0], disposition: ExclusionDisposition.AlreadyOccupied }]),
      ),
    ).toBe(true)
  })

  test('Experiment 1: replaces only lowest-priority unpinned slot and blocks serving account', () => {
    const baseInput = {
      eligibleRollingWindow: true,
      servingAccountId: 'serving-paper-01',
      researchAccountId: 'research-paper-01',
      questionPolicyHash: sha256('q-policy-v1'),
      maxPaidRequestsPerOpportunity: 3,
      controlLegs: [
        { symbol: 'NVDA', cluster: 'SEMI', side: 'LONG', pinned: true, priorityRank: 1 },
        { symbol: 'AMD', cluster: 'SEMI', side: 'LONG', pinned: false, priorityRank: 2 },
        { symbol: 'QQQ', cluster: 'ETF', side: 'LONG', pinned: false, priorityRank: 1 },
      ],
      rankedPool: [
        {
          symbol: 'AVGO',
          cluster: 'ETF', // wrong cluster
          side: 'LONG',
          clockValid: true,
          inputsAvailable: true,
          economicsPass: true,
          borrowEligible: true,
          liquidityPass: true,
          riskPass: true,
          companionPass: true,
          unoccupied: true,
        },
        {
          symbol: 'MU',
          cluster: 'SEMI',
          side: 'LONG',
          clockValid: true,
          inputsAvailable: true,
          economicsPass: false, // fails economics
          borrowEligible: true,
          liquidityPass: true,
          riskPass: true,
          companionPass: true,
          unoccupied: true,
        },
        {
          symbol: 'TSM',
          cluster: 'SEMI',
          side: 'LONG',
          clockValid: true,
          inputsAvailable: true,
          economicsPass: true,
          borrowEligible: true,
          liquidityPass: true,
          riskPass: true,
          companionPass: true,
          unoccupied: true,
        },
      ],
    }
    const replaced = Result.getOrThrow(selectRollingSlotAlternative(baseInput))
    expect(replaced.status).toBe('REPLACED_SLOT')
    expect(replaced.replacedLeg?.symbol).toBe('AMD')
    expect(replaced.alternativeLeg?.symbol).toBe('TSM')
    expect(replaced.selectedLegs.map((leg) => leg.symbol)).toEqual(['NVDA', 'TSM', 'QQQ'])
    expect(replaced.paidRequestCount).toBe(3)
    expect(replaced.questionPolicyHash).toBe(baseInput.questionPolicyHash)

    // No valid alternative => unchanged.
    const unchanged = Result.getOrThrow(
      selectRollingSlotAlternative({ ...baseInput, rankedPool: baseInput.rankedPool.slice(0, 2) }),
    )
    expect(unchanged.status).toBe('UNCHANGED')
    expect(unchanged.reason).toBe('NO_VALID_ALTERNATIVE')

    // All pinned => unchanged.
    const allPinned = Result.getOrThrow(
      selectRollingSlotAlternative({
        ...baseInput,
        controlLegs: baseInput.controlLegs.map((leg) => ({ ...leg, pinned: true })),
      }),
    )
    expect(allPinned.status).toBe('UNCHANGED')
    expect(allPinned.reason).toBe('ALL_CORE_LEGS_PINNED')

    // Research submitting to serving account fails closed.
    expect(
      Result.isFailure(selectRollingSlotAlternative({ ...baseInput, researchAccountId: baseInput.servingAccountId })),
    ).toBe(true)
  })

  test('Experiment 2: AMD opening-range fixture distinguishes index 1 vs index 18 high causally', () => {
    const openMs = Date.parse('2026-12-30T14:30:00.000Z')
    const makeBars = (highIndex: number) =>
      Array.from({ length: 20 }, (_, index) => {
        const eventAt = new Date(openMs + index * 60_000).toISOString()
        const high = index === highIndex ? '102000000' : '100050000'
        return {
          eventAt,
          final: true,
          highMicros: high,
          lowMicros: '99500000',
          ingestedAt: new Date(openMs + (index + 1) * 60_000).toISOString(),
        }
      })

    const earlyHigh = Result.getOrThrow(
      classifyOpeningRangePosition({
        sessionOpenAt: '2026-12-30T14:30:00.000Z',
        decisionCutoffAt: '2026-12-30T15:30:00.000Z',
        isEarlyEntry: false,
        lastCloseMicros: '100950000',
        bars1m: makeBars(1),
      }),
    )
    expect(earlyHigh.status).toBe('AVAILABLE')
    expect(earlyHigh.position).toBe('INSIDE')
    expect(earlyHigh.openingHighMicros).toBe('102000000')

    const lateHigh = Result.getOrThrow(
      classifyOpeningRangePosition({
        sessionOpenAt: '2026-12-30T14:30:00.000Z',
        decisionCutoffAt: '2026-12-30T15:30:00.000Z',
        isEarlyEntry: false,
        lastCloseMicros: '100950000',
        bars1m: makeBars(18),
      }),
    )
    expect(lateHigh.status).toBe('AVAILABLE')
    expect(lateHigh.position).toBe('ABOVE')
    expect(lateHigh.openingHighMicros).toBe('100050000')

    // Early entry stays unchanged.
    const earlyEntry = Result.getOrThrow(
      classifyOpeningRangePosition({
        sessionOpenAt: '2026-12-30T14:30:00.000Z',
        decisionCutoffAt: '2026-12-30T14:40:00.000Z',
        isEarlyEntry: true,
        lastCloseMicros: '100950000',
        bars1m: makeBars(1),
      }),
    )
    expect(earlyEntry.status).toBe('NOT_APPLICABLE_EARLY_ENTRY')

    // Corrected-after-cutoff opening bar cannot leak backward => UNAVAILABLE.
    const correctedBars = makeBars(1).map((bar, index) =>
      index === 1 ? { ...bar, correctedAt: '2026-12-30T16:00:00.000Z' } : bar,
    )
    const unavailable = Result.getOrThrow(
      classifyOpeningRangePosition({
        sessionOpenAt: '2026-12-30T14:30:00.000Z',
        decisionCutoffAt: '2026-12-30T15:30:00.000Z',
        isEarlyEntry: false,
        lastCloseMicros: '100950000',
        bars1m: correctedBars,
      }),
    )
    expect(unavailable.status).toBe('UNAVAILABLE')
    expect(unavailable.missingMinutes).toEqual([1])
  })

  test('Experiment 3: exit evaluation preserves actual NVDA trade, blocks malformed replay, and stops at gap', () => {
    // Actual NVDA short: 765 shares sold at $135.53, covered at $134.50 => gross ~$786.66 (exact micros in fixture).
    const nvdaResult = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [
          {
            positionId: 'nvda-dec31-short',
            symbol: 'NVDA',
            side: 'SHORT',
            quantityAtoms: '765000000000',
            entryPriceMicros: '135530000',
            referenceExitPriceMicros: '134501686',
            managementExitPriceMicros: '134501686',
            referenceExitAt: '2026-12-31T19:00:00.000Z',
            managementExitAt: '2026-12-31T19:00:00.000Z',
            mandatoryExitMatched: true,
            incrementalExitCostMicros: '0',
            divergentPricingGapAt: null,
            consultations: [
              {
                consultationId: 'c1',
                status: 'REJECTED_MALFORMED_HTTP',
                replayedAsControl: false,
                recommendedAction: null,
                accepted: false,
                protectionTriggeredAt: null,
                protectionActionAt: null,
                lostValidDecision: true,
              },
            ],
          },
        ],
      }),
    )
    expect(nvdaResult.status).toBe('COMPLETE')
    expect(nvdaResult.rejectedMalformedCount).toBe(1)
    expect(nvdaResult.lostValidDecisionCount).toBe(1)
    expect(nvdaResult.givebackAvoidedMicros).toBe('0')
    expect(nvdaResult.gainsMissedByEarlyExitMicros).toBe('0')

    // Replaying malformed HTTP as control fails closed.
    expect(
      Result.isFailure(
        evaluateExitPolicyComparison({
          mandatoryExitsMatch: true,
          positions: [
            {
              positionId: 'nvda-bad',
              symbol: 'NVDA',
              side: 'SHORT',
              quantityAtoms: '765000000000',
              entryPriceMicros: '135530000',
              referenceExitPriceMicros: '134500000',
              managementExitPriceMicros: '134500000',
              referenceExitAt: '2026-12-31T19:00:00.000Z',
              managementExitAt: '2026-12-31T19:00:00.000Z',
              mandatoryExitMatched: true,
              incrementalExitCostMicros: '0',
              divergentPricingGapAt: null,
              consultations: [
                {
                  consultationId: 'c-bad',
                  status: 'REJECTED_MALFORMED_HTTP',
                  replayedAsControl: true,
                  recommendedAction: null,
                  accepted: false,
                  protectionTriggeredAt: null,
                  protectionActionAt: null,
                  lostValidDecision: true,
                },
              ],
            },
          ],
        }),
      ),
    ).toBe(true)

    // Divergent pricing gap stops economic comparison.
    const gapped = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [
          {
            positionId: 'gap-pos',
            symbol: 'NVDA',
            side: 'SHORT',
            quantityAtoms: '10000000000',
            entryPriceMicros: '100000000',
            referenceExitPriceMicros: null,
            managementExitPriceMicros: '99000000',
            referenceExitAt: '2026-12-31T19:00:00.000Z',
            managementExitAt: '2026-12-31T18:30:00.000Z',
            mandatoryExitMatched: true,
            incrementalExitCostMicros: '5000',
            divergentPricingGapAt: '2026-12-31T18:35:00.000Z',
            consultations: [
              {
                consultationId: 'c-gap',
                status: 'USABLE_ADVICE',
                recommendedAction: 'EXIT',
                accepted: true,
                protectionTriggeredAt: '2026-12-31T18:29:50.000Z',
                protectionActionAt: '2026-12-31T18:29:52.000Z',
                lostValidDecision: false,
              },
            ],
          },
        ],
      }),
    )
    expect(gapped.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(gapped.stoppedAtEvidenceGapAt).toBe('2026-12-31T18:35:00.000Z')
    expect(gapped.netEarlyExitEffectMicros).toBeNull()
    expect(gapped.timeToProtectionActionMs.medianMs).toBe(2000)
  })
})

describe('policy comparison registration and report', () => {
  test('reproduces identical reportHash directly and through compiled --system-compare-policies CLI', async () => {
    const f = makeComparisonFixture({
      includeRankOnly: true,
      supportBounds: ['-2000000', '20000000'],
      minimumUsefulMicros: '500000',
      controlPnls: ['1000000', '1000000'],
      treatmentPnls: ['18000000', '18000000'],
      rankOnlyPnls: ['2000000', '2000000'],
      prospective: true,
    })
    const first = Result.getOrThrow(assessPolicyComparison(f.evidence, f.registrationHash, f.artifacts))
    const second = Result.getOrThrow(assessPolicyComparison(f.evidence, f.registrationHash, f.artifacts))
    expect(first.reportHash).toBe(second.reportHash)
    expect(first.scope).toBe('RESEARCH_ONLY')
    expect(first.prospectiveAuthorityWitness).toBe('PAIRED_INDEPENDENT_STORE_WITNESS_REFERENCED')
    expect(first.arms.rankOnly).toBeDefined()
    expect(first.statisticalComparison?.pairedVsRankOnly).not.toBeNull()
    expect(first.statisticalComparison?.claimCount).toBe(3)

    // Verify compiled CLI emits identical reportHash.
    const dir = await mkdtemp(join(tmpdir(), 'bayn-policy-compare-packet-'))
    try {
      const artifactEntries: { sha256: string; path: string }[] = []
      for (const [digest, bytes] of f.artifacts.entries()) {
        const name = `${digest}.txt`
        await writeFile(join(dir, name), bytes)
        artifactEntries.push({ sha256: digest, path: name })
      }
      const packetPath = join(dir, 'packet.json')
      const packetText = JSON.stringify({ payload: f.evidence, artifacts: artifactEntries })
      await writeFile(packetPath, packetText)
      const packetSha = sha256(packetText)
      await symlink(join(import.meta.dir, '../../node_modules'), join(dir, 'node_modules'), 'dir')
      const cli = join(dir, 'assessment.mjs')
      await copyFile(await getCliPath(), cli)
      const stdout = execFileSync(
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
      )
      const cliReport = JSON.parse(stdout) as { reportHash: string }
      expect(cliReport.reportHash).toBe(first.reportHash)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('plumbing identical-arm run yields PLUMBING_ONLY', () => {
    const f = makeComparisonFixture({
      experimentKind: 'PLUMBING_IDENTICAL_ARM',
      samePolicy: true,
      requestDiff: false,
      controlPnls: ['1000000', '1000000'],
      treatmentPnls: ['1000000', '1000000'],
    })
    const report = Result.getOrThrow(assessPolicyComparison(f.evidence, f.registrationHash, f.artifacts))
    expect(report.verdict).toBe('PLUMBING_ONLY')
    expect(report.recommendedAction).toBe('PLUMBING_VERIFIED_ONLY')
  })

  test('unchanged non-plumbing treatment yields INCONCLUSIVE and KEEP_INCUMBENT', () => {
    const f = makeComparisonFixture({
      experimentKind: 'SELECTION_ALTERNATIVE',
      requestDiff: false,
    })
    const report = Result.getOrThrow(assessPolicyComparison(f.evidence, f.registrationHash, f.artifacts))
    expect(report.verdict).toBe('INCONCLUSIVE')
    expect(report.recommendedAction).toBe('KEEP_INCUMBENT')
    expect(report.inconclusiveFlags).toContain('UNCHANGED_TREATMENT')
  })

  test('rejects wrong-arm receipt, mutated serving digest, multi-factor treatment, and conflicting duplicates', () => {
    const f = makeComparisonFixture()

    // Altered input produces different registration hash.
    expect(Result.isFailure(assessPolicyComparison(f.evidence, sha256('altered-registration'), f.artifacts))).toBe(true)

    // Wrong-arm receipt fails closed.
    const wrongArm = cloneMutable(f.evidence)
    wrongArm.arms.treatment.sessions[0]!.judgments[0]!.receiptArmId = 'CONTROL'
    expect(Result.isFailure(assessPolicyComparison(wrongArm, f.registrationHash, f.artifacts))).toBe(true)

    // Mutated incumbent serving digest fails closed.
    const mutatedDigest = cloneMutable(f.evidence)
    mutatedDigest.incumbentServingDigestAfter = sha256('mutated-serving-digest')
    expect(Result.isFailure(assessPolicyComparison(mutatedDigest, f.registrationHash, f.artifacts))).toBe(true)

    // Multi-factor changedField fails closed.
    const multiFactor = makeComparisonFixture({ changedField: 'selector,exit,sizing' })
    expect(Result.isFailure(validatePolicyComparisonRegistration(multiFactor.registration))).toBe(true)

    // Conflicting duplicate brokerEventId fails closed.
    const conflict = cloneMutable(f.evidence)
    const origFill = conflict.arms.treatment.sessions[0]!.executions[0]!
    conflict.arms.treatment.sessions[0]!.executions.push({ ...origFill, executionFeeMicros: '9999' })
    expect(Result.isFailure(assessPolicyComparison(conflict, f.registrationHash, f.artifacts))).toBe(true)

    // Identical duplicate brokerEventId counts once.
    const identicalDup = cloneMutable(f.evidence)
    identicalDup.arms.treatment.sessions[0]!.executions.push({ ...origFill })
    const dupReport = Result.getOrThrow(assessPolicyComparison(identicalDup, f.registrationHash, f.artifacts))
    expect(dupReport.arms.treatment.sessions[0]?.executionCount).toBe(1)
  })

  test('missing receipt, partial fill mismatch, unverified delayed fee, and missing mark stay INCONCLUSIVE', () => {
    // Missing receipt.
    const missingReceipt = makeComparisonFixture()
    const mrEvidence = cloneMutable(missingReceipt.evidence)
    const j = mrEvidence.arms.treatment.sessions[0]!.judgments[0]!
    j.receiptArmId = null
    j.receiptRequestHash = null
    j.receiptHash = null
    const mrReport = Result.getOrThrow(
      assessPolicyComparison(mrEvidence, missingReceipt.registrationHash, missingReceipt.artifacts),
    )
    expect(mrReport.verdict).toBe('INCONCLUSIVE')
    expect(mrReport.incompleteReasons.some((r) => r.code === 'MISSING_RECEIPT')).toBe(true)

    // Partial fill mismatch.
    const partial = makeComparisonFixture()
    const pfEvidence = cloneMutable(partial.evidence)
    pfEvidence.arms.treatment.sessions[0]!.orders[0]!.status = 'PARTIALLY_FILLED'
    pfEvidence.arms.treatment.sessions[0]!.orders[0]!.filledQuantityAtoms = '5000000000'
    const pfReport = Result.getOrThrow(assessPolicyComparison(pfEvidence, partial.registrationHash, partial.artifacts))
    expect(pfReport.verdict).toBe('INCONCLUSIVE')
    expect(pfReport.incompleteReasons.some((r) => r.code === 'UNRESOLVED_PARTIAL_FILL')).toBe(true)

    // Delayed fee: verified deducts once; unverified stays INCONCLUSIVE.
    const delayedOk = makeComparisonFixture()
    const dokEvidence = cloneMutable(delayedOk.evidence)
    dokEvidence.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-1',
      armId: 'TREATMENT',
      accountId: delayedOk.registration.arms.treatment.accountId,
      amountMicros: '250000',
      verified: true,
      incurredAt: '2026-12-29T21:30:00.000Z',
    })
    // Post-close delayed fee incurred at 21:30Z reduces session 1 opening/closing equity once.
    dokEvidence.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100014750000'
    dokEvidence.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100029750000'
    const delayedOkReport = Result.getOrThrow(
      assessPolicyComparison(dokEvidence, delayedOk.registrationHash, delayedOk.artifacts),
    )
    expect(delayedOkReport.arms.treatment.sessions[0]?.delayedFeeMicros).toBe('250000')
    expect(delayedOkReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe('14750000')

    const delayedBad = makeComparisonFixture()
    const dbadEvidence = cloneMutable(delayedBad.evidence)
    dbadEvidence.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-2',
      armId: 'TREATMENT',
      accountId: delayedBad.registration.arms.treatment.accountId,
      amountMicros: '250000',
      verified: false,
      incurredAt: '2026-12-29T21:30:00.000Z',
    })
    dbadEvidence.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100014750000'
    dbadEvidence.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100029750000'
    const delayedBadReport = Result.getOrThrow(
      assessPolicyComparison(dbadEvidence, delayedBad.registrationHash, delayedBad.artifacts),
    )
    expect(delayedBadReport.verdict).toBe('INCONCLUSIVE')
    expect(delayedBadReport.incompleteReasons.some((r) => r.code === 'UNVERIFIED_FEE')).toBe(true)

    // Missing mark.
    const missingMark = makeComparisonFixture()
    const mmEvidence = cloneMutable(missingMark.evidence)
    mmEvidence.arms.treatment.sessions[0]!.marks[1]!.equityMicros = null
    mmEvidence.arms.treatment.sessions[0]!.marks[1]!.missingMark = true
    const mmReport = Result.getOrThrow(
      assessPolicyComparison(mmEvidence, missingMark.registrationHash, missingMark.artifacts),
    )
    expect(mmReport.verdict).toBe('INCONCLUSIVE')
    expect(mmReport.incompleteReasons.some((r) => r.code === 'MISSING_MARK')).toBe(true)
  })

  test('review regressions: single-factor scope, cumulative drawdown, execution divergence, canceled fills, future timestamps, exit costs', () => {
    // 1. Out-of-scope policy changes fail closed even when hashes are recomputed.
    const base = makeComparisonFixture({ experimentKind: 'SELECTION_ALTERNATIVE' })
    const alteredModelReg = cloneMutable(base.registration)
    alteredModelReg.arms.treatment.frozenModel = 'other-model'
    expect(Result.isFailure(validatePolicyComparisonRegistration(alteredModelReg))).toBe(true)

    const alteredBinding = Result.getOrThrow(
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.Jev,
        parameters: candidateJevProtocolV59Document,
      }),
    )
    const alteredMaterial = Result.getOrThrow(exactStrategyPolicyMaterial(alteredBinding))
    const alteredScopeReg = cloneMutable(base.registration)
    alteredScopeReg.arms.treatment.strategyBinding = cloneMutable(alteredBinding)
    alteredScopeReg.arms.treatment.policyMaterialHashes = {
      strategyHash: alteredMaterial.strategyHash,
      parametersHash: alteredMaterial.parametersHash,
      protocolHash: alteredMaterial.protocolHash,
      promptsHash: alteredMaterial.promptsHash,
      continuationAndExitsHash: alteredMaterial.continuationAndExitsHash,
      executionModelHash: alteredMaterial.executionModelHash,
    }
    alteredScopeReg.arms.treatment.build.strategyBehaviorHash = alteredBinding.strategy.behaviorHash
    alteredScopeReg.arms.treatment.build.strategyParameterHash = alteredBinding.strategy.parameterHash
    expect(Result.isFailure(validatePolicyComparisonRegistration(alteredScopeReg))).toBe(true)

    // 2. Cumulative multi-session equity high-water mark drawdown: 100 -> 94, then 94 -> 88 => 12.
    const ddFixture = makeComparisonFixture({
      controlPnls: ['0', '0'],
      treatmentPnls: ['-6000000000', '-6000000000'],
      supportBounds: ['-20000000000', '20000000000'],
    })
    const ddEvidence = cloneMutable(ddFixture.evidence)
    ddEvidence.arms.treatment.sessions[0]!.marks = [
      { markId: 'm-1', at: '2026-12-29T14:30:00.000Z', equityMicros: '100000000000' },
      { markId: 'm-2', at: '2026-12-29T21:00:00.000Z', equityMicros: '94000000000' },
    ]
    ddEvidence.arms.treatment.sessions[1]!.marks = [
      { markId: 'm-3', at: '2026-12-30T14:30:00.000Z', equityMicros: '94000000000' },
      { markId: 'm-4', at: '2026-12-30T21:00:00.000Z', equityMicros: '88000000000' },
    ]
    const ddReport = Result.getOrThrow(
      assessPolicyComparison(ddEvidence, ddFixture.registrationHash, ddFixture.artifacts),
    )
    expect(ddReport.arms.treatment.sessions[0]?.maxDrawdownMicros).toBe('6000000000')
    expect(ddReport.arms.treatment.sessions[1]?.maxDrawdownMicros).toBe('6000000000')
    expect(ddReport.arms.treatment.maxDrawdownMicros).toBe('12000000000')

    // 3. Execution-driven divergence even when both arms emit ENTER_LONG.
    const divFixture = makeComparisonFixture()
    const divEvidence = cloneMutable(divFixture.evidence)
    divEvidence.arms.control.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    divEvidence.arms.treatment.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    divEvidence.arms.treatment.sessions[0]!.orders[0]!.symbol = 'AMD'
    divEvidence.arms.treatment.sessions[0]!.executions[0]!.symbol = 'AMD'
    const cLaterReq = sha256('ctrl-later-req')
    const tLaterReq = sha256('trt-later-req')
    divEvidence.arms.control.sessions[0]!.judgments.push({
      ...divEvidence.arms.control.sessions[0]!.judgments[0]!,
      judgmentId: 'c-j2',
      opportunityKey: 'opp-16:00',
      requestHash: cLaterReq,
      receiptRequestHash: cLaterReq,
      receiptHash: divFixture.retainReceipt({
        armId: 'CONTROL',
        protocolHash: divFixture.registration.arms.control.policyMaterialHashes.protocolHash,
        requestHash: cLaterReq,
        opportunityKey: 'opp-16:00',
        judgmentId: 'c-j2',
      }),
      decisionCutoffAt: '2026-12-29T16:00:00.000Z',
      evidenceCutoffAt: '2026-12-29T15:59:59.000Z',
    })
    divEvidence.arms.treatment.sessions[0]!.judgments.push({
      ...divEvidence.arms.treatment.sessions[0]!.judgments[0]!,
      judgmentId: 't-j2',
      opportunityKey: 'opp-16:00',
      requestHash: tLaterReq,
      receiptRequestHash: tLaterReq,
      receiptHash: divFixture.retainReceipt({
        armId: 'TREATMENT',
        protocolHash: divFixture.registration.arms.treatment.policyMaterialHashes.protocolHash,
        requestHash: tLaterReq,
        opportunityKey: 'opp-16:00',
        judgmentId: 't-j2',
      }),
      decisionCutoffAt: '2026-12-29T16:00:00.000Z',
      evidenceCutoffAt: '2026-12-29T15:59:59.000Z',
    })
    const divReport = Result.getOrThrow(
      assessPolicyComparison(divEvidence, divFixture.registrationHash, divFixture.artifacts),
    )
    expect(divReport.studySplit.firstDivergenceAt).toBe('2026-12-29T15:30:00.000Z')
    expect(divReport.studySplit.fixedInputQuestionStudyOpportunityCount).toBe(1)
    expect(divReport.studySplit.isolatedPortfolioOutcomeOpportunityCount).toBe(2)

    // 4. Canceled / expired orders with nonzero filledQuantityAtoms and omitted executions stay INCONCLUSIVE.
    for (const terminalStatus of ['CANCELED', 'EXPIRED'] as const) {
      const f = makeComparisonFixture()
      const ev = cloneMutable(f.evidence)
      ev.arms.treatment.sessions[0]!.orders[0]!.status = terminalStatus
      ev.arms.treatment.sessions[0]!.orders[0]!.filledQuantityAtoms = '5000000000'
      ev.arms.treatment.sessions[0]!.executions = []
      const r = Result.getOrThrow(assessPolicyComparison(ev, f.registrationHash, f.artifacts))
      expect(r.verdict).toBe('INCONCLUSIVE')
      expect(r.incompleteReasons.some((item) => item.code === 'UNRESOLVED_PARTIAL_FILL')).toBe(true)
    }

    // 5. Future execution and delayed-fee timestamps fail closed.
    const futExec = makeComparisonFixture()
    const futExecEv = cloneMutable(futExec.evidence)
    futExecEv.arms.treatment.sessions[0]!.executions[0]!.executedAt = '2026-12-31T23:59:59.000Z'
    expect(Result.isFailure(assessPolicyComparison(futExecEv, futExec.registrationHash, futExec.artifacts))).toBe(true)

    const futFee = makeComparisonFixture()
    const futFeeEv = cloneMutable(futFee.evidence)
    futFeeEv.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-future',
      armId: 'TREATMENT',
      accountId: futFee.registration.arms.treatment.accountId,
      amountMicros: '1000',
      verified: true,
      incurredAt: '2026-12-31T23:59:59.000Z',
    })
    expect(Result.isFailure(assessPolicyComparison(futFeeEv, futFee.registrationHash, futFee.artifacts))).toBe(true)

    // 6. Exit evaluation retains incrementalExitCostMicros when both exit prices are absent.
    const exitNoPrices = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [
          {
            positionId: 'pos-no-prices',
            symbol: 'NVDA',
            side: 'LONG',
            quantityAtoms: '10000000000',
            entryPriceMicros: '100000000',
            referenceExitPriceMicros: null,
            managementExitPriceMicros: null,
            referenceExitAt: null,
            managementExitAt: null,
            mandatoryExitMatched: true,
            incrementalExitCostMicros: '7500',
            divergentPricingGapAt: null,
            consultations: [],
          },
        ],
      }),
    )
    expect(exitNoPrices.status).toBe('COMPLETE')
    expect(exitNoPrices.totalIncrementalExitCostMicros).toBe('7500')
    expect(exitNoPrices.netEarlyExitEffectMicros).toBe('-7500')

    // 7. EXIT_MANAGEMENT with identical entry requests still detects exit-only treatment activation.
    const exitOnly = makeComparisonFixture({
      experimentKind: 'EXIT_MANAGEMENT',
      requestDiff: false,
      controlPnls: ['1000000', '1000000'],
      treatmentPnls: ['15000000', '15000000'],
    })
    const exitOnlyEv = cloneMutable(exitOnly.evidence)
    exitOnlyEv.arms.treatment.sessions[0]!.exitEvaluation = {
      mandatoryExitsMatch: true,
      positions: [
        {
          positionId: 'exit-active-1',
          symbol: 'NVDA',
          side: 'LONG',
          quantityAtoms: '10000000000',
          entryPriceMicros: '100000000',
          referenceExitPriceMicros: '99000000',
          managementExitPriceMicros: '100400000',
          referenceExitAt: '2026-12-29T19:00:00.000Z',
          managementExitAt: '2026-12-29T18:30:00.000Z',
          mandatoryExitMatched: true,
          incrementalExitCostMicros: '0',
          divergentPricingGapAt: null,
          consultations: [
            {
              consultationId: 'exit-c1',
              status: 'USABLE_ADVICE',
              recommendedAction: 'EXIT',
              accepted: true,
              protectionTriggeredAt: '2026-12-29T18:29:55.000Z',
              protectionActionAt: '2026-12-29T18:29:57.000Z',
              lostValidDecision: false,
            },
          ],
        },
      ],
    }
    const exitOnlyReport = Result.getOrThrow(
      assessPolicyComparison(exitOnlyEv, exitOnly.registrationHash, exitOnly.artifacts),
    )
    expect(exitOnlyReport.inconclusiveFlags).not.toContain('UNCHANGED_TREATMENT')

    // 8. Inference call using a model outside the arm's registered binding fails closed.
    const wrongModel = makeComparisonFixture()
    const wrongModelEv = cloneMutable(wrongModel.evidence)
    wrongModelEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.model = 'unregistered-model-v9'
    expect(
      Result.isFailure(assessPolicyComparison(wrongModelEv, wrongModel.registrationHash, wrongModel.artifacts)),
    ).toBe(true)

    // 9. Same delayed feeEventId assigned to multiple sessions in one arm fails closed.
    const dupFee = makeComparisonFixture()
    const dupFeeEv = cloneMutable(dupFee.evidence)
    const sharedFee = {
      feeEventId: 'dfee-cross-session',
      armId: 'TREATMENT' as const,
      accountId: dupFee.registration.arms.treatment.accountId,
      amountMicros: '1000',
      verified: true,
      incurredAt: '2026-12-30T16:00:00.000Z',
    }
    dupFeeEv.arms.treatment.sessions[0]!.delayedFees.push({ ...sharedFee })
    dupFeeEv.arms.treatment.sessions[1]!.delayedFees.push({ ...sharedFee })
    expect(Result.isFailure(assessPolicyComparison(dupFeeEv, dupFee.registrationHash, dupFee.artifacts))).toBe(true)

    // 10. Unrealized inventory changes adjust session profit; missing/null inventory valuation fails incomplete.
    const unrealized = makeComparisonFixture()
    const unrealizedEv = cloneMutable(unrealized.evidence)
    unrealizedEv.arms.treatment.sessions[0]!.closingPositionCount = 1
    unrealizedEv.arms.treatment.sessions[0]!.openingUnrealizedPnlMicros = '0'
    unrealizedEv.arms.treatment.sessions[0]!.closingUnrealizedPnlMicros = '-2000000'
    unrealizedEv.arms.treatment.sessions[0]!.marks[1]!.equityMicros = '100013000000'
    unrealizedEv.arms.treatment.sessions[1]!.openingPositionCount = 1
    unrealizedEv.arms.treatment.sessions[1]!.closingPositionCount = 1
    unrealizedEv.arms.treatment.sessions[1]!.openingUnrealizedPnlMicros = '-2000000'
    unrealizedEv.arms.treatment.sessions[1]!.closingUnrealizedPnlMicros = '-2000000'
    unrealizedEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100013000000'
    unrealizedEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100028000000'
    const unrealizedReport = Result.getOrThrow(
      assessPolicyComparison(unrealizedEv, unrealized.registrationHash, unrealized.artifacts),
    )
    expect(unrealizedReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe('13000000')

    const missingUnrealized = makeComparisonFixture()
    const missingUnrealizedEv = cloneMutable(missingUnrealized.evidence)
    missingUnrealizedEv.arms.treatment.sessions[0]!.closingPositionCount = 1
    missingUnrealizedEv.arms.treatment.sessions[1]!.openingPositionCount = 1
    const missingUnrealizedReport = Result.getOrThrow(
      assessPolicyComparison(missingUnrealizedEv, missingUnrealized.registrationHash, missingUnrealized.artifacts),
    )
    expect(missingUnrealizedReport.arms.treatment.sessions[0]?.incompleteReasons.map((r) => r.code)).toContain(
      'ABSENT_PRICE',
    )
    expect(missingUnrealizedReport.verdict).toBe('INCONCLUSIVE')

    const nullUnrealized = makeComparisonFixture()
    const nullUnrealizedEv = cloneMutable(nullUnrealized.evidence)
    nullUnrealizedEv.arms.treatment.sessions[0]!.closingPositionCount = 1
    nullUnrealizedEv.arms.treatment.sessions[0]!.closingUnrealizedPnlMicros = null
    nullUnrealizedEv.arms.treatment.sessions[1]!.openingPositionCount = 1
    const nullUnrealizedReport = Result.getOrThrow(
      assessPolicyComparison(nullUnrealizedEv, nullUnrealized.registrationHash, nullUnrealized.artifacts),
    )
    expect(nullUnrealizedReport.arms.treatment.sessions[0]?.incompleteReasons.map((r) => r.code)).toContain(
      'ABSENT_PRICE',
    )
    expect(nullUnrealizedReport.verdict).toBe('INCONCLUSIVE')

    // 11. Session marks must cover both opening (<= openAt) and closing (>= closeAt) boundaries.
    const noOpenMark = makeComparisonFixture()
    const noOpenMarkEv = cloneMutable(noOpenMark.evidence)
    noOpenMarkEv.arms.treatment.sessions[0]!.marks = [noOpenMarkEv.arms.treatment.sessions[0]!.marks[1]!]
    const noOpenMarkReport = Result.getOrThrow(
      assessPolicyComparison(noOpenMarkEv, noOpenMark.registrationHash, noOpenMark.artifacts),
    )
    expect(noOpenMarkReport.arms.treatment.sessions[0]?.incompleteReasons.map((r) => r.code)).toContain('MISSING_MARK')
    expect(noOpenMarkReport.arms.treatment.sessions[0]?.maxDrawdownMicros).toBeNull()
    expect(noOpenMarkReport.arms.treatment.maxDrawdownMicros).toBeNull()
    expect(noOpenMarkReport.verdict).toBe('INCONCLUSIVE')

    const noCloseMark = makeComparisonFixture()
    const noCloseMarkEv = cloneMutable(noCloseMark.evidence)
    noCloseMarkEv.arms.treatment.sessions[0]!.marks = [noCloseMarkEv.arms.treatment.sessions[0]!.marks[0]!]
    const noCloseMarkReport = Result.getOrThrow(
      assessPolicyComparison(noCloseMarkEv, noCloseMark.registrationHash, noCloseMark.artifacts),
    )
    expect(noCloseMarkReport.arms.treatment.sessions[0]?.incompleteReasons.map((r) => r.code)).toContain('MISSING_MARK')
    expect(noCloseMarkReport.arms.treatment.maxDrawdownMicros).toBeNull()
    expect(noCloseMarkReport.verdict).toBe('INCONCLUSIVE')

    // 12. Premature operating-cost evidence ending before session close marks the session incomplete.
    const earlyCost = makeComparisonFixture()
    const earlyCostEv = cloneMutable(earlyCost.evidence)
    earlyCostEv.arms.treatment.sessions[0]!.operatingCosts.asOf = '2026-12-29T16:00:00.000Z'
    const earlyCostReport = Result.getOrThrow(
      assessPolicyComparison(earlyCostEv, earlyCost.registrationHash, earlyCost.artifacts),
    )
    expect(earlyCostReport.arms.treatment.sessions[0]?.incompleteReasons.map((r) => r.code)).toContain('UNKNOWN_COST')
    expect(earlyCostReport.verdict).toBe('INCONCLUSIVE')

    // 13. External funding flows are stripped from equity marks before calculating marked risk.
    const flowRisk = makeComparisonFixture()
    const flowRiskEv = cloneMutable(flowRisk.evidence)
    const flowSession0 = flowRiskEv.arms.treatment.sessions[0]!
    flowSession0.executions[0]!.realizedPnlMicros = '-20000000'
    flowSession0.marks = [
      { markId: 'flow-m1', at: '2026-12-29T14:30:00.000Z', equityMicros: '100000000000' },
      { markId: 'flow-m2', at: '2026-12-29T21:00:00.000Z', equityMicros: '100000000000' },
    ]
    flowSession0.transfers.push({
      transferId: 'xfer-dep-1',
      armId: 'TREATMENT',
      accountId: flowRisk.registration.arms.treatment.accountId,
      amountMicros: '20000000',
      kind: 'EXTERNAL_FUNDING',
      occurredAt: '2026-12-29T15:00:00.000Z',
    })
    flowRiskEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100000000000'
    flowRiskEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100015000000'
    const flowRiskReport = Result.getOrThrow(
      assessPolicyComparison(flowRiskEv, flowRisk.registrationHash, flowRisk.artifacts),
    )
    expect(flowRiskReport.arms.treatment.sessions[0]?.maxDrawdownMicros).toBe('20000000')
    expect(flowRiskReport.arms.treatment.sessions[0]?.maxSessionLossMicros).toBe('20000000')
    expect(flowRiskReport.arms.treatment.maxDrawdownMicros).toBe('20000000')

    // 14. Exit-evaluation timestamps later than evidence.asOf fail closed.
    const futExit = makeComparisonFixture({ experimentKind: 'EXIT_MANAGEMENT' })
    const futExitEv = cloneMutable(futExit.evidence)
    futExitEv.arms.treatment.sessions[0]!.exitEvaluation = {
      mandatoryExitsMatch: true,
      positions: [
        {
          positionId: 'exit-future-1',
          symbol: 'NVDA',
          side: 'LONG',
          quantityAtoms: '10000000000',
          entryPriceMicros: '100000000',
          referenceExitPriceMicros: '99000000',
          managementExitPriceMicros: '100400000',
          referenceExitAt: '2026-12-31T19:00:00.000Z',
          managementExitAt: '2026-12-29T18:30:00.000Z',
          mandatoryExitMatched: true,
          incrementalExitCostMicros: '0',
          divergentPricingGapAt: null,
          consultations: [],
        },
      ],
    }
    expect(Result.isFailure(assessPolicyComparison(futExitEv, futExit.registrationHash, futExit.artifacts))).toBe(true)

    const futProtEv = cloneMutable(futExit.evidence)
    futProtEv.arms.treatment.sessions[0]!.exitEvaluation = {
      mandatoryExitsMatch: true,
      positions: [
        {
          positionId: 'exit-future-prot',
          symbol: 'NVDA',
          side: 'LONG',
          quantityAtoms: '10000000000',
          entryPriceMicros: '100000000',
          referenceExitPriceMicros: '99000000',
          managementExitPriceMicros: '100400000',
          referenceExitAt: '2026-12-29T19:00:00.000Z',
          managementExitAt: '2026-12-29T18:30:00.000Z',
          mandatoryExitMatched: true,
          incrementalExitCostMicros: '0',
          divergentPricingGapAt: null,
          consultations: [
            {
              consultationId: 'exit-future-c1',
              status: 'USABLE_ADVICE',
              recommendedAction: 'EXIT',
              accepted: true,
              protectionTriggeredAt: '2026-12-29T18:29:55.000Z',
              protectionActionAt: '2026-12-31T18:29:57.000Z',
              lostValidDecision: false,
            },
          ],
        },
      ],
    }
    expect(Result.isFailure(assessPolicyComparison(futProtEv, futExit.registrationHash, futExit.artifacts))).toBe(true)

    // 15. Uncompiled custom Jev protocol parameters fail registration even with recomputed hashes.
    const uncompiled = makeComparisonFixture()
    const customProtocol = {
      ...candidateJevProtocolV60Document,
      maximumDecisionLagMs: candidateJevProtocolV60Document.maximumDecisionLagMs + 1000,
    }
    const customBinding = Result.getOrThrow(
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.Jev,
        parameters: customProtocol,
      }),
    )
    const customMaterial = Result.getOrThrow(exactStrategyPolicyMaterial(customBinding))
    const uncompiledReg = cloneMutable(uncompiled.registration)
    uncompiledReg.arms.treatment.strategyBinding = cloneMutable(customBinding)
    uncompiledReg.arms.treatment.policyMaterialHashes = {
      strategyHash: customMaterial.strategyHash,
      parametersHash: customMaterial.parametersHash,
      protocolHash: customMaterial.protocolHash,
      promptsHash: customMaterial.promptsHash,
      continuationAndExitsHash: customMaterial.continuationAndExitsHash,
      executionModelHash: customMaterial.executionModelHash,
    }
    uncompiledReg.arms.treatment.build.strategyBehaviorHash = customBinding.strategy.behaviorHash
    uncompiledReg.arms.treatment.build.strategyParameterHash = customBinding.strategy.parameterHash
    const uncompiledResult = validatePolicyComparisonRegistration(uncompiledReg)
    expect(Result.isFailure(uncompiledResult)).toBe(true)
    if (Result.isFailure(uncompiledResult)) {
      const failureMessage = 'message' in uncompiledResult.failure ? uncompiledResult.failure.message : ''
      expect(failureMessage).toContain('compiled source-controlled Jev protocol')
    }

    // 16. Judgment decisionCutoffAt and inference call startedAt must lie inside their assigned session window.
    const crossSessionJudgment = makeComparisonFixture()
    const csJudgmentEv = cloneMutable(crossSessionJudgment.evidence)
    csJudgmentEv.arms.treatment.sessions[0]!.judgments[0]!.decisionCutoffAt = '2026-12-30T15:00:00.000Z'
    expect(
      Result.isFailure(
        assessPolicyComparison(csJudgmentEv, crossSessionJudgment.registrationHash, crossSessionJudgment.artifacts),
      ),
    ).toBe(true)

    const crossSessionCall = makeComparisonFixture()
    const csCallEv = cloneMutable(crossSessionCall.evidence)
    csCallEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.startedAt = '2026-12-30T15:00:00.000Z'
    expect(
      Result.isFailure(assessPolicyComparison(csCallEv, crossSessionCall.registrationHash, crossSessionCall.artifacts)),
    ).toBe(true)

    const preCutoffCall = makeComparisonFixture()
    const pcCallEv = cloneMutable(preCutoffCall.evidence)
    pcCallEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.startedAt = '2026-12-29T14:59:59.000Z'
    expect(
      Result.isFailure(assessPolicyComparison(pcCallEv, preCutoffCall.registrationHash, preCutoffCall.artifacts)),
    ).toBe(true)

    const reversedCompletedCall = makeComparisonFixture()
    const rcCallEv = cloneMutable(reversedCompletedCall.evidence)
    rcCallEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.completedAt = '2026-12-29T14:59:59.000Z'
    expect(
      Result.isFailure(
        assessPolicyComparison(rcCallEv, reversedCompletedCall.registrationHash, reversedCompletedCall.artifacts),
      ),
    ).toBe(true)

    const nextSessionCompletedCall = makeComparisonFixture()
    const nscCallEv = cloneMutable(nextSessionCompletedCall.evidence)
    nscCallEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.completedAt = '2026-12-30T15:00:00.000Z'
    expect(
      Result.isFailure(
        assessPolicyComparison(
          nscCallEv,
          nextSessionCompletedCall.registrationHash,
          nextSessionCompletedCall.artifacts,
        ),
      ),
    ).toBe(true)

    // 17. Unbacked receipt hashes stay MISSING_RECEIPT/INCONCLUSIVE; wrong-arm receipt artifacts fail closed.
    const missingArtifact = makeComparisonFixture()
    const maEv = cloneMutable(missingArtifact.evidence)
    maEv.arms.treatment.sessions[0]!.judgments[0]!.receiptHash = sha256('not-present-in-artifacts')
    const maReport = Result.getOrThrow(
      assessPolicyComparison(maEv, missingArtifact.registrationHash, missingArtifact.artifacts),
    )
    expect(maReport.verdict).toBe('INCONCLUSIVE')
    expect(maReport.incompleteReasons.some((r) => r.code === 'MISSING_RECEIPT')).toBe(true)

    const spoofedArtifact = makeComparisonFixture()
    const saEv = cloneMutable(spoofedArtifact.evidence)
    const saJudgment = saEv.arms.treatment.sessions[0]!.judgments[0]!
    const spoofedBytes = new TextEncoder().encode(
      JSON.stringify({
        armId: 'CONTROL',
        protocolHash: saJudgment.protocolHash,
        requestHash: saJudgment.requestHash,
        opportunityKey: saJudgment.opportunityKey,
        judgmentId: saJudgment.judgmentId,
      }),
    )
    const spoofedDigest = sha256(spoofedBytes)
    spoofedArtifact.artifacts.set(spoofedDigest, spoofedBytes)
    saJudgment.receiptHash = spoofedDigest
    expect(
      Result.isFailure(assessPolicyComparison(saEv, spoofedArtifact.registrationHash, spoofedArtifact.artifacts)),
    ).toBe(true)

    // 18. Shared maxPaidRequestsPerOpportunity is frozen prospectively across arms.
    const raisedLimit = makeComparisonFixture()
    const rlEv = cloneMutable(raisedLimit.evidence)
    rlEv.arms.treatment.sessions[0]!.plans[0]!.maxPaidRequestsPerOpportunity = 2
    expect(Result.isFailure(assessPolicyComparison(rlEv, raisedLimit.registrationHash, raisedLimit.artifacts))).toBe(
      true,
    )

    const omittedLimit = makeComparisonFixture()
    const olEv = cloneMutable(omittedLimit.evidence)
    delete olEv.arms.treatment.sessions[0]!.plans[0]!.maxPaidRequestsPerOpportunity
    olEv.arms.treatment.sessions[0]!.inferenceCalls.push({
      ...olEv.arms.treatment.sessions[0]!.inferenceCalls[0]!,
      callId: 'TREATMENT-2026-12-29-call-2',
      paid: true,
    })
    expect(Result.isFailure(assessPolicyComparison(olEv, omittedLimit.registrationHash, omittedLimit.artifacts))).toBe(
      true,
    )

    // 19. selectionFunnel.changedDecisionCount derives strictly from matched arm outcomes.
    const sameEnter = makeComparisonFixture()
    const seEv = cloneMutable(sameEnter.evidence)
    seEv.arms.control.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    seEv.arms.treatment.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    const seReport = Result.getOrThrow(assessPolicyComparison(seEv, sameEnter.registrationHash, sameEnter.artifacts))
    expect(seReport.arms.control.sessions[0]?.selectionFunnel.changedDecisionCount).toBe(0)
    expect(seReport.arms.treatment.sessions[0]?.selectionFunnel.changedDecisionCount).toBe(0)

    const enterToPass = makeComparisonFixture()
    const epEv = cloneMutable(enterToPass.evidence)
    epEv.arms.control.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    epEv.arms.treatment.sessions[0]!.judgments[0]!.decisionOutcome = 'PASS'
    const epReport = Result.getOrThrow(
      assessPolicyComparison(epEv, enterToPass.registrationHash, enterToPass.artifacts),
    )
    expect(epReport.arms.control.sessions[0]?.selectionFunnel.changedDecisionCount).toBe(0)
    expect(epReport.arms.treatment.sessions[0]?.selectionFunnel.changedDecisionCount).toBe(1)

    // 20. Executed entry symbols outside frozen riskPolicy.allowedSymbols fail closed;
    //     explicit close-only reductions of openingPositions are permitted within carried qty.
    const badSymbol = makeComparisonFixture()
    const bsEv = cloneMutable(badSymbol.evidence)
    bsEv.arms.treatment.sessions[0]!.orders[0]!.symbol = 'UNREG'
    bsEv.arms.treatment.sessions[0]!.executions[0]!.symbol = 'UNREG'
    expect(Result.isFailure(assessPolicyComparison(bsEv, badSymbol.registrationHash, badSymbol.artifacts))).toBe(true)

    const closeOnlyOk = makeComparisonFixture()
    const coEv = cloneMutable(closeOnlyOk.evidence)
    coEv.arms.treatment.sessions[0]!.openingPositionCount = 1
    coEv.arms.treatment.sessions[0]!.openingPositions = [
      { symbol: 'UNREG', side: 'SHORT', quantityAtoms: '10000000000' },
    ]
    coEv.arms.treatment.sessions[0]!.openingUnrealizedPnlMicros = '0'
    coEv.arms.treatment.sessions[0]!.orders[0]!.symbol = 'UNREG'
    coEv.arms.treatment.sessions[0]!.orders[0]!.side = 'LONG'
    coEv.arms.treatment.sessions[0]!.executions[0]!.symbol = 'UNREG'
    coEv.arms.treatment.sessions[0]!.executions[0]!.side = 'LONG'
    const coReport = Result.getOrThrow(
      assessPolicyComparison(coEv, closeOnlyOk.registrationHash, closeOnlyOk.artifacts),
    )
    expect(coReport.arms.treatment.sessions[0]?.complete).toBe(true)

    // Same-side adding or over-closing a disallowed opening position fails closed.
    const overClose = cloneMutable(coEv)
    overClose.arms.treatment.sessions[0]!.openingPositions![0]!.quantityAtoms = '5000000000'
    expect(
      Result.isFailure(assessPolicyComparison(overClose, closeOnlyOk.registrationHash, closeOnlyOk.artifacts)),
    ).toBe(true)
    const sameSide = cloneMutable(coEv)
    sameSide.arms.treatment.sessions[0]!.openingPositions![0]!.side = 'LONG'
    expect(
      Result.isFailure(assessPolicyComparison(sameSide, closeOnlyOk.registrationHash, closeOnlyOk.artifacts)),
    ).toBe(true)
  })

  test('accounting reconciliation, cross-session continuity, artifact integrity, and exit/divergence boundaries', () => {
    // 1. Account-equity vs trading P&L mismatch fails closed.
    const eqMismatch = makeComparisonFixture()
    const eqMismatchEv = cloneMutable(eqMismatch.evidence)
    eqMismatchEv.arms.treatment.sessions[0]!.marks[1]!.equityMicros = '100099999999'
    expect(
      Result.isFailure(assessPolicyComparison(eqMismatchEv, eqMismatch.registrationHash, eqMismatch.artifacts)),
    ).toBe(true)

    // 2. Inter-session equity discontinuity fails closed.
    const gap = makeComparisonFixture()
    const gapEv = cloneMutable(gap.evidence)
    gapEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100000000000'
    expect(Result.isFailure(assessPolicyComparison(gapEv, gap.registrationHash, gap.artifacts))).toBe(true)

    // 3. Post-close delayed fee incurred before next open feeds drawdown/session-loss even when close mark precedes fee.
    const postFee = makeComparisonFixture()
    const postFeeEv = cloneMutable(postFee.evidence)
    postFeeEv.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-post-close',
      armId: 'TREATMENT',
      accountId: postFee.registration.arms.treatment.accountId,
      amountMicros: '20000000',
      verified: true,
      incurredAt: '2026-12-29T21:30:00.000Z',
    })
    postFeeEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '99995000000'
    postFeeEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100010000000'
    const postFeeReport = Result.getOrThrow(
      assessPolicyComparison(postFeeEv, postFee.registrationHash, postFee.artifacts),
    )
    expect(postFeeReport.arms.treatment.sessions[0]?.maxDrawdownMicros).toBe('20000000')
    expect(postFeeReport.arms.treatment.sessions[0]?.maxSessionLossMicros).toBe('5000000')
    expect(postFeeReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe('-5000000')
    expect(postFeeReport.arms.treatment.sessions[1]?.netEconomicPnlMicros).toBe('15000000')

    // 4. T+1 delayed fee incurred inside session 1 reconciles cleanly across both sessions without double deduction.
    const t1Fee = makeComparisonFixture()
    const t1FeeEv = cloneMutable(t1Fee.evidence)
    t1FeeEv.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-t1',
      armId: 'TREATMENT',
      accountId: t1Fee.registration.arms.treatment.accountId,
      amountMicros: '3000000',
      verified: true,
      incurredAt: '2026-12-30T16:00:00.000Z',
    })
    t1FeeEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100027000000'
    const t1FeeReport = Result.getOrThrow(assessPolicyComparison(t1FeeEv, t1Fee.registrationHash, t1Fee.artifacts))
    expect(t1FeeReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe('12000000')
    expect(t1FeeReport.arms.treatment.sessions[1]?.netEconomicPnlMicros).toBe('15000000')
    expect(t1FeeReport.arms.treatment.totalNetProfitMicros).toBe('27000000')

    // 5. PASSIVE_YIELD is stripped from marked risk alongside EXTERNAL_FUNDING.
    const yieldRisk = makeComparisonFixture()
    const yieldRiskEv = cloneMutable(yieldRisk.evidence)
    yieldRiskEv.arms.treatment.sessions[0]!.executions[0]!.realizedPnlMicros = '-10000000'
    yieldRiskEv.arms.treatment.sessions[0]!.marks[1]!.equityMicros = '100000000000'
    yieldRiskEv.arms.treatment.sessions[0]!.transfers.push({
      transferId: 'xfer-yield-1',
      armId: 'TREATMENT',
      accountId: yieldRisk.registration.arms.treatment.accountId,
      amountMicros: '10000000',
      kind: 'PASSIVE_YIELD',
      occurredAt: '2026-12-29T16:00:00.000Z',
    })
    yieldRiskEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100000000000'
    yieldRiskEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = '100015000000'
    const yieldReport = Result.getOrThrow(
      assessPolicyComparison(yieldRiskEv, yieldRisk.registrationHash, yieldRisk.artifacts),
    )
    expect(yieldReport.arms.treatment.sessions[0]?.maxDrawdownMicros).toBe('10000000')
    expect(yieldReport.arms.treatment.sessions[0]?.maxSessionLossMicros).toBe('10000000')

    // 6. Marks before openAt or bleeding into the next session fail closed.
    const preOpenMark = makeComparisonFixture()
    const preOpenMarkEv = cloneMutable(preOpenMark.evidence)
    preOpenMarkEv.arms.treatment.sessions[0]!.marks[0]!.at = '2026-12-29T14:29:59.000Z'
    expect(
      Result.isFailure(assessPolicyComparison(preOpenMarkEv, preOpenMark.registrationHash, preOpenMark.artifacts)),
    ).toBe(true)

    const nextSessMark = makeComparisonFixture()
    const nextSessMarkEv = cloneMutable(nextSessMark.evidence)
    nextSessMarkEv.arms.treatment.sessions[0]!.marks[1]!.at = '2026-12-30T14:30:00.000Z'
    expect(
      Result.isFailure(assessPolicyComparison(nextSessMarkEv, nextSessMark.registrationHash, nextSessMark.artifacts)),
    ).toBe(true)

    // 7. Cross-session duplicate execution, transfer, and inference call IDs fail closed.
    const dupExec = makeComparisonFixture()
    const dupExecEv = cloneMutable(dupExec.evidence)
    dupExecEv.arms.treatment.sessions[1]!.executions[0]!.brokerEventId =
      dupExecEv.arms.treatment.sessions[0]!.executions[0]!.brokerEventId
    expect(Result.isFailure(assessPolicyComparison(dupExecEv, dupExec.registrationHash, dupExec.artifacts))).toBe(true)

    const dupTransfer = makeComparisonFixture()
    const dupTransferEv = cloneMutable(dupTransfer.evidence)
    const xfer = {
      transferId: 'xfer-dup',
      armId: 'TREATMENT' as const,
      accountId: dupTransfer.registration.arms.treatment.accountId,
      amountMicros: '0',
      kind: 'FEE_SETTLEMENT' as const,
      occurredAt: '2026-12-29T21:00:00.000Z',
    }
    dupTransferEv.arms.treatment.sessions[0]!.transfers.push({ ...xfer })
    dupTransferEv.arms.treatment.sessions[1]!.transfers.push({ ...xfer })
    expect(
      Result.isFailure(assessPolicyComparison(dupTransferEv, dupTransfer.registrationHash, dupTransfer.artifacts)),
    ).toBe(true)

    const dupCall = makeComparisonFixture()
    const dupCallEv = cloneMutable(dupCall.evidence)
    dupCallEv.arms.treatment.sessions[1]!.inferenceCalls[0]!.callId =
      dupCallEv.arms.treatment.sessions[0]!.inferenceCalls[0]!.callId
    expect(Result.isFailure(assessPolicyComparison(dupCallEv, dupCall.registrationHash, dupCall.artifacts))).toBe(true)

    // 8. Flat-account nonzero unrealized PnL and inter-session inventory discontinuity fail closed.
    const flatUnrealized = makeComparisonFixture()
    const flatUnrealizedEv = cloneMutable(flatUnrealized.evidence)
    flatUnrealizedEv.arms.treatment.sessions[0]!.closingPositionCount = 0
    flatUnrealizedEv.arms.treatment.sessions[0]!.closingUnrealizedPnlMicros = '1000'
    expect(
      Result.isFailure(
        assessPolicyComparison(flatUnrealizedEv, flatUnrealized.registrationHash, flatUnrealized.artifacts),
      ),
    ).toBe(true)

    const invDiscontinuity = makeComparisonFixture()
    const invDiscEv = cloneMutable(invDiscontinuity.evidence)
    invDiscEv.arms.treatment.sessions[0]!.closingPositionCount = 1
    invDiscEv.arms.treatment.sessions[0]!.closingUnrealizedPnlMicros = '0'
    invDiscEv.arms.treatment.sessions[1]!.openingPositionCount = 0
    expect(
      Result.isFailure(
        assessPolicyComparison(invDiscEv, invDiscontinuity.registrationHash, invDiscontinuity.artifacts),
      ),
    ).toBe(true)

    // 9. Tampered referenced artifact bytes (SHA-256 mismatch) fail closed on direct assessPolicyComparison.
    const tamperedArt = makeComparisonFixture()
    const badArtifacts = new Map(tamperedArt.artifacts)
    badArtifacts.set(
      tamperedArt.registration.comparisonRule.minimumUsefulSourceHash,
      new TextEncoder().encode('tampered-bytes'),
    )
    expect(
      Result.isFailure(assessPolicyComparison(tamperedArt.evidence, tamperedArt.registrationHash, badArtifacts)),
    ).toBe(true)

    // 10. Exit-evaluation timestamps outside session [openAt, closeAt] (even when <= asOf) fail closed;
    //     exit timestamp with null exit price reports INCOMPLETE_DIVERGENT_PRICING_GAP.
    const outOfSessionExit = makeComparisonFixture({ experimentKind: 'EXIT_MANAGEMENT' })
    const outOfSessionExitEv = cloneMutable(outOfSessionExit.evidence)
    outOfSessionExitEv.arms.treatment.sessions[0]!.exitEvaluation = {
      mandatoryExitsMatch: true,
      positions: [
        {
          positionId: 'exit-next-session',
          symbol: 'NVDA',
          side: 'LONG',
          quantityAtoms: '10000000000',
          entryPriceMicros: '100000000',
          referenceExitPriceMicros: '99000000',
          managementExitPriceMicros: '100400000',
          referenceExitAt: '2026-12-30T15:00:00.000Z',
          managementExitAt: '2026-12-29T18:30:00.000Z',
          mandatoryExitMatched: true,
          incrementalExitCostMicros: '0',
          divergentPricingGapAt: null,
          consultations: [],
        },
      ],
    }
    expect(
      Result.isFailure(
        assessPolicyComparison(outOfSessionExitEv, outOfSessionExit.registrationHash, outOfSessionExit.artifacts),
      ),
    ).toBe(true)

    const exitTimeNoPrice = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [
          {
            positionId: 'exit-ts-no-price',
            symbol: 'NVDA',
            side: 'LONG',
            quantityAtoms: '10000000000',
            entryPriceMicros: '100000000',
            referenceExitPriceMicros: null,
            managementExitPriceMicros: null,
            referenceExitAt: '2026-12-29T19:00:00.000Z',
            managementExitAt: '2026-12-29T18:30:00.000Z',
            mandatoryExitMatched: true,
            incrementalExitCostMicros: '0',
            divergentPricingGapAt: null,
            consultations: [],
          },
        ],
      }),
    )
    expect(exitTimeNoPrice.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(exitTimeNoPrice.stoppedAtEvidenceGapAt).toBe('2026-12-29T18:30:00.000Z')

    // 11. Execution divergence on executedAt difference sets firstDivergenceAt.
    const execTimeDiv = makeComparisonFixture()
    const execTimeDivEv = cloneMutable(execTimeDiv.evidence)
    execTimeDivEv.arms.control.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    execTimeDivEv.arms.treatment.sessions[0]!.judgments[0]!.decisionOutcome = 'ENTER_LONG'
    execTimeDivEv.arms.treatment.sessions[0]!.executions[0]!.executedAt = '2026-12-29T15:31:00.000Z'
    const execTimeDivReport = Result.getOrThrow(
      assessPolicyComparison(execTimeDivEv, execTimeDiv.registrationHash, execTimeDiv.artifacts),
    )
    expect(execTimeDivReport.studySplit.firstDivergenceAt).toBe('2026-12-29T15:30:00.000Z')

    // 12. rankOnly arm out-of-scope frozenModel mismatch fails closed.
    const rankOnlyBad = makeComparisonFixture({ includeRankOnly: true })
    const rankOnlyBadReg = cloneMutable(rankOnlyBad.registration)
    rankOnlyBadReg.arms.rankOnly!.frozenModel = 'other-model'
    expect(Result.isFailure(validatePolicyComparisonRegistration(rankOnlyBadReg))).toBe(true)
  })

  test('accepts exact v61 serving-bound arms and rejects v60/v61 cross-behavior mismatch or tampered v61 hashes', () => {
    const base = makeComparisonFixture({ samePolicy: true })
    const v61Control = buildArmReg(
      'CONTROL',
      JevResearchPolicy.Incumbent,
      'paper-v61-control-01',
      candidateJevProtocolV61Document,
      sha256('serving-v61-digest'),
    )
    const v61Treatment = buildArmReg(
      'TREATMENT',
      JevResearchPolicy.Candidate,
      'paper-v61-treatment-01',
      candidateJevProtocolV61Document,
    )
    expect(v61Control.strategyBinding.strategy.behaviorHash).toBe(
      jevBehaviorHashForProtocol(candidateJevProtocolV61Document),
    )
    const v61Reg: PolicyComparisonRegistration = {
      ...base.registration,
      costAllocationPlans: [],
      arms: { control: v61Control, treatment: v61Treatment },
    }
    expect(Result.isSuccess(validatePolicyComparisonRegistration(v61Reg))).toBe(true)

    // Cross-version v60 vs v61 changes strategyHash outside single-factor scope and must fail closed.
    const crossVersionReg: PolicyComparisonRegistration = {
      ...base.registration,
      costAllocationPlans: [],
      arms: { control: base.registration.arms.control, treatment: v61Treatment },
    }
    expect(Result.isFailure(validatePolicyComparisonRegistration(crossVersionReg))).toBe(true)

    // Tampered v61 behaviorHash must fail closed.
    const tamperedV61Reg = cloneMutable(v61Reg)
    tamperedV61Reg.arms.treatment.build.strategyBehaviorHash = base.registration.arms.control.build.strategyBehaviorHash
    expect(Result.isFailure(validatePolicyComparisonRegistration(tamperedV61Reg))).toBe(true)
  })

  test('Experiment 3: preserves accepted early-exit flag across duplicate consultation references regardless of order', () => {
    const sharedConsultation = {
      consultationId: 'c-shared-exit',
      status: 'USABLE_ADVICE' as const,
      recommendedAction: 'EXIT' as const,
      accepted: true,
      lostValidDecision: false,
      protectionTriggeredAt: '2026-12-29T18:00:00.000Z',
      protectionActionAt: '2026-12-29T18:00:05.000Z',
    }
    const pricedPosition = {
      positionId: 'pos-priced',
      symbol: 'NVDA',
      side: 'LONG' as const,
      quantityAtoms: '10000000000',
      entryPriceMicros: '100000000',
      referenceExitPriceMicros: '101000000',
      managementExitPriceMicros: '101500000',
      referenceExitAt: '2026-12-29T19:00:00.000Z',
      managementExitAt: '2026-12-29T18:00:05.000Z',
      mandatoryExitMatched: true,
      incrementalExitCostMicros: '0',
      divergentPricingGapAt: null,
      consultations: [sharedConsultation],
    }
    const unpricedPosition = {
      positionId: 'pos-unpriced',
      symbol: 'AMD',
      side: 'LONG' as const,
      quantityAtoms: '10000000000',
      entryPriceMicros: '100000000',
      referenceExitPriceMicros: null,
      managementExitPriceMicros: null,
      referenceExitAt: null,
      managementExitAt: null,
      mandatoryExitMatched: true,
      incrementalExitCostMicros: '0',
      divergentPricingGapAt: null,
      consultations: [sharedConsultation],
    }

    const forward = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [pricedPosition, unpricedPosition],
      }),
    )
    const reversed = Result.getOrThrow(
      evaluateExitPolicyComparison({
        mandatoryExitsMatch: true,
        positions: [unpricedPosition, pricedPosition],
      }),
    )
    expect(forward.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(reversed.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(forward.acceptedExitCount).toBe(1)
    expect(reversed.acceptedExitCount).toBe(1)
    expect(forward.usableAdviceCount).toBe(1)
    expect(reversed.usableAdviceCount).toBe(1)
    expect(forward).toEqual(reversed)
  })

  test('Experiment 3 (PRRT_kwDOLkRLus7LSIyH): requires timestamps for priced exit effects and marks missing timing incomplete', () => {
    const basePosition = {
      positionId: 'pos-ts-req',
      symbol: 'NVDA',
      side: 'LONG' as const,
      quantityAtoms: '10000000000',
      entryPriceMicros: '100000000',
      referenceExitPriceMicros: '99000000',
      managementExitPriceMicros: '100400000',
      referenceExitAt: '2026-12-29T19:00:00.000Z',
      managementExitAt: '2026-12-29T18:30:00.000Z',
      mandatoryExitMatched: true,
      incrementalExitCostMicros: '0',
      divergentPricingGapAt: null,
      consultations: [],
    }
    const bounds = {
      sessionOpenAt: '2026-12-29T14:30:00.000Z',
      sessionCloseAt: '2026-12-29T21:00:00.000Z',
      asOf: '2026-12-29T22:00:00.000Z',
    }

    const missingRefAt = Result.getOrThrow(
      evaluateExitPolicyComparison(
        { mandatoryExitsMatch: true, positions: [{ ...basePosition, referenceExitAt: null }] },
        bounds,
      ),
    )
    expect(missingRefAt.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(missingRefAt.netEarlyExitEffectMicros).toBeNull()
    expect(missingRefAt.stoppedAtEvidenceGapAt).toBe('2026-12-29T18:30:00.000Z')

    const missingMgmtAt = Result.getOrThrow(
      evaluateExitPolicyComparison(
        { mandatoryExitsMatch: true, positions: [{ ...basePosition, managementExitAt: null }] },
        bounds,
      ),
    )
    expect(missingMgmtAt.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(missingMgmtAt.netEarlyExitEffectMicros).toBeNull()
    expect(missingMgmtAt.stoppedAtEvidenceGapAt).toBe('2026-12-29T19:00:00.000Z')

    const missingBothAt = Result.getOrThrow(
      evaluateExitPolicyComparison(
        {
          mandatoryExitsMatch: true,
          positions: [{ ...basePosition, referenceExitAt: null, managementExitAt: null }],
        },
        bounds,
      ),
    )
    expect(missingBothAt.status).toBe('INCOMPLETE_DIVERGENT_PRICING_GAP')
    expect(missingBothAt.netEarlyExitEffectMicros).toBeNull()
    expect(missingBothAt.stoppedAtEvidenceGapAt).toBeNull()

    const complete = Result.getOrThrow(
      evaluateExitPolicyComparison({ mandatoryExitsMatch: true, positions: [basePosition] }, bounds),
    )
    expect(complete.status).toBe('COMPLETE')
    expect(complete.givebackAvoidedMicros).toBe('14000000')
    expect(complete.netEarlyExitEffectMicros).toBe('14000000')
  })

  test('review fix (PRRT_kwDOLkRLus7LSkAc): rejects v60 vs v60_order_flow prompt drift in SELECTION_ALTERNATIVE and EXIT_MANAGEMENT', () => {
    const selectionDrift = makeComparisonFixture({
      experimentKind: 'SELECTION_ALTERNATIVE',
      treatmentProtocol: candidateJevProtocolV60OrderFlowDocument,
    })
    expect(Result.isFailure(validatePolicyComparisonRegistration(selectionDrift.registration))).toBe(true)

    const exitDrift = makeComparisonFixture({
      experimentKind: 'EXIT_MANAGEMENT',
      treatmentProtocol: candidateJevProtocolV60OrderFlowDocument,
    })
    expect(Result.isFailure(validatePolicyComparisonRegistration(exitDrift.registration))).toBe(true)

    // rankOnly arm with changed Xenon prompt set also fails closed under SELECTION_ALTERNATIVE / EXIT_MANAGEMENT.
    const withRankOnly = makeComparisonFixture({
      experimentKind: 'SELECTION_ALTERNATIVE',
      includeRankOnly: true,
    })
    const rankOnlyOrderFlow = buildArmReg(
      'RANK_ONLY',
      JevResearchPolicy.Incumbent,
      'paper-rank-only-01',
      candidateJevProtocolV60OrderFlowDocument,
    )
    const rankOnlyDriftReg: PolicyComparisonRegistration = {
      ...withRankOnly.registration,
      arms: {
        ...withRankOnly.registration.arms,
        rankOnly: rankOnlyOrderFlow,
      },
    }
    expect(Result.isFailure(validatePolicyComparisonRegistration(rankOnlyDriftReg))).toBe(true)

    // EVIDENCE_OPENING_RANGE permits distinct Xenon prompt sets.
    const evidenceValid = makeComparisonFixture({
      experimentKind: 'EVIDENCE_OPENING_RANGE',
      treatmentProtocol: candidateJevProtocolV60OrderFlowDocument,
    })
    expect(Result.isSuccess(validatePolicyComparisonRegistration(evidenceValid.registration))).toBe(true)
  })

  test('review fix (PRRT_kwDOLkRLus7LS4uu): accepts nanosecond marks/executions and orders mixed precisions chronologically', () => {
    const fixture = makeComparisonFixture({
      controlPnls: ['0', '0'],
      treatmentPnls: ['-6000000000', '0'],
      supportBounds: ['-20000000000', '20000000000'],
    })
    const evidence = cloneMutable(fixture.evidence)
    evidence.arms.treatment.sessions[0]!.executions[0]!.executedAt = '2026-12-29T17:32:00.000000001Z'
    // Chronological order: 100 -> 105 (.000Z) -> 93 (.000000001Z) -> 94 (close) => drawdown 12B.
    // Lexicographical order would place .000000001Z before .000Z ('0' < 'Z') => drawdown 11B.
    evidence.arms.treatment.sessions[0]!.marks = [
      { markId: 'm-open', at: '2026-12-29T14:30:00.000Z', equityMicros: '100000000000' },
      { markId: 'm-dip-ns', at: '2026-12-29T17:32:00.000000001Z', equityMicros: '93000000000' },
      { markId: 'm-peak-ms', at: '2026-12-29T17:32:00.000Z', equityMicros: '105000000000' },
      { markId: 'm-close', at: '2026-12-29T21:00:00.000Z', equityMicros: '94000000000' },
    ]
    evidence.arms.treatment.sessions[1]!.marks = [
      { markId: 'm-s2-open', at: '2026-12-30T14:30:00.000Z', equityMicros: '94000000000' },
      { markId: 'm-s2-close', at: '2026-12-30T21:00:00.000Z', equityMicros: '94000000000' },
    ]
    const report = Result.getOrThrow(assessPolicyComparison(evidence, fixture.registrationHash, fixture.artifacts))
    expect(report.arms.treatment.sessions[0]?.complete).toBe(true)
    expect(report.arms.treatment.sessions[0]?.maxDrawdownMicros).toBe('12000000000')
    expect(report.arms.treatment.maxDrawdownMicros).toBe('12000000000')
  })

  test('review fix (PRRT_kwDOLkRLus7LTDR-): binds receipt responseHash to judgment across arms and entry/exit outcomes', () => {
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
    ): string => {
      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      const digest = sha256(bytes)
      artifacts.set(digest, bytes)
      return digest
    }

    const answerHash = sha256('replayed-answer')
    const otherAnswerHash = sha256('different-answer')

    for (const armKey of ['control', 'treatment'] as const) {
      for (const decisionOutcome of ['ENTER_LONG', 'EXIT', 'HOLD'] as const) {
        // Matching judgment.responseHash and receipt.responseHash passes.
        const valid = makeComparisonFixture()
        const validEv = cloneMutable(valid.evidence)
        const vj = validEv.arms[armKey].sessions[0]!.judgments[0]!
        vj.decisionOutcome = decisionOutcome
        vj.responseHash = answerHash
        vj.receiptHash = putReceipt(valid.artifacts, {
          armId: vj.armId,
          protocolHash: vj.protocolHash,
          requestHash: vj.requestHash,
          responseHash: answerHash,
          opportunityKey: vj.opportunityKey,
          judgmentId: vj.judgmentId,
        })
        expect(Result.isSuccess(assessPolicyComparison(validEv, valid.registrationHash, valid.artifacts))).toBe(true)

        // Mismatched receipt.responseHash fails closed.
        const mismatch = makeComparisonFixture()
        const mismatchEv = cloneMutable(mismatch.evidence)
        const mj = mismatchEv.arms[armKey].sessions[0]!.judgments[0]!
        mj.decisionOutcome = decisionOutcome
        mj.responseHash = answerHash
        mj.receiptHash = putReceipt(mismatch.artifacts, {
          armId: mj.armId,
          protocolHash: mj.protocolHash,
          requestHash: mj.requestHash,
          responseHash: otherAnswerHash,
          opportunityKey: mj.opportunityKey,
          judgmentId: mj.judgmentId,
        })
        expect(
          Result.isFailure(assessPolicyComparison(mismatchEv, mismatch.registrationHash, mismatch.artifacts)),
        ).toBe(true)
      }
    }

    // Omitted receipt.responseHash when judgment.responseHash is set fails closed.
    const omittedOnReceipt = makeComparisonFixture()
    const orEv = cloneMutable(omittedOnReceipt.evidence)
    const orj = orEv.arms.control.sessions[0]!.judgments[0]!
    orj.responseHash = answerHash
    orj.receiptHash = putReceipt(omittedOnReceipt.artifacts, {
      armId: orj.armId,
      protocolHash: orj.protocolHash,
      requestHash: orj.requestHash,
      opportunityKey: orj.opportunityKey,
      judgmentId: orj.judgmentId,
    })
    expect(
      Result.isFailure(assessPolicyComparison(orEv, omittedOnReceipt.registrationHash, omittedOnReceipt.artifacts)),
    ).toBe(true)

    // Present receipt.responseHash when judgment.responseHash is omitted fails closed.
    const omittedOnJudgment = makeComparisonFixture()
    const ojEv = cloneMutable(omittedOnJudgment.evidence)
    const ojj = ojEv.arms.treatment.sessions[0]!.judgments[0]!
    delete ojj.responseHash
    ojj.receiptHash = putReceipt(omittedOnJudgment.artifacts, {
      armId: ojj.armId,
      protocolHash: ojj.protocolHash,
      requestHash: ojj.requestHash,
      responseHash: answerHash,
      opportunityKey: ojj.opportunityKey,
      judgmentId: ojj.judgmentId,
    })
    expect(
      Result.isFailure(assessPolicyComparison(ojEv, omittedOnJudgment.registrationHash, omittedOnJudgment.artifacts)),
    ).toBe(true)

    // Conflicting duplicate judgments with different responseHash fail closed.
    const dup = makeComparisonFixture()
    const dupEv = cloneMutable(dup.evidence)
    const dj = dupEv.arms.control.sessions[0]!.judgments[0]!
    dj.responseHash = answerHash
    dj.receiptHash = putReceipt(dup.artifacts, {
      armId: dj.armId,
      protocolHash: dj.protocolHash,
      requestHash: dj.requestHash,
      responseHash: answerHash,
      opportunityKey: dj.opportunityKey,
      judgmentId: dj.judgmentId,
    })
    dupEv.arms.control.sessions[0]!.judgments.push({ ...dj, responseHash: otherAnswerHash })
    expect(Result.isFailure(assessPolicyComparison(dupEv, dup.registrationHash, dup.artifacts))).toBe(true)
  })

  test('review fix (PRRT_kwDOLkRLus7LTd2x): reconciles prior-session and same-clock opening fees, post-close prior-session drawdown, and missing-mark gaps', () => {
    // 1. Prior-session fee at open_1 + same-clock current-session fee at open_1.
    const f0 = 2_000_000n
    const f1 = 3_000_000n
    const openBoundary = makeComparisonFixture({
      controlPnls: ['0', '0'],
      treatmentPnls: ['0', '0'],
    })
    const obEv = cloneMutable(openBoundary.evidence)
    obEv.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-s0-at-open1',
      armId: 'TREATMENT',
      accountId: openBoundary.registration.arms.treatment.accountId,
      amountMicros: f0.toString(),
      verified: true,
      incurredAt: '2026-12-30T14:30:00.000Z',
    })
    obEv.arms.treatment.sessions[1]!.delayedFees.push({
      feeEventId: 'dfee-s1-at-open1',
      armId: 'TREATMENT',
      accountId: openBoundary.registration.arms.treatment.accountId,
      amountMicros: f1.toString(),
      verified: true,
      incurredAt: '2026-12-30T14:30:00.000Z',
    })
    obEv.arms.treatment.sessions[1]!.marks[0]!.equityMicros = (100_000_000_000n - f0).toString()
    obEv.arms.treatment.sessions[1]!.marks[1]!.equityMicros = (100_000_000_000n - f0 - f1).toString()
    const obReport = Result.getOrThrow(
      assessPolicyComparison(obEv, openBoundary.registrationHash, openBoundary.artifacts),
    )
    expect(obReport.arms.treatment.sessions.every((s) => s.complete)).toBe(true)
    expect(obReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe((-f0).toString())
    expect(obReport.arms.treatment.sessions[1]?.netEconomicPnlMicros).toBe((-f1).toString())
    expect(obReport.arms.treatment.totalNetProfitMicros).toBe((-(f0 + f1)).toString())
    expect(obReport.arms.treatment.sessions[1]?.maxSessionLossMicros).toBe(f1.toString())
    expect(obReport.arms.treatment.maxDrawdownMicros).toBe((f0 + f1).toString())

    // Omitting prior-session fee from session 1 opening mark fails closed.
    const omitF0Ev = cloneMutable(obEv)
    omitF0Ev.arms.treatment.sessions[1]!.marks[0]!.equityMicros = '100000000000'
    expect(
      Result.isFailure(assessPolicyComparison(omitF0Ev, openBoundary.registrationHash, openBoundary.artifacts)),
    ).toBe(true)

    // Prematurely deducting current-session same-clock fee from session 1 opening mark fails closed.
    const prematureF1Ev = cloneMutable(obEv)
    prematureF1Ev.arms.treatment.sessions[1]!.marks[0]!.equityMicros = (100_000_000_000n - f0 - f1).toString()
    expect(
      Result.isFailure(assessPolicyComparison(prematureF1Ev, openBoundary.registrationHash, openBoundary.artifacts)),
    ).toBe(true)

    // 2. Prior-session fee incurred after session 1 close mark feeds session 1 drawdown/session-loss and arm drawdown.
    const postFee = 4_000_000n
    const priorPost = makeComparisonFixture({
      controlPnls: ['0', '0'],
      treatmentPnls: ['0', '0'],
    })
    const ppEv = cloneMutable(priorPost.evidence)
    ppEv.arms.treatment.sessions[0]!.delayedFees.push({
      feeEventId: 'dfee-s0-after-close1',
      armId: 'TREATMENT',
      accountId: priorPost.registration.arms.treatment.accountId,
      amountMicros: postFee.toString(),
      verified: true,
      incurredAt: '2026-12-30T21:30:00.000Z',
    })
    const ppReport = Result.getOrThrow(assessPolicyComparison(ppEv, priorPost.registrationHash, priorPost.artifacts))
    expect(ppReport.arms.treatment.sessions.every((s) => s.complete)).toBe(true)
    expect(ppReport.arms.treatment.sessions[0]?.netEconomicPnlMicros).toBe((-postFee).toString())
    expect(ppReport.arms.treatment.sessions[1]?.netEconomicPnlMicros).toBe('0')
    expect(ppReport.arms.treatment.sessions[1]?.maxDrawdownMicros).toBe(postFee.toString())
    expect(ppReport.arms.treatment.sessions[1]?.maxSessionLossMicros).toBe(postFee.toString())
    expect(ppReport.arms.treatment.maxDrawdownMicros).toBe(postFee.toString())

    // 3. 3-session fixture: MISSING_MARK gap in session 1 does not trigger stale session 0 -> session 2 failure.
    const threeBase = makeComparisonFixture({
      controlPnls: ['0', '0'],
      treatmentPnls: ['1000000', '5000000'],
    })
    const threeDates = ['2026-12-29', '2026-12-30', '2026-12-31'] as const
    const threeAsOf = '2026-12-31T23:00:00.000Z'
    const threeCalendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
      Result.getOrThrow(
        normalizeMarketCalendarResult(
          threeDates.map((date) => ({
            date,
            open: '09:30',
            close: '16:00',
            session_open: '0400',
            session_close: '2000',
          })),
          { start: threeDates[0], end: threeDates[2] },
        ),
      ),
    )
    const threeReg: PolicyComparisonRegistration = {
      ...threeBase.registration,
      calendar: threeCalendar,
    }
    const threeRegHash = hash(threeReg)
    const threeCostHash = threeBase.evidence.arms.control.sessions[0]!.operatingCosts.coverage[0]!.sourceHash
    if (threeCostHash === null) throw new Error('Expected non-null cost coverage sourceHash')
    const makeThreeArm = (
      baseArm: ComparisonArmEvidence,
      s2OpenEquity: string,
      s2CloseEquity: string,
      s1MissingMark: boolean,
    ): ComparisonArmEvidence => {
      const s2Template = cloneMutable(baseArm.sessions[1]!)
      const s2ReqHash = sha256(`${baseArm.armId}:2026-12-31:req`)
      const s2OrderId = `${baseArm.armId}-2026-12-31-ord-1`
      const s2JudgmentId = `${baseArm.armId}-2026-12-31-j1`
      s2Template.sessionDate = '2026-12-31'
      s2Template.scheduledWork = [{ workId: `${baseArm.armId}-2026-12-31-w1`, completedOnTime: true }]
      s2Template.attempts = [
        {
          attemptId: `${baseArm.armId}-2026-12-31-a1`,
          workId: `${baseArm.armId}-2026-12-31-w1`,
          succeeded: true,
        },
      ]
      s2Template.plans = [
        {
          ...s2Template.plans[0]!,
          planId: `${baseArm.armId}-2026-12-31-p1`,
          symbolChecks: s2Template.plans[0]!.symbolChecks.map((check) => ({
            ...check,
            planId: `${baseArm.armId}-2026-12-31-p1`,
          })),
        },
      ]
      s2Template.judgments = [
        {
          ...s2Template.judgments[0]!,
          judgmentId: s2JudgmentId,
          requestHash: s2ReqHash,
          decisionCutoffAt: '2026-12-31T15:00:00.000Z',
          evidenceCutoffAt: '2026-12-31T14:59:59.000Z',
          receiptRequestHash: s2ReqHash,
          receiptHash: threeBase.retainReceipt({
            armId: baseArm.armId,
            protocolHash: baseArm.protocolHash,
            requestHash: s2ReqHash,
            opportunityKey: 'opp-15:00',
            judgmentId: s2JudgmentId,
          }),
        },
      ]
      s2Template.decisions = [
        {
          ...s2Template.decisions[0]!,
          decisionId: `${baseArm.armId}-2026-12-31-d1`,
        },
      ]
      s2Template.orders = [{ ...s2Template.orders[0]!, brokerOrderId: s2OrderId }]
      s2Template.executions = [
        {
          ...s2Template.executions[0]!,
          brokerEventId: `${baseArm.armId}-2026-12-31-fill-1`,
          brokerOrderId: s2OrderId,
          realizedPnlMicros: '0',
          executedAt: '2026-12-31T15:30:00.000Z',
        },
      ]
      s2Template.marks = [
        { markId: `${baseArm.armId}-2026-12-31-m1`, at: '2026-12-31T14:30:00.000Z', equityMicros: s2OpenEquity },
        { markId: `${baseArm.armId}-2026-12-31-m2`, at: '2026-12-31T21:00:00.000Z', equityMicros: s2CloseEquity },
      ]
      s2Template.inferenceCalls = [
        {
          ...s2Template.inferenceCalls[0]!,
          callId: `${baseArm.armId}-2026-12-31-call-1`,
          requestHash: s2ReqHash,
          startedAt: '2026-12-31T15:00:00.000Z',
        },
      ]
      const accountBindingHash = baseArm.sessions[0]!.operatingCosts.accountBindingHash
      s2Template.operatingCosts = makeOperatingCosts(accountBindingHash, '2026-12-31', threeAsOf, threeCostHash)

      const sessions = [cloneMutable(baseArm.sessions[0]!), cloneMutable(baseArm.sessions[1]!), s2Template]
      sessions[0]!.operatingCosts = makeOperatingCosts(accountBindingHash, '2026-12-29', threeAsOf, threeCostHash)
      sessions[1]!.operatingCosts = makeOperatingCosts(accountBindingHash, '2026-12-30', threeAsOf, threeCostHash)
      if (s1MissingMark) {
        sessions[1]!.marks[1]!.missingMark = true
        sessions[1]!.marks[1]!.equityMicros = null
      }
      return { ...baseArm, sessions }
    }

    const gapThreeEv: PolicyComparisonEvidence = {
      ...threeBase.evidence,
      registration: threeReg,
      asOf: threeAsOf,
      arms: {
        control: makeThreeArm(threeBase.evidence.arms.control, '100000000000', '100000000000', false),
        treatment: makeThreeArm(threeBase.evidence.arms.treatment, '100006000000', '100006000000', true),
      },
    }
    const gapThreeReport = Result.getOrThrow(assessPolicyComparison(gapThreeEv, threeRegHash, threeBase.artifacts))
    expect(gapThreeReport.verdict).toBe('INCONCLUSIVE')
    expect(
      gapThreeReport.incompleteReasons.some(
        (r) => r.armId === 'TREATMENT' && r.sessionDate === '2026-12-30' && r.code === 'MISSING_MARK',
      ),
    ).toBe(true)
    expect(gapThreeReport.arms.treatment.sessions[2]?.complete).toBe(true)
  })
})
