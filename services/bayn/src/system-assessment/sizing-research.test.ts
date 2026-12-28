import { afterAll, expect, test } from 'bun:test'
import { once } from 'node:events'
import { chmod, copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Fiber, Result, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { AccountingInventorySide, prepareAccounting } from '../accounting/domain'
import { OrderSide as AlpacaOrderSide, OrderStatus, TradeActivityType } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { fillObservation, sourceTimestamp } from '../broker/observations'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  intentPlanSchemaVersion,
  makeResearchCapitalGrantGenerationResult,
  type Intent,
} from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { makeExecutionIntentFromDecodedPlan } from '../execution/intents/domain'
import {
  legacyAccountingTransactionIdSchemaVersion,
  legacyAuthorityGenerationV3SchemaVersion,
} from '../execution/legacy-wire'
import { makeEventResult, mutationIdResult } from '../execution/mutations/decisions'
import { MutationEventType } from '../execution/mutations/model'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result, sha256 } from '../hash'
import { instrumentMarket } from '../instruments'
import {
  BacktestInputV13Schema,
  backtestBrokerEvidenceConfig,
  backtestComparisonInput,
  prepareBacktest,
  reproduceRegisteredJevBacktest,
} from '../intraday-replay/backtest'
import { makeReplayBroker, ReplayBrokerFailure } from '../intraday-replay/broker'
import {
  makeReplayBrokerCheckpoint,
  type ReplayBrokerCheckpoint,
  type ReplayBrokerEvidenceConfig,
} from '../intraday-replay/broker-checkpoint'
import { replayArrivalQuote } from '../intraday-replay/broker-execution-evidence'
import { replayFeeActivity } from '../intraday-replay/broker-fees'
import { controlBindingFixture as rawControlBindingFixture } from '../intraday-replay/control-binding.test-support'
import { type EquityExecutionTape, readEquityExecutionTape } from '../intraday-replay/equity-execution-tape'
import { equityExecutionTapeFixture } from '../intraday-replay/equity-execution-tape.test-support'
import { ReplayInferenceCallSchema, type ReplayInferenceCall } from '../intraday-replay/inference-timing'
import { applyReplayFill, createReplayLedger } from '../intraday-replay/ledger'
import { makeReplayResearchMandate } from '../intraday-replay/runtime'
import { JevResearchPolicy } from '../jev/acceptance'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from '../jev/batch'
import { makeNativeChartEvidence } from '../jev/chart-evidence'
import { decodeJevResponse, prepareJevRequest } from '../jev/contract'
import { decideJevEntry } from '../jev/decision'
import { makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { fixtureShortAnswers, entryCompletionFixture } from '../jev/entry-inference.test-support'
import { JevOutcome, makeJevEvaluationReceipt } from '../jev/evidence'
import { jevInstructions } from '../jev/instructions'
import { currentEquityMarketProfile } from '../jev/markets'
import {
  nativeJevBatchResult,
  nativeJevCycleDraft,
  nativeJevMarketInputs,
  withObservedEntryBars,
} from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument, type JevProtocol } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { makeInitialChartStageRequest } from '../jev/staged-chart-questions'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { createHistoricalMarketCursor } from '../market-data/streaming/historical'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { BrokerMode, StateSchema } from '../risk'
import { strictParseOptions } from '../schemas'
import { constructExecutionDecision } from '../shadow-decision'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanReason,
  TargetPlanStatus,
  type QuoteBoundTargetPlannerInput,
} from '../target-planner/index'
import {
  evaluateReplayFreshAnchor,
  extractJevEntryDefiningBar,
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  replayFreshAnchorControlSchemaVersion,
  resolveFreshAnchorStopWitnessFromFacts,
} from '../target-planner/fresh-anchor-control'
import {
  replayFreshAnchorEvidenceSchemaVersion,
  toFreshAnchorReconciliationFact,
  type ReplayFreshAnchorEvidence,
} from '../intraday-replay/fresh-anchor-witness'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { streamingFixture, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { qualificationCalendar } from './calendar'
import { costAttributionRule } from './cost-attribution'
import { validateProspectiveSystemRegistration } from './policy'
import { replayExecutionAssumptions, ReplayExecutionReceiptSchema, sizingReplayImagePolicy } from './replay-execution'
import { ReplayImagePlatform } from './replay-image-platform'
import { assessSizingResearch as assess, type SizingPolicy, type SizingReplayObserver } from './sizing-research'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const assessSizingResearch = (...args: Parameters<typeof assess<never>>) =>
  Effect.runSync(Effect.result(assess(...args)))

let cachedControlBindingFixture: ReturnType<typeof rawControlBindingFixture> | undefined
const controlBindingFixture = () => (cachedControlBindingFixture ??= rawControlBindingFixture())

let sharedAssessmentBuildDir: string | undefined
let sharedAssessmentCliPath: Promise<string> | undefined
const getSharedAssessmentCliPath = (): Promise<string> => {
  sharedAssessmentCliPath ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-sizing-cli-build-'))
    sharedAssessmentBuildDir = dir
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      format: 'esm',
      outdir: dir,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Native assessment CLI build failed')
    return join(dir, 'assessment.mjs')
  })()
  return sharedAssessmentCliPath
}

afterAll(async () => {
  if (sharedAssessmentBuildDir !== undefined) {
    await rm(sharedAssessmentBuildDir, { recursive: true, force: true })
    sharedAssessmentBuildDir = undefined
    sharedAssessmentCliPath = undefined
  }
})

const fixture = (
  executionTape?: ReturnType<typeof equityExecutionTapeFixture> & { tape: EquityExecutionTape },
  supportBoundMicros = '5000000',
  effectiveFromLocalTime = '12:00:00.000',
  useCandidateFreshAnchor = false,
) => {
  const original = controlBindingFixture()
  const template = original.plan.controlTemplate.backtest
  const { interval, assumptions, cadence, fractionalTrading, jevInstructionsHash } = template
  const artifacts = new Map<string, Uint8Array>()
  const retain = (text: string) => {
    const digest = sha256(text)
    artifacts.set(digest, new TextEncoder().encode(text))
    return digest
  }
  const sourceReceiptHash = retain(original.receiptText)
  if (executionTape !== undefined) artifacts.set(executionTape.reference.sha256, executionTape.bytes)
  const supportHash = retain('Synthetic registered support for all three policies')
  const allocationBasis = retain('Synthetic weights for a single shared invoice')
  const invoiceSource = retain('Synthetic invoice for twelve dollars')
  const coverageSource = retain('Synthetic complete service period and invoice coverage')
  const inferenceRateCard = replayRateCardFixture({
    jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
    chart: null,
  })
  const arm = (parameters: JevProtocol) => {
    const strategyBinding = Result.getOrThrow(
      makeResearchStrategyBinding({
        engine: ResearchStrategyEngine.Jev,
        parameters,
      }),
    )
    return {
      strategyBinding,
      build: {
        ...template.build,
        imageDigest: 'sha256:' + hash({ syntheticReplayBuild: strategyBinding.protocolHash }),
        strategyBehaviorHash: strategyBinding.strategy.behaviorHash,
        strategyParameterHash: strategyBinding.strategy.parameterHash,
      },
      accountBindingHash: hash({ expenseScope: strategyBinding.protocolHash }),
      inferenceRateCard,
    }
  }
  const incumbent = arm(defaultJevProtocolDocument)
  const arms = {
    [Candidate]: useCandidateFreshAnchor
      ? { ...incumbent, accountBindingHash: hash({ expenseScope: `${Candidate}:fresh-anchor` }) }
      : arm({ ...defaultJevProtocolDocument, maximumDecisionLagMs: 59_000 }),
    [Incumbent]: incumbent,
    [SizeOnly]: { ...incumbent, accountBindingHash: hash({ expenseScope: SizeOnly }) },
  }
  const physical = { ...original.opening, build: arms[Incumbent].build }
  const openingFileHash = retain(JSON.stringify(physical))
  const rawCalendar = Schema.decodeUnknownSync(BacktestInputV13Schema.fields.calendar)(template.calendar)
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(rawCalendar.slice(0, 2), { start: '2026-09-04', end: '2026-09-08' }),
  )
  const { sessions } = Result.getOrThrow(qualificationCalendar(calendar))
  const sizeOnlyEntrySizingControl = {
    schemaVersion: 'bayn.replay-entry-sizing-control.v1' as const,
    timeZone: 'America/New_York',
    sessions: sessions.map(({ sessionDate }) => ({
      sessionDate,
      effectiveFromLocalTime,
      scalePpm: 845_829,
    })),
  }
  const candidateFreshAnchorControl = useCandidateFreshAnchor
    ? {
        schemaVersion: replayFreshAnchorControlSchemaVersion,
        definitionSha256: frozenFreshAnchorDefinitionSha256,
        timeZone: frozenFreshAnchorTimeZone,
        effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
        sessions: sessions.map(({ sessionDate }) => sessionDate),
      }
    : undefined
  const asOf = '2026-09-09T00:01:00.000Z'
  const weights = policies
    .flatMap((policy, i) =>
      sessions.map(({ sessionDate }) => ({
        accountBindingHash: arms[policy].accountBindingHash,
        sessionDate,
        weight: String(i + 1),
      })),
    )
    .sort(
      (a, b) => a.accountBindingHash.localeCompare(b.accountBindingHash) || a.sessionDate.localeCompare(b.sessionDate),
    )
  const expenseScope = {
    provider: 'synthetic-replay',
    category: OperatingCostCategory.Data,
    serviceStartDate: '2026-09-04',
    serviceEndDateExclusive: '2026-09-09',
  }
  const consumption = {
    ...expenseScope,
    documentId: hash('synthetic document'),
    lineId: 'shared-data',
    sourceHash: invoiceSource,
    grossAmountMicros: '12000000',
    unallocatedMicros: '0',
    credits: [],
    allocations: weights.map(({ weight, ...scope }) => ({
      ...scope,
      amountMicros: (BigInt(weight) * 1_000_000n).toString(),
      sourceHash: invoiceSource,
    })),
  }
  const retainedOpeningRisk = {
    accountId: physical.broker.accountId,
    policyHash: hash(physical.inputs.policy),
    evidenceSha256: openingFileHash,
    observedAt: physical.inputs.observedAt,
    dayStartEquityMicros: physical.inputs.dayStartEquityMicros,
    peakEquityMicros: physical.inputs.peakEquityMicros,
    dailyTradedNotionalMicros: physical.dailyTradedNotionalMicros,
  }
  const reportConfig = (policy: (typeof policies)[number]) => {
    const selected = arms[policy]
    if (selected.strategyBinding.engine !== ResearchStrategyEngine.Jev) throw new Error('Expected a Jev fixture')
    const backtest = Schema.decodeUnknownSync(
      BacktestInputV13Schema,
      strictParseOptions,
    )({
      ...template,
      source: original.source,
      ...(executionTape === undefined ? {} : { equityExecutionTape: executionTape.reference }),
      schemaVersion: 'bayn.backtest.v13',
      alphaBaselinePreparations: [],
      regularSessionReporting: true,
      policy: policy === Candidate ? Candidate : Incumbent,
      ...(policy === SizeOnly ? { entrySizingControl: sizeOnlyEntrySizingControl } : {}),
      ...(policy === Candidate && candidateFreshAnchorControl !== undefined
        ? { freshAnchorControl: candidateFreshAnchorControl }
        : {}),
      build: selected.build,
      strategyBinding: selected.strategyBinding,
      inference: { ...template.inference, costs: inferenceRateCard },
      openingCashMicros: retainedOpeningRisk.dayStartEquityMicros,
      retainedOpeningRisk,
    })
    const prepared = Result.getOrThrow(
      policy === Incumbent
        ? prepareBacktest(backtest, original.receipt)
        : reproduceRegisteredJevBacktest(backtest, original.receipt, selected.strategyBinding.parameters),
    )
    if (prepared.openingRisk === undefined) throw new Error('Expected retained opening risk in fixture')
    const mandate = Result.getOrThrow(
      makeReplayResearchMandate({
        runId: prepared.runId,
        activation: backtest.build,
        strategy: {
          ...prepared.policyIdentity.strategy,
          protocolHash: selected.strategyBinding.protocolHash,
        },
        broker: {
          accountId: prepared.identity.accountId,
          identityHash: prepared.identity.identityHash,
        },
        riskPolicyHash: prepared.openingRisk.riskPolicyHash,
      }),
    )
    const authorityGeneration = Result.getOrThrow(
      makeResearchCapitalGrantGenerationResult({
        ...mandate.proof,
        schemaVersion: legacyAuthorityGenerationV3SchemaVersion,
        maximum: Authority.Execution,
        previousGenerationHash: mandate.sourceGenerationHash,
        reconciliationId: hash({ replayActivationReconciliation: prepared.runId }),
        reconciliationContentHash: hash({ replayActivationContent: prepared.runId }),
      }),
    )
    const brokerConfig: ReplayBrokerEvidenceConfig = {
      ...Result.getOrThrow(backtestBrokerEvidenceConfig(prepared)),
      ...(executionTape === undefined ? {} : { equityExecutionTape: executionTape.tape }),
    }
    return { selected, backtest, prepared, mandate, authorityGeneration, brokerConfig }
  }
  const report = (
    policy: (typeof policies)[number],
    customCheckpoint?: ReplayBrokerCheckpoint,
    overrides?: {
      readonly batches?: readonly { readonly plan: unknown; readonly result: unknown }[]
      readonly inferenceCalls?: readonly ReplayInferenceCall[]
      readonly authorityGenerations?: readonly unknown[]
      readonly decisions?: readonly unknown[]
      readonly closingDecisions?: readonly unknown[]
      readonly protectionIntents?: readonly unknown[]
      readonly mutations?: readonly unknown[]
      readonly decisionAdmissions?: readonly unknown[]
      readonly freshAnchorEvidence?: ReplayFreshAnchorEvidence
      readonly executableSha256?: string
      readonly passLog?: {
        readonly file: 'passes.ndjson.gz'
        readonly encoding: 'gzip-members-json-lines-order-execution-deltas-v1'
        readonly sha256: string
        readonly records: number
      }
      readonly sourceAndStrategyVerification?: 'configured' | 'embedded'
    },
  ) => {
    const { selected, backtest, prepared, authorityGeneration, brokerConfig } = reportConfig(policy)
    const comparisonInput = backtestComparisonInput(prepared.input)
    const { runId } = prepared
    const brokerCheckpoint =
      customCheckpoint ??
      Result.getOrThrow(
        makeReplayBrokerCheckpoint(
          brokerConfig,
          {
            schemaVersion: 'bayn.simulated-broker-state.v7',
            createdAt: interval.startAt,
            runId,
            accountId: 'replay-' + runId,
            ledger: Result.getOrThrow(createReplayLedger(backtest.openingCashMicros)),
            orders: [],
            fills: [],
            fees: [],
            sessionCloses: prepared.reportingWindows.map(({ date }) => ({
              sessionDate: date,
              equityMicros: backtest.openingCashMicros,
              valuationQualified: true,
            })),
          },
          interval.endAt,
        ),
      )
    const inferenceCalls = overrides?.inferenceCalls ?? []
    const retained = prepared.input.inference.mode === 'retained-responses'
    return {
      schemaVersion: 'bayn.backtest-report.v11',
      evidenceMode: 'simulated-production-execution',
      completion: 'COMPLETE',
      issues: [],
      comparisonInput,
      comparisonInputHash: hash(comparisonInput),
      sourceReceiptHash,
      replayReplicate: backtest.replicate,
      runId,
      build: {
        ...backtest.build,
        declaredImageDigest: backtest.build.imageDigest,
        imageDigestVerification: 'unverified-input',
        executableStrategy: selected.strategyBinding.strategy,
        sourceAndStrategyVerification: overrides?.sourceAndStrategyVerification ?? 'configured',
      },
      brokerState: brokerCheckpoint.state,
      brokerCheckpoint,
      jevInstructions: { document: jevInstructions, contentHash: jevInstructionsHash },
      batches: overrides?.batches ?? [],
      authorityGenerations: overrides?.authorityGenerations ?? [authorityGeneration],
      decisions: overrides?.decisions ?? [],
      closingDecisions: overrides?.closingDecisions ?? [],
      protectionIntents: overrides?.protectionIntents ?? [],
      mutations: overrides?.mutations ?? [],
      decisionAdmissions: overrides?.decisionAdmissions ?? [],
      ...(overrides?.freshAnchorEvidence !== undefined
        ? { freshAnchorEvidence: overrides.freshAnchorEvidence }
        : policy === Candidate && candidateFreshAnchorControl !== undefined
          ? {
              freshAnchorEvidence: {
                schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
                accountId: `replay-${runId}`,
                fills: [],
                orders: [],
                protectionCancels: [],
                reconciliations: [],
              },
            }
          : {}),
      ...(overrides?.executableSha256 === undefined ? {} : { executableSha256: overrides.executableSha256 }),
      ...(overrides?.passLog === undefined ? {} : { passLog: overrides.passLog }),
      inference: {
        definition: prepared.input.inference,
        calls: inferenceCalls,
        providerDispatchCount: retained ? 0 : inferenceCalls.length,
        retainedCallCount: retained ? inferenceCalls.length : 0,
      },
      sessions: prepared.reportingWindows.map(({ date }) => ({
        sessionDate: date,
        completion: 'COMPLETE',
        issues: [],
      })),
    }
  }
  const retainReport = (body: ReturnType<typeof report>) => retain(JSON.stringify({ ...body, reportHash: hash(body) }))
  const evidenceFor = (policy: (typeof policies)[number]) => ({
    reportFileHash: retainReport(report(policy)),
    costs: {
      allocationRuleHash: hash(costAttributionRule),
      asOf,
      inferenceCalls: [] as readonly ReplayInferenceCall[],
      inferenceTariff: inferenceRateCard,
      sessions: sessions.map(({ sessionDate }) => ({
        schemaVersion: 'bayn.operating-cost-evidence.v1',
        accountBindingHash: arms[policy].accountBindingHash,
        sessionDate,
        asOf,
        currency: 'USD',
        trading: null,
        coverage: Object.values(OperatingCostCategory).map((category) => ({
          category,
          status: OperatingCostCoverage.Complete,
          sourceHash: coverageSource as string | null,
        })),
        consumption: [consumption],
        prepaidFunding: [],
      })),
    },
  })
  const payload = {
    schemaVersion: 'bayn.jev-sizing-research-evidence.v1',
    registration: {
      schemaVersion: 'bayn.jev-sizing-research-registration.v1',
      registeredAt: '2026-09-03T20:00:00.000Z',
      attemptIndex: 1,
      calendar,
      sizeOnlyEntrySizingControl,
      ...(candidateFreshAnchorControl === undefined ? {} : { candidateFreshAnchorControl }),
      scenario: {
        marketSources: original.source.marketSources,
        usesEquityExecutionTape: executionTape !== undefined,
        assumptions,
        cadence,
        fractionalTrading,
        inferenceMode: 'measured-providers',
        maximumCalls: template.inference.maximumCalls,
        jevInstructionsHash,
      },
      opening: { ...original.plan.candidate, build: physical.build },
      policies: arms,
      costAllocationPlans: [{ ...expenseScope, basisSourceHash: allocationBasis, weights }],
      statisticalPlan: {
        method: 'CONDITIONAL_HOEFFDING_V1',
        meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS',
        supports: policies.map((policy) => ({
          policy,
          lowerMicros: `-${supportBoundMicros}`,
          upperMicros: supportBoundMicros,
          sourceHash: supportHash,
          assumption: 'Synthetic test support, fixed before observation.',
        })),
      },
    },
    asOf,
    sourceReceiptHash,
    openingFileHash,
    evidence: {
      [Candidate]: evidenceFor(Candidate),
      [Incumbent]: evidenceFor(Incumbent),
      [SizeOnly]: evidenceFor(SizeOnly),
    },
  }
  return { payload, artifacts, report, reportConfig, retainReport, arm, rawCalendar, original, asOf }
}

test('the compiled native CLI assesses three registered Jev identities with full costs and one confidence family', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile
  const executionTape = equityExecutionTapeFixture(
    interval,
    symbols.map((symbol) => ({
      kind: 'quote',
      symbol,
      at: interval.startAt,
      bid: 100,
      ask: 100.01,
      bidSize: 100,
      askSize: 200,
    })),
  )
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )
  const { payload, artifacts } = fixture({ ...executionTape, tape })
  const directory = await mkdtemp(join(tmpdir(), 'bayn-sizing-assessment-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    await copyFile(await getSharedAssessmentCliPath(), join(directory, 'assessment.mjs'))
    const packetPath = join(directory, 'packet.json')
    const packet = JSON.stringify({
      payload,
      artifacts: [...artifacts.keys()].map((sha256) => ({ sha256, path: sha256 })),
    })
    for (const [digest, bytes] of artifacts)
      await writeFile(join(directory, digest), bytes, { flag: 'wx', mode: 0o600 })
    await writeFile(packetPath, packet, { flag: 'wx', mode: 0o600 })
    const registrationHash = hash(payload.registration)
    const command = [
      'node',
      join(directory, 'assessment.mjs'),
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      registrationHash,
      '--packet-sha256',
      sha256(packet),
    ]
    const invoke = (packetHash = sha256(packet)) =>
      Bun.spawnSync([...command.slice(0, -1), packetHash], { env: { PATH: process.env['PATH'], HOME: directory } })
    const result = invoke()
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    const report = JSON.parse(result.stdout.toString())
    expect(report).toMatchObject({
      scope: 'RESEARCH_ONLY',
      qualification: 'NOT_ASSESSED',
      registrationHash,
      openingRiskHash: payload.openingFileHash,
      confidence: {
        alpha: { numerator: '1', denominator: '120' },
        profit: { count: '2', sumMicros: '-2000000' },
        paired: [
          { control: Incumbent, sumMicros: '2000000' },
          { control: SizeOnly, sumMicros: '4000000' },
        ],
      },
    })
    expect(report.policies.map((p: { protocolHash: string }) => p.protocolHash)).toEqual(
      policies.map((policy) => payload.registration.policies[policy].strategyBinding.protocolHash),
    )
    expect(
      report.policies.every(
        (p: { executionAttestation: { status: string } }) =>
          p.executionAttestation.status === 'UNATTESTED_OFFLINE_REPORT',
      ),
    ).toBe(true)
    const observationPath = join(directory, 'observations.json')
    const container = (id: string) => ({ containerId: hash(id), imagePlatform: ReplayImagePlatform.Amd64 })
    const observation = JSON.stringify({
      schemaVersion: 'bayn.sizing-replay-observation.v1',
      containers: {
        [Candidate]: container('candidate'),
        [Incumbent]: container('incumbent'),
        [SizeOnly]: container('incumbent'),
      },
    })
    await writeFile(observationPath, observation)
    const observe = (
      observationHash: string,
      socket = join(directory, 'missing.sock'),
      env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: directory },
    ) =>
      Bun.spawnSync(
        [
          ...command,
          '--observe-replay',
          observationPath,
          '--observation-sha256',
          observationHash,
          '--docker-socket',
          socket,
        ],
        { env },
      )
    const corruptObservation = observe(hash('other observation bytes'))
    expect(corruptObservation.exitCode).not.toBe(0)
    expect(corruptObservation.stderr.toString()).toContain(
      'Sizing replay observation input differs from its pinned digest',
    )
    const duplicatedContainer = observe(sha256(observation))
    expect(duplicatedContainer.exitCode).not.toBe(0)
    expect(duplicatedContainer.stderr.toString()).toContain(
      'requires a distinct stopped container for each registered arm',
    )
    const distinct = JSON.stringify({
      schemaVersion: 'bayn.sizing-replay-observation.v1',
      containers: {
        [Candidate]: container('candidate'),
        [Incumbent]: container('incumbent'),
        [SizeOnly]: container('timed'),
      },
    })
    await writeFile(observationPath, distinct)
    const unavailableObserver = observe(sha256(distinct))
    expect(unavailableObserver.exitCode).not.toBe(0)
    expect(unavailableObserver.stderr.toString()).toContain('Trusted sizing replay socket is unavailable')
    expect(unavailableObserver.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    const socket = join(directory, 'docker.sock')
    const docker = join(directory, 'docker')
    await writeFile(
      docker,
      '#!/bin/sh\n[ "$DOCKER_TLS$DOCKER_TLS_VERIFY$DOCKER_CERT_PATH" = "" ] || exit 1\nprintf "[]\\n"\n',
    )
    await chmod(docker, 0o700)
    const server = createServer()
    try {
      const listening = once(server, 'listening')
      server.listen(socket)
      await listening
      const local = observe(sha256(distinct), socket, {
        PATH: `${directory}:${process.env['PATH']}`,
        HOME: directory,
        DOCKER_TLS: '1',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: directory,
      })
      expect(local.exitCode).not.toBe(0)
      expect(local.stderr.toString()).toContain('Replay container inspection is ambiguous')
    } finally {
      server.close()
    }
    await writeFile(packetPath, packet + '\n')
    const rejected = invoke()
    expect(rejected.exitCode).not.toBe(0)
    expect(rejected.stderr.toString()).toContain('System evidence packet differs from its pinned digest')
    const withoutTape = JSON.stringify({
      payload,
      artifacts: [...artifacts.keys()]
        .filter((digest) => digest !== tape.hash)
        .map((sha256) => ({ sha256, path: sha256 })),
    })
    await writeFile(packetPath, withoutTape)
    const missingTape = invoke(sha256(withoutTape))
    expect(missingTape.exitCode).not.toBe(0)
    expect(missingTape.stderr.toString()).toContain(`Missing verified sizing research artifact ${tape.hash}`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test('timed size-only preserves the incumbent build and protocol and retains a separate cost identity', () => {
  const { payload, artifacts, arm } = fixture()
  const replaceSizeOnly = (replacement: ReturnType<typeof arm>, message: string) => {
    const registration = {
      ...payload.registration,
      policies: { ...payload.registration.policies, [SizeOnly]: replacement },
    }
    expect(assessSizingResearch({ ...payload, registration }, hash(registration), artifacts)).toMatchObject({
      failure: { message: expect.stringContaining(message) },
    })
  }
  const size = payload.registration.policies[SizeOnly]
  const incumbent = payload.registration.policies[Incumbent]
  const changedCaps = arm({ ...defaultJevProtocolDocument, maximumSymbolWeight: 0.15 })
  const changedRule = arm({ ...defaultJevProtocolDocument, maximumDecisionLagMs: 58_000 })
  for (const substitution of [
    { ...size, strategyBinding: changedCaps.strategyBinding },
    { ...size, strategyBinding: changedRule.strategyBinding },
    { ...size, build: { ...size.build, imageDigest: 'sha256:' + hash('different size-only build') } },
    {
      ...size,
      strategyBinding: Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.EntryAblation,
          parameters: makeEntryAblationPolicy(defaultJevProtocolDocument),
        }),
      ),
    },
  ]) {
    replaceSizeOnly(substitution, 'exact incumbent Jev build, protocol and tariff')
  }
  replaceSizeOnly({ ...size, accountBindingHash: incumbent.accountBindingHash }, 'distinct cost scopes')
  expect(Result.isFailure(validateProspectiveSystemRegistration(payload.registration))).toBe(true)
})

test('only the size-only run can use its exact frozen in-session schedule', () => {
  const { payload, artifacts, report, retainReport } = fixture()
  const registration = payload.registration
  const frozen = registration.sizeOnlyEntrySizingControl
  const accepted = Result.getOrThrow(assessSizingResearch(payload, hash(registration), artifacts))
  const rows = accepted.policies
  expect(rows.find((row) => row.policy === Incumbent)?.protocolHash).toEqual(
    rows.find((row) => row.policy === SizeOnly)?.protocolHash,
  )
  expect(report(Incumbent).runId).not.toEqual(report(SizeOnly).runId)

  for (const changedSchedule of [
    { ...frozen, timeZone: 'UTC' },
    { ...frozen, sessions: frozen.sessions.slice(1) },
    { ...frozen, sessions: frozen.sessions.map((rule) => ({ ...rule, effectiveFromLocalTime: '02:00:00.000' })) },
  ]) {
    const changedRegistration = { ...registration, sizeOnlyEntrySizingControl: changedSchedule }
    expect(
      assessSizingResearch({ ...payload, registration: changedRegistration }, hash(changedRegistration), artifacts),
    ).toMatchObject({ failure: { message: expect.stringContaining('interior cutoff') } })
  }

  for (const [policy, schedule] of [
    [SizeOnly, undefined],
    [SizeOnly, { ...frozen, sessions: frozen.sessions.map((rule) => ({ ...rule, scalePpm: 810_000 })) }],
    [Incumbent, frozen],
    [Candidate, frozen],
  ] as const) {
    const nativeReport = report(policy)
    const { entrySizingControl: _prior, ...input } = nativeReport.comparisonInput
    const comparisonInput = { ...input, ...(schedule === undefined ? {} : { entrySizingControl: schedule }) }
    const reportFileHash = retainReport({
      ...nativeReport,
      comparisonInput,
      comparisonInputHash: hash(comparisonInput),
    })
    expect(
      assessSizingResearch(
        { ...payload, evidence: { ...payload.evidence, [policy]: { ...payload.evidence[policy], reportFileHash } } },
        hash(registration),
        artifacts,
      ),
    ).toMatchObject({ failure: { message: expect.stringContaining('exact preregistered timed sizing schedule') } })
  }
})

test('resealing evidence cannot substitute a preregistered policy, run, source cut or physical risk', () => {
  const { payload, artifacts, report, retainReport, arm } = fixture()
  const registrationHash = hash(payload.registration)
  const registration = {
    ...payload.registration,
    policies: {
      ...payload.registration.policies,
      [SizeOnly]: arm({ ...defaultJevProtocolDocument, maximumSymbolWeight: 0.1 }),
    },
  }
  expect(assessSizingResearch({ ...payload, registration }, registrationHash, artifacts)).toMatchObject({
    failure: { message: expect.stringContaining('pinned preregistration') },
  })
  const reject = (reportFileHash: string, message: string) =>
    expect(
      assessSizingResearch(
        {
          ...payload,
          evidence: { ...payload.evidence, [SizeOnly]: { ...payload.evidence[SizeOnly], reportFileHash } },
        },
        registrationHash,
        artifacts,
      ),
    ).toMatchObject({ failure: { message: expect.stringContaining(message) } })
  reject(payload.evidence[Candidate].reportFileHash, 'reused a registered replay identity')
  const native = report(SizeOnly)
  reject(retainReport({ ...native, sessions: [...native.sessions].reverse() }), 'native run, build or session windows')
  const { checkpointHash: _checkpointHash, ...checkpoint } = native.brokerCheckpoint
  const differentConfiguration = { ...checkpoint, configurationHash: hash('different broker configuration') }
  reject(
    retainReport({
      ...native,
      brokerCheckpoint: { ...differentConfiguration, checkpointHash: hash(differentConfiguration) },
    }),
    'Broker checkpoint validation failed',
  )
  const opening = native.comparisonInput.retainedOpeningRisk
  if (opening === undefined) throw new Error('Missing fixture opening risk')
  for (const comparisonInput of [
    { ...native.comparisonInput, fractionalTrading: !native.comparisonInput.fractionalTrading },
    {
      ...native.comparisonInput,
      source: { ...native.comparisonInput.source, dataSha256: hash('another acquisition') },
    },
    {
      ...native.comparisonInput,
      retainedOpeningRisk: {
        ...opening,
        peakEquityMicros: native.comparisonInput.openingCashMicros,
      },
    },
  ]) {
    const { checkpointHash: _oldHash, ...checkpoint } = {
      ...native.brokerCheckpoint,
      sourceManifestHash: hash(comparisonInput.source),
    }
    reject(
      retainReport({
        ...native,
        brokerCheckpoint: { ...checkpoint, checkpointHash: hash(checkpoint) },
        comparisonInput,
        comparisonInputHash: hash(comparisonInput),
      }),
      'same registered cuts',
    )
  }
})

test('a late plan, incomplete costs and out-of-support results cannot produce research confidence', () => {
  const { payload, artifacts } = fixture()
  const evaluate = (input: typeof payload) => assessSizingResearch(input, hash(input.registration), artifacts)
  const late = { ...payload, registration: { ...payload.registration, registeredAt: '2026-09-04T13:30:00.000Z' } }
  expect(evaluate(late)).toMatchObject({
    failure: { message: expect.stringContaining('sealed before its first open') },
  })
  const size = payload.evidence[SizeOnly]
  const missing = {
    ...payload,
    evidence: {
      ...payload.evidence,
      [SizeOnly]: {
        ...size,
        costs: {
          ...size.costs,
          sessions: size.costs.sessions.map((session) => ({
            ...session,
            coverage: session.coverage.map((coverage) =>
              coverage.category === OperatingCostCategory.Infrastructure
                ? { ...coverage, status: OperatingCostCoverage.Unknown, sourceHash: null }
                : coverage,
            ),
          })),
        },
      },
    },
  }
  expect(Result.getOrThrow(evaluate(missing)).confidence).toBeNull()
  const plan = payload.registration.statisticalPlan
  const supports = plan.supports.map((support) =>
    support.policy === SizeOnly ? { ...support, lowerMicros: '-2000000' } : support,
  )
  expect(
    evaluate({
      ...payload,
      registration: { ...payload.registration, statisticalPlan: { ...plan, supports } },
    }),
  ).toMatchObject({ failure: { message: 'STATISTICAL_SUPPORT_VIOLATED:SIZE_ONLY_JEV' } })
})

const buildNativeJevBracketExecution = async (
  setup: ReturnType<typeof fixture>,
  policy: SizingPolicy,
  tape: EquityExecutionTape,
  profitTapeIndex: number,
  options: {
    readonly omitEntrySizingControl?: boolean
    readonly entryContinuationTapeIndices?: readonly number[]
  } = {},
) => {
  const { selected, backtest, prepared, authorityGeneration, brokerConfig } = setup.reportConfig(policy)
  if (selected.strategyBinding.engine !== ResearchStrategyEngine.Jev || prepared.openingRisk === undefined)
    throw new Error('Expected a Jev arm with opening risk')
  const protocol = selected.strategyBinding.parameters
  const accountId = prepared.identity.accountId
  const authorityGenerationHash = authorityGeneration.generationHash
  const firstDay = setup.rawCalendar[0]
  if (firstDay === undefined) throw new Error('Missing first session day in calendar fixture')
  const dayCalendar = Result.getOrThrow(
    normalizeMarketCalendarResult([firstDay], { start: firstDay.date, end: firstDay.date }),
  )
  const observedAt = '2026-09-04T14:30:02.000Z'
  const { query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocol, dayCalendar)
  const rawMarket = withObservedEntryBars(
    makeIntradayMomentumTestSnapshot(protocol, query, { AAPL: 0.02, AMZN: 0.01 }),
    protocol,
  )
  const simulatedSource = {
    runId: prepared.runId,
    sourceManifestHash: hash(backtest.source),
    deliveryModel: backtest.source.deliveryModel,
    marketSources: backtest.source.marketSources,
  }
  const makeSimulatedSnapshot = (snapshotQuery: IntradaySnapshotQuery) => {
    const built = streamingFixtureFromRaw(rawMarket, snapshotQuery)
    const baseCursor = Result.getOrThrow(
      createHistoricalMarketCursor(prepared.runId, backtest.source.marketSources, undefined, simulatedSource),
    )
    const cursor = {
      ...baseCursor,
      projection: {
        ...built.cut.projection,
        epoch: `historical-${prepared.runId}`,
        availabilityMode: 'simulated' as const,
      },
      processedRecords: built.cut.consumerSequence,
    }
    return Result.getOrThrow(constructSimulatedSnapshot(cursor, simulatedSource, built.query))
  }
  const decisionSnapshot = makeSimulatedSnapshot(query)
  const material = {
    account: {
      schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
      cryptoFeeTier: null,
      accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: backtest.openingCashMicros,
      equityMicros: backtest.openingCashMicros,
      buyingPowerMicros: backtest.openingCashMicros,
      observedAt,
    },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    accountingHash: hash({ accounting: prepared.runId, at: observedAt }),
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(material))
  const brokerState = {
    ...material,
    unknownOrderCount: 0,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: hash({ reconciliation: prepared.runId, at: observedAt }),
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      contentHash: hash(material),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState }))
  const draft = nativeJevCycleDraft(protocol, decisionSnapshot.manifest.calendar, accountId, hash({ cycle: policy }))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash,
      protocol,
      portfolio,
      snapshot: decisionSnapshot,
    }),
  )
  const decidedAt = new Date(Date.parse(observedAt) + 100).toISOString()
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: observation.payload,
      expiresAt: new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString(),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const batchResult = nativeJevBatchResult(batchPlan, decidedAt, (symbol) => symbol === 'AAPL', 0.9)
  const inferenceCalls: ReplayInferenceCall[] = []
  for (const candidate of batchResult.candidates) {
    if (candidate.status !== JevCandidateResultStatus.Resolved) continue
    const planned = batchPlan.candidates.find(
      (entry) => entry.status === JevCandidatePlanStatus.Requested && entry.symbol === candidate.symbol,
    )
    if (planned === undefined || planned.status !== JevCandidatePlanStatus.Requested) continue
    if (candidate.receipt === null || candidate.receipt.outcome.status !== 'COMPLETED') continue
    const { handoff, jev } = candidate.receipt.outcome.completion
    if (handoff.disposition.status !== 'SOURCE_INFEASIBLE' && handoff.disposition.status !== 'VISUAL_FAILED') {
      const chart = Result.getOrThrow(makeNativeChartEvidence(planned.request.request.chartSource))
      const rawChartRequest = Result.getOrThrow(
        makeInitialChartStageRequest({
          chart,
          protocol: planned.request.request.protocol,
          funding: planned.request.request.funding,
        }),
      )
      const chartRequest = Result.getOrThrow(prepareJevRequest(rawChartRequest.request))
      inferenceCalls.push(
        Schema.decodeUnknownSync(
          ReplayInferenceCallSchema,
          strictParseOptions,
        )({
          schemaVersion: 'bayn.replay-inference-call.v4',
          stage: 'CHART',
          budgetMs: 10_000,
          request: chartRequest.request,
          requestHash: chartRequest.requestHash,
          simulatedStartedAt: decidedAt,
          providerStartedAt: decidedAt,
          providerCompletedAt: decidedAt,
          outcome: {
            status: 'RECEIVED',
            inference:
              'visual' in handoff.disposition
                ? handoff.disposition.visual
                : (() => {
                    throw new Error('Expected visual stage')
                  })(),
          },
        }),
      )
    }
    if (handoff.disposition.status === 'READY' && jev.status === 'RECEIVED') {
      const jevRequest = Result.getOrThrow(prepareJevRequest(handoff.disposition.jevRequest))
      inferenceCalls.push({
        schemaVersion: 'bayn.replay-inference-call.v4',
        stage: 'JEV',
        budgetMs: 10_000,
        request: jevRequest.request,
        requestHash: jevRequest.requestHash,
        simulatedStartedAt: decidedAt,
        providerStartedAt: decidedAt,
        providerCompletedAt: decidedAt,
        outcome: { status: 'RECEIVED', inference: jev.inference },
      })
    }
  }
  const decisionTarget = Result.getOrThrow(
    decideJevEntry({ observation: observation.payload, batchPlan, batchResult, decidedAt }),
  )
  const { candidateEvidencePolicy: _candidates, candidateSymbols: _symbols, ...baseQuery } = query
  const pricingSnapshot = makeSimulatedSnapshot({
    ...baseQuery,
    observedAt: decisionTarget.decidedAt,
    symbols: decisionTarget.selectedSymbols,
    purpose: IntradaySnapshotPurpose.EntryPricing,
  })
  const compiled = Result.getOrThrow(compileJevEntry(decisionTarget, decisionSnapshot, pricingSnapshot))
  const cycle = { ...makeInitialCycle(draft, observedAt), state: CycleState.Active }
  const riskPolicy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox))
  const market = compiled.executionMarketData
  const prices = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate: decisionSnapshot.manifest.sessionDate,
    observedAt: market.observedAt,
    snapshotId: market.snapshotId,
    snapshotContentHash: market.contentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: compiled.priceMicros,
    bidPriceMicros: compiled.bidPriceMicros,
    askPriceMicros: compiled.askPriceMicros,
  }
  const plannerControl = options.omitEntrySizingControl ? undefined : backtest.entrySizingControl
  const plannerInput: QuoteBoundTargetPlannerInput = {
    ...(plannerControl === undefined ? {} : { entrySizingControl: plannerControl }),
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: 'jev',
    cycleId: cycle.identity.cycleId,
    decisionHash: hash(decisionTarget),
    policyHash: hash(riskPolicy),
    accountId,
    signalDate: decisionSnapshot.manifest.sessionDate,
    targetWeights: compiled.planningTargetWeights,
    referencePrices: { ...prices, contentHash: hash(prices) },
    brokerState,
    precision: { ...protocol.executionModel.precision, quantityIncrementAtoms: '1' },
    allocationCapitalMicros: backtest.openingCashMicros,
    executionTerms: {
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(decisionTarget.selectedSymbols[0] ?? 'AAPL')),
      priceReference: 'verified-adverse-quote-boundary' as const,
      snapshotId: market.snapshotId,
      snapshotContentHash: market.contentHash,
      maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
      maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
    },
    maximumInputAgeMs: riskPolicy.maxMarketDataAgeMs,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
    observedAt: decidedAt,
  }
  const targetPlan = Result.getOrThrow(planTargets(plannerInput))
  const executionSession = Result.getOrThrow(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: decisionSnapshot.manifest.sessionDate,
      planningBrokerState: {
        observedAt: brokerState.account.observedAt,
        contentHash: brokerState.reconciliation.observedHash,
      },
      calendar: decisionSnapshot.manifest.calendar,
      executionModel: protocol.executionModel,
    }),
  )
  const riskContext = {
    authority: {
      schemaVersion: 'bayn.paper-authority.v1' as const,
      generationHash: authorityGenerationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: decidedAt,
    },
    authorityObservedAt: decidedAt,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: backtest.openingCashMicros,
    peakEquityMicros: prepared.openingRisk.peakEquityMicros,
  }
  const riskInputs = targetPlan.intentTargets.map((target) => {
    const planned = targetPlan.targets.find((item) => item.symbol === target.symbol)
    if (planned === undefined) throw new Error('Missing planned target')
    const pricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        ...target,
        quantityAtoms: BigInt(target.quantityAtoms),
        referencePriceMicros: BigInt(planned.referencePriceMicros),
        limitSlippageBps: 0n,
      }),
    )
    const state = Schema.decodeUnknownSync(StateSchema)({
      schemaVersion: 'bayn.paper-risk-state.v2',
      brokerMode: BrokerMode.Execution,
      ...brokerState,
      ...riskContext,
      marketDataSymbol: target.symbol,
      marketDataHash: market.contentHash,
      executionMarketDataHash: market.contentHash,
      referencePriceMicros: planned.referencePriceMicros,
      expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
      marketDataObservedAt: market.observedAt,
      entryQuote: compiled.entryQuotes[target.symbol],
      executionSession,
      reservedBuyingPowerMicros: '0',
      evaluatedAt: decidedAt,
    })
    return {
      symbol: target.symbol,
      notionalLimitMicros: pricing.notionalLimitMicros.toString(),
      limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
      state,
    }
  })

  const decisionDocument = await Effect.runPromise(
    constructExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: decisionSnapshot.manifest.snapshotId,
        contentHash: decisionSnapshot.manifest.contentHash,
        finalizedAt: decisionSnapshot.manifest.observedAt,
      },
      compiledDecision: decisionTarget,
      ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
      ...(compiled.executionMarketDataRows === undefined
        ? {}
        : { executionMarketDataRows: compiled.executionMarketDataRows }),
      executionMarketData: market,
      plannerInput,
      targetPlan,
      policy: riskPolicy,
      riskInputs,
      authorityGenerationHash,
      executionSession,
      riskContext,
    }),
  )

  const targetIntent = decisionDocument.targetPlan.intentTargets[0]
  const deltaRisk = decisionDocument.deltaRisk[0]
  if (targetIntent === undefined || deltaRisk === undefined) throw new Error('Expected one funded native Jev entry')
  const baseIntent = Result.getOrThrow(
    makeExecutionIntentFromDecodedPlan(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...targetIntent,
        notionalLimitMicros: deltaRisk.notionalLimitMicros,
        limitPriceMicros: deltaRisk.limitPriceMicros,
        ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
      },
      authorityGenerationHash,
    ),
  )
  const submitIntent: Intent = {
    ...baseIntent,
    riskDecisionId: deltaRisk.evaluation.decision.decisionId,
    state: IntentState.IoStarted,
  }
  const requestHash = hash(Result.getOrThrow(orderRequestBody(submitIntent)))
  const mutationId = Result.getOrThrow(mutationIdResult(submitIntent.intentId, MutationOperation.Submit))
  const submitMs = Date.parse(decidedAt) + 50
  const startedAt = new Date(submitMs).toISOString()
  const startedEvent = Result.getOrThrow(
    makeEventResult('begin-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 1,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitStarted,
      requestHash,
      consistencyDelayMs: 5_000,
      occurredAt: startedAt,
    }),
  )
  const admissionMaterial = {
    eventId: startedEvent.eventId,
    decisionId: decisionDocument.contentHash,
    observedAt: startedAt,
  }
  const decisionAdmission = { ...admissionMaterial, sourceHash: hash(admissionMaterial) }

  const openMs = Date.parse(backtest.interval.startAt)
  const runResult = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      yield* TestClock.setTime(submitMs)
      const pending = yield* broker.mutation.submit(submitIntent).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(brokerConfig.assumptions.latencyMs)
      const submitReceipt = yield* Fiber.join(pending)
      for (const index of [...(options.entryContinuationTapeIndices ?? []), profitTapeIndex]) {
        const entry = tape.entry(index)
        if (entry === undefined) throw new Error('Missing bracket execution tape entry')
        yield* TestClock.setTime(entry.atMs)
        yield* broker.observeEquityExecution(index)
      }
      for (const window of prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return { checkpoint: yield* broker.checkpoint, submitReceipt }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  const acceptedEvent = Result.getOrThrow(
    makeEventResult('record-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash,
      consistencyDelayMs: 5_000,
      brokerOrderId: runResult.submitReceipt.order.brokerOrderId,
      requestId: runResult.submitReceipt.evidence.requestId,
      responseStatus: runResult.submitReceipt.evidence.status,
      responseContentHash: runResult.submitReceipt.evidence.contentHash,
      ...(runResult.submitReceipt.evidence.routing === undefined
        ? {}
        : { routing: runResult.submitReceipt.evidence.routing }),
      occurredAt: runResult.submitReceipt.evidence.observedAt,
    }),
  )
  const strategyDecisionHash = decisionDocument.bindings.strategyDecisionHash
  const mutations = [
    { authorityGenerationHash, strategyDecisionHash, event: startedEvent },
    { authorityGenerationHash, strategyDecisionHash, event: acceptedEvent },
  ]
  return {
    checkpoint: runResult.checkpoint,
    authorityGeneration,
    batch: { plan: batchPlan, result: batchResult },
    inferenceCalls,
    decisionDocument,
    mutations,
    decisionAdmissions: [decisionAdmission],
    submitIntent,
    brokerConfig,
  }
}

test('standalone broker fills without native Jev decision authority fail closed, even with unrelated batches', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const openMs = Date.parse(interval.startAt)
  const at = (offsetMs: number) => new Date(openMs + offsetMs).toISOString()
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: at(0),
      bid: symbol === 'AAPL' ? 99 : 100,
      ask: symbol === 'AAPL' ? 99.05 : 100.01,
      bidSize: 100,
      askSize: 10,
    })),
    { kind: 'quote', symbol: 'AAPL', at: at(50), bid: 99.99, ask: 100, bidSize: 100, askSize: 10 },
    { kind: 'quote', symbol: 'AAPL', at: at(300), bid: 100.2, ask: 100.25, bidSize: 100, askSize: 10 },
    {
      kind: 'quote',
      symbol: 'AAPL',
      at: '2026-09-04T14:30:02.200Z',
      bid: 101.95,
      ask: 101.98,
      bidSize: 1000,
      askSize: 1000,
    },
    {
      kind: 'quote',
      symbol: 'AAPL',
      at: '2026-09-04T14:30:02.600Z',
      bid: 115,
      ask: 115.05,
      bidSize: 1000,
      askSize: 1000,
    },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )
  const setup = fixture({ ...executionTape, tape }, '5000000000', '09:30:01.000')
  const { payload, artifacts, report, reportConfig, retainReport } = setup
  const { prepared, brokerConfig } = reportConfig(SizeOnly)
  const makeStandaloneIntent = (overrides: Partial<Intent>): Intent => ({
    schemaVersion: 'bayn.execution-intent.v5',
    intentId: hash({ intent: overrides.clientOrderId }),
    riskDecisionId: hash({ risk: overrides.clientOrderId }),
    authorityGenerationHash: hash('sizing authority'),
    cycleId: hash({ cycle: overrides.clientOrderId }),
    decisionHash: hash({ decision: overrides.clientOrderId }),
    policyHash: hash('sizing policy'),
    strategyName: 'jev',
    accountId: `replay-${prepared.runId}`,
    clientOrderId: 'sizing-buy-1',
    symbol: 'AAPL',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '5000000000',
    limitPriceMicros: '101000000',
    notionalLimitMicros: '505000000',
    state: IntentState.IoStarted,
    createdAt: at(0),
    ...overrides,
  })
  const standaloneCheckpoint = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      const submit = (order: Intent) =>
        Effect.gen(function* () {
          const pending = yield* broker.mutation.submit(order).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(brokerConfig.assumptions.latencyMs)
          return yield* Fiber.join(pending)
        })
      yield* submit(makeStandaloneIntent({ clientOrderId: 'sizing-buy-1' }))
      yield* TestClock.setTime(openMs + 300)
      yield* submit(
        makeStandaloneIntent({
          clientOrderId: 'sizing-sell-1',
          side: OrderSide.Sell,
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
          createdAt: at(300),
        }),
      )
      for (const window of prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return yield* broker.checkpoint
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  expect(standaloneCheckpoint.state.ledger.fills).toHaveLength(2)

  const registrationHash = hash(payload.registration)
  const assessAsync = (...args: Parameters<typeof assess<never>>) => Effect.runPromise(Effect.result(assess(...args)))

  // Counterexample 1: exact prior exploit (standalone submit fills with empty batches and decisions).
  const emptyBatchExploit = {
    ...payload,
    evidence: {
      ...payload.evidence,
      [SizeOnly]: {
        ...payload.evidence[SizeOnly],
        reportFileHash: retainReport(report(SizeOnly, standaloneCheckpoint)),
      },
    },
  }
  expect(await assessAsync(emptyBatchExploit, registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('broker order lacks a verified native Jev decision or protection intent'),
    },
  })

  // Counterexample 2: adding an unrelated valid non-empty Jev batch (report.batches.length > 0) still fails closed.
  const native = await buildNativeJevBracketExecution(setup, SizeOnly, tape, symbols.length + 3)
  const unrelatedBatchExploit = {
    ...payload,
    evidence: {
      ...payload.evidence,
      [SizeOnly]: {
        reportFileHash: retainReport(
          report(SizeOnly, standaloneCheckpoint, {
            batches: [native.batch],
            inferenceCalls: native.inferenceCalls,
          }),
        ),
        costs: { ...payload.evidence[SizeOnly].costs, inferenceCalls: native.inferenceCalls },
      },
    },
  }
  expect(await assessAsync(unrelatedBatchExploit, registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('broker order lacks a verified native Jev decision or protection intent'),
    },
  })

  // Compiled Node CLI also fails closed on the standalone exploit and never emits a report or confidence.
  const directory = await mkdtemp(join(tmpdir(), 'bayn-sizing-exploit-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    await copyFile(await getSharedAssessmentCliPath(), join(directory, 'assessment.mjs'))
    for (const [digest, bytes] of artifacts)
      await writeFile(join(directory, digest), bytes, { flag: 'wx', mode: 0o600 })
    const packetPath = join(directory, 'exploit.json')
    const packet = JSON.stringify({
      payload: emptyBatchExploit,
      artifacts: [...artifacts.keys()].map((sha256) => ({ sha256, path: sha256 })),
    })
    await writeFile(packetPath, packet, { flag: 'wx', mode: 0o600 })
    const cli = Bun.spawnSync(
      [
        'node',
        join(directory, 'assessment.mjs'),
        '--system-assess-sizing',
        packetPath,
        '--registration-sha256',
        registrationHash,
        '--packet-sha256',
        sha256(packet),
      ],
      { env: { PATH: process.env['PATH'], HOME: directory } },
    )
    expect(cli.exitCode).not.toBe(0)
    expect(cli.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(cli.stderr.toString()).toContain('broker order lacks a verified native Jev decision or protection intent')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)

test('size-only qualification preserves ledger order for a same-millisecond final partial and protective exit', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile
  const sharedFillAt = '2026-09-04T14:30:02.600Z'
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: interval.startAt,
      bid: symbol === 'AAPL' ? 99 : 100,
      ask: symbol === 'AAPL' ? 99.05 : 100.01,
      bidSize: 1000,
      askSize: 1000,
    })),
    {
      kind: 'quote',
      symbol: 'AAPL',
      at: '2026-09-04T14:30:02.200Z',
      bid: 101.95,
      ask: 101.98,
      bidSize: 1000,
      askSize: 10,
    },
    {
      kind: 'quote',
      symbol: 'AAPL',
      at: '2026-09-04T14:30:02.400Z',
      bid: 101.95,
      ask: 101.98,
      bidSize: 1000,
      askSize: 10,
    },
    { kind: 'quote', symbol: 'AAPL', at: sharedFillAt, bid: 101.95, ask: 101.98, bidSize: 1000, askSize: 1000 },
    { kind: 'quote', symbol: 'AAPL', at: sharedFillAt, bid: 115, ask: 115.05, bidSize: 1000, askSize: 1000 },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )
  const setup = fixture({ ...executionTape, tape }, '5000000000', '09:30:01.000')
  const { payload, artifacts, report, retainReport } = setup
  const nativeEntryOptions = { entryContinuationTapeIndices: [symbols.length + 1, symbols.length + 2] }
  const profitTapeIndex = symbols.length + 3
  const buildArm = async (policy: SizingPolicy) => {
    const native = await buildNativeJevBracketExecution(setup, policy, tape, profitTapeIndex, nativeEntryOptions)
    const fills = native.checkpoint.state.ledger.fills
    const lastEntry = fills.at(-2)
    const exit = fills.at(-1)
    expect(fills).toHaveLength(4)
    expect(lastEntry?.observedAt).toBe(sharedFillAt)
    expect(exit?.observedAt).toBe(sharedFillAt)
    expect(lastEntry?.side).toBe(AlpacaOrderSide.Buy)
    expect(exit?.side).toBe(AlpacaOrderSide.Sell)
    expect(lastEntry?.executionIndex ?? 0).toBeGreaterThan(exit?.executionIndex ?? 0)
    return {
      reportFileHash: retainReport(
        report(policy, native.checkpoint, {
          batches: [native.batch],
          inferenceCalls: native.inferenceCalls,
          authorityGenerations: [native.authorityGeneration],
          decisions: [native.decisionDocument],
          mutations: native.mutations,
          decisionAdmissions: native.decisionAdmissions,
        }),
      ),
      costs: { ...payload.evidence[policy].costs, inferenceCalls: native.inferenceCalls },
    }
  }
  const evidence = { ...payload.evidence, [Incumbent]: await buildArm(Incumbent), [SizeOnly]: await buildArm(SizeOnly) }
  const result = Result.getOrThrow(
    await Effect.runPromise(Effect.result(assess({ ...payload, evidence }, hash(payload.registration), artifacts))),
  )
  expect(result.policies.find((arm) => arm.policy === Incumbent)?.orderAuthority.verifiedFillCount).toBe(4)
  expect(result.policies.find((arm) => arm.policy === SizeOnly)?.orderAuthority.verifiedFillCount).toBe(4)
}, 20000)

test('size-only qualification enforces native Jev order authority, equity tape provenance and adversarial rejection through the CLI', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const openMs = Date.parse(interval.startAt)
  const at = (offsetMs: number) => new Date(openMs + offsetMs).toISOString()
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile
  const supersededAt = '2026-09-04T14:30:02.100Z'
  const entryArrivalAt = '2026-09-04T14:30:02.200Z'
  const profitExitAt = '2026-09-04T14:30:02.600Z'
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: at(0),
      bid: symbol === 'AAPL' ? 99 : 100,
      ask: symbol === 'AAPL' ? 99.05 : 100.01,
      bidSize: 1000,
      askSize: 1000,
    })),
    { kind: 'quote', symbol: 'AAPL', at: supersededAt, bid: 99, ask: 99.05, bidSize: 1000, askSize: 1000 },
    { kind: 'quote', symbol: 'AAPL', at: entryArrivalAt, bid: 101.95, ask: 101.98, bidSize: 1000, askSize: 1000 },
    { kind: 'quote', symbol: 'AAPL', at: profitExitAt, bid: 115, ask: 115.05, bidSize: 1000, askSize: 1000 },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )
  const setup = fixture({ ...executionTape, tape }, '5000000000', '09:30:01.000')
  const { payload, artifacts, report, retainReport } = setup
  const profitTapeIndex = symbols.length + 2

  // A timed sizing intervention and its unchanged Jev control produce actual simulated fills.
  const sizeOnlyNative = await buildNativeJevBracketExecution(setup, SizeOnly, tape, profitTapeIndex)
  const incumbentNative = await buildNativeJevBracketExecution(setup, Incumbent, tape, profitTapeIndex)
  expect(sizeOnlyNative.checkpoint.state.orders).toHaveLength(3)
  expect(sizeOnlyNative.checkpoint.state.ledger.fills).toHaveLength(2)
  expect(sizeOnlyNative.checkpoint.state.ledger.positions).toEqual([])
  expect(incumbentNative.submitIntent.quantityAtoms).toBe((56n * 1_000_000_000n).toString())
  expect(sizeOnlyNative.submitIntent.quantityAtoms).toBe((47n * 1_000_000_000n).toString())
  const legitimateCheckpoint = sizeOnlyNative.checkpoint
  const brokerConfig = sizeOnlyNative.brokerConfig
  const executionPnlMicros = (
    BigInt(legitimateCheckpoint.state.ledger.cashMicros) - BigInt(brokerConfig.openingCashMicros)
  ).toString()

  const buildArmEvidence = (
    policy: SizingPolicy,
    native: Awaited<ReturnType<typeof buildNativeJevBracketExecution>>,
    checkpoint = native.checkpoint,
    overrides: Parameters<typeof report>[2] = {},
  ) => {
    const calls = overrides?.inferenceCalls ?? native.inferenceCalls
    const reportBody = report(policy, checkpoint, {
      batches: [native.batch],
      inferenceCalls: calls,
      authorityGenerations: [native.authorityGeneration],
      decisions: [native.decisionDocument],
      closingDecisions: [],
      protectionIntents: [],
      mutations: native.mutations,
      decisionAdmissions: native.decisionAdmissions,
      ...overrides,
    })
    return {
      reportFileHash: retainReport(reportBody),
      costs: { ...payload.evidence[policy].costs, inferenceCalls: calls },
    }
  }
  const withSizeOnly = (checkpoint = legitimateCheckpoint, overrides: Parameters<typeof report>[2] = {}) => ({
    ...payload,
    evidence: {
      ...payload.evidence,
      [Incumbent]: buildArmEvidence(Incumbent, incumbentNative),
      [SizeOnly]: buildArmEvidence(SizeOnly, sizeOnlyNative, checkpoint, overrides),
    },
  })

  const resignConsistent = (
    checkpoint: ReplayBrokerCheckpoint,
    edit: (state: ReplayBrokerCheckpoint['state']) => ReplayBrokerCheckpoint['state'],
  ): ReplayBrokerCheckpoint => {
    const editedState = edit(checkpoint.state)
    let ledger = Result.getOrThrow(
      createReplayLedger<ReplayBrokerCheckpoint['state']['ledger']['fills'][number]>(brokerConfig.openingCashMicros),
    )
    const fills: ReplayBrokerCheckpoint['state']['fills'][number][] = []
    const fees: ReplayBrokerCheckpoint['state']['fees'][number][] = []
    const totals = new Map<string, { quantity: bigint; notional: bigint; lastAt: string }>()
    for (const fill of editedState.ledger.fills) {
      const order = editedState.orders.find((entry) => entry.order.brokerOrderId === fill.brokerOrderId)?.order
      if (order === undefined) throw new Error('Missing order in sizing test checkpoint')
      const prior = totals.get(fill.brokerOrderId) ?? { quantity: 0n, notional: 0n, lastAt: fill.observedAt }
      const next = Result.getOrThrow(
        applyReplayFill(
          ledger,
          fill,
          (BigInt(order.quantityAtoms) - prior.quantity).toString(),
          brokerConfig.protocol.executionModel,
          brokerConfig.assumptions.feeMultiplierPpm,
        ),
      )
      const fee = replayFeeActivity(
        editedState.accountId,
        fill,
        ledger.executionFeesMicros,
        next.executionFeesMicros,
        brokerConfig.assumptions.feeMultiplierPpm,
      )
      if (fee !== null) fees.push(fee as ReplayBrokerCheckpoint['state']['fees'][number])
      const quantity = prior.quantity + BigInt(fill.quantityAtoms)
      const notional = prior.notional + BigInt(fill.notionalMicros)
      fills.push({
        accountId: editedState.accountId,
        activityId: `fill::${String(fills.length).padStart(16, '0')}::${fill.brokerOrderId}::${fill.executionIndex}`,
        cumulativeQuantityAtoms: quantity.toString(),
        leavesQuantityAtoms: (BigInt(order.quantityAtoms) - quantity).toString(),
        priceAtoms: (BigInt(fill.priceMicros) * 1000n).toString(),
        quantityAtoms: fill.quantityAtoms,
        side: fill.side,
        symbol: fill.symbol,
        transactionTime: fill.observedAt,
        brokerOrderId: fill.brokerOrderId,
        type: quantity === BigInt(order.quantityAtoms) ? TradeActivityType.Fill : TradeActivityType.PartialFill,
        orderStatus: quantity === BigInt(order.quantityAtoms) ? OrderStatus.Filled : OrderStatus.PartiallyFilled,
      })
      totals.set(fill.brokerOrderId, { quantity, notional, lastAt: fill.observedAt })
      ledger = next
    }
    const orders = editedState.orders.map((entry) => {
      const total = totals.get(entry.order.brokerOrderId)
      if (total === undefined) return entry
      return {
        ...entry,
        order: {
          ...entry.order,
          filledQuantityAtoms: total.quantity.toString(),
          filledAt: total.lastAt,
          filledAveragePriceMicros: (
            (total.notional * 1_000_000_000n + total.quantity / 2n) /
            total.quantity
          ).toString(),
        },
      }
    })
    const sessionCloses = editedState.sessionCloses.map((close) => ({ ...close, equityMicros: ledger.cashMicros }))
    const { checkpointHash: _hash, ...material } = checkpoint
    const updated = { ...material, state: { ...editedState, ledger, orders, fills, fees, sessionCloses } }
    return { ...updated, checkpointHash: hash(updated) }
  }

  const registrationHash = hash(payload.registration)
  const assessAsync = (...args: Parameters<typeof assess<never>>) => Effect.runPromise(Effect.result(assess(...args)))

  // Positive control: genuine producer-derived native Jev bracket fills pass with reproduced economics and authority counts.
  const positivePayload = withSizeOnly(legitimateCheckpoint)
  const positiveResult = Result.getOrThrow(await assessAsync(positivePayload, registrationHash, artifacts))
  expect(positiveResult).toMatchObject({
    schemaVersion: 'bayn.jev-sizing-research-report.v1',
    scope: 'RESEARCH_ONLY',
    qualification: 'NOT_ASSESSED',
    registrationHash,
  })
  const sizeOnlyRow = positiveResult.policies.find((row) => row.policy === SizeOnly)
  expect(sizeOnlyRow).toMatchObject({
    complete: true,
    orderAuthority: {
      authorityGenerationCount: 1,
      decisionCount: 1,
      closingDecisionCount: 0,
      protectionIntentCount: 0,
      verifiedOrderCount: 3,
      verifiedFillCount: 2,
    },
    executionAttestation: { status: 'UNATTESTED_OFFLINE_REPORT', receiptHash: null },
  })
  expect(sizeOnlyRow?.sessions[0]?.executionPnlMicros).toBe(executionPnlMicros)
  expect(positiveResult.confidence).not.toBeNull()

  // Adversarial 1: tampered authority generation fails closed.
  const { generationHash: _oldGenerationHash, ...genMaterial } = sizeOnlyNative.authorityGeneration
  const wrongGen = Result.getOrThrow(
    makeResearchCapitalGrantGenerationResult({
      ...genMaterial,
      previousGenerationHash: hash('forged-observe-generation'),
    }),
  )
  expect(
    await assessAsync(
      withSizeOnly(legitimateCheckpoint, { authorityGenerations: [wrongGen] }),
      registrationHash,
      artifacts,
    ),
  ).toMatchObject({
    failure: {
      message: expect.stringContaining('authority generations do not descend from the registered arm and run'),
    },
  })

  // The unchanged arm cannot supply the timed arm’s native authority and inference receipts.
  expect(
    await assessAsync(
      withSizeOnly(legitimateCheckpoint, {
        batches: [incumbentNative.batch],
        inferenceCalls: incumbentNative.inferenceCalls,
        decisions: [incumbentNative.decisionDocument],
        mutations: incumbentNative.mutations,
        decisionAdmissions: incumbentNative.decisionAdmissions,
      }),
      registrationHash,
      artifacts,
    ),
  ).toMatchObject({
    failure: {
      message: expect.stringContaining(
        'batch differs from the registered Jev protocol, authority generation or window',
      ),
    },
  })

  const withoutTimedTreatment = await buildNativeJevBracketExecution(setup, SizeOnly, tape, profitTapeIndex, {
    omitEntrySizingControl: true,
  })
  expect(withoutTimedTreatment.submitIntent.quantityAtoms).toBe(incumbentNative.submitIntent.quantityAtoms)
  const missingTreatment = {
    ...positivePayload,
    evidence: { ...positivePayload.evidence, [SizeOnly]: buildArmEvidence(SizeOnly, withoutTimedTreatment) },
  }
  expect(await assessAsync(missingTreatment, registrationHash, artifacts)).toMatchObject({
    failure: { message: expect.stringContaining('decision does not bind its registered timing control') },
  })

  // Adversarial 3: missing PostgreSQL decision admission receipt fails closed even with intact mutations and decisions.
  expect(
    await assessAsync(withSizeOnly(legitimateCheckpoint, { decisionAdmissions: [] }), registrationHash, artifacts),
  ).toMatchObject({
    failure: { message: expect.stringContaining('committed PostgreSQL decision admission receipt') },
  })

  // Adversarial 4: submission clock mismatch between broker order and routed mutation fails closed.
  const wrongRoutingEvent = Result.getOrThrow(
    makeEventResult('record-submit', {
      mutationId: sizeOnlyNative.mutations[1]!.event.mutationId,
      intentId: sizeOnlyNative.mutations[1]!.event.intentId,
      sequence: sizeOnlyNative.mutations[1]!.event.sequence,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: sizeOnlyNative.mutations[1]!.event.requestHash,
      consistencyDelayMs: sizeOnlyNative.mutations[1]!.event.consistencyDelayMs,
      brokerOrderId: sizeOnlyNative.mutations[1]!.event.brokerOrderId!,
      requestId: sizeOnlyNative.mutations[1]!.event.requestId!,
      responseStatus: sizeOnlyNative.mutations[1]!.event.responseStatus!,
      responseContentHash: sizeOnlyNative.mutations[1]!.event.responseContentHash!,
      routing: {
        ...sizeOnlyNative.mutations[1]!.event.routing!,
        requestDispatchedAt: new Date(
          Date.parse(sizeOnlyNative.mutations[1]!.event.routing!.requestDispatchedAt!) + 1,
        ).toISOString(),
      },
      occurredAt: sizeOnlyNative.mutations[1]!.event.occurredAt,
    }),
  )
  expect(
    await assessAsync(
      withSizeOnly(legitimateCheckpoint, {
        mutations: [sizeOnlyNative.mutations[0]!, { ...sizeOnlyNative.mutations[1]!, event: wrongRoutingEvent }],
      }),
      registrationHash,
      artifacts,
    ),
  ).toMatchObject({
    failure: { message: expect.stringContaining('routed submission provenance') },
  })

  // Adversarial 5: missing protective sibling leg (-stop dropped from broker state) fails closed.
  const missingStopLeg = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    orders: state.orders.filter((entry) => !entry.order.clientOrderId.endsWith('-stop')),
  }))
  expect(await assessAsync(withSizeOnly(missingStopLeg), registrationHash, artifacts)).toMatchObject({
    failure: { message: expect.stringContaining('Broker checkpoint validation failed') },
  })

  // Adversarial 6: tampering parent+child stop terms AND rehashing requestHash consistently in the broker checkpoint
  // passes broker checkpoint validation but is STILL caught against the sealed native Jev decision.
  const originalProtection = sizeOnlyNative.submitIntent.protection
  if (originalProtection === undefined || !('stopLimitPriceMicros' in originalProtection))
    throw new Error('Expected bracket protection in native fixture')
  const tamperedProtection = {
    ...originalProtection,
    stopPriceMicros: (BigInt(originalProtection.stopPriceMicros) - 1_000_000n).toString(),
    stopLimitPriceMicros: (BigInt(originalProtection.stopLimitPriceMicros) - 1_000_000n).toString(),
  }
  const tamperedRequestHash = hash(
    Result.getOrThrow(orderRequestBody({ ...sizeOnlyNative.submitIntent, protection: tamperedProtection })),
  )
  const tamperedStopLeg = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    orders: state.orders.map((entry) => {
      if (entry.order.parentBrokerOrderId === undefined) {
        return {
          ...entry,
          requestHash: tamperedRequestHash,
          order: { ...entry.order, nativeProtection: tamperedProtection },
        }
      }
      if (entry.order.clientOrderId.endsWith('-stop')) {
        return {
          ...entry,
          requestHash: tamperedRequestHash,
          order: {
            ...entry.order,
            stopPriceMicros: tamperedProtection.stopPriceMicros,
            limitPriceMicros: tamperedProtection.stopLimitPriceMicros,
          },
        }
      }
      return { ...entry, requestHash: tamperedRequestHash }
    }),
  }))
  expect(await assessAsync(withSizeOnly(tamperedStopLeg), registrationHash, artifacts)).toMatchObject({
    failure: { message: expect.stringContaining('broker order differs from its sealed native Jev request') },
  })

  // Adversarial 7: a real unfilled/expired orphan broker order alongside legitimate native orders passes broker checkpoint
  // validation but fails closed in verifyReplayOrderAuthority.
  const { prepared: sizeOnlyPrepared } = setup.reportConfig(SizeOnly)
  const { protection: _omitOrphanProtection, ...orphanBaseIntent } = sizeOnlyNative.submitIntent
  const withOrphanOrder = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      const submitAtMs = Date.parse(sizeOnlyNative.decisionDocument.createdAt) + 50
      yield* TestClock.setTime(submitAtMs)
      const pendingNative = yield* broker.mutation
        .submit(sizeOnlyNative.submitIntent)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(brokerConfig.assumptions.latencyMs)
      yield* Fiber.join(pendingNative)
      const profitEntry = tape.entry(profitTapeIndex)
      if (profitEntry === undefined) throw new Error('Missing profit tape entry')
      yield* TestClock.setTime(profitEntry.atMs)
      yield* broker.observeEquityExecution(profitTapeIndex)
      const pendingOrphan = yield* broker.mutation
        .submit({
          ...orphanBaseIntent,
          clientOrderId: 'orphan-unfilled-order',
          quantityAtoms: '1000000000',
          limitPriceMicros: '50000000',
          notionalLimitMicros: '50000000',
        })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(brokerConfig.assumptions.latencyMs)
      yield* Fiber.join(pendingOrphan)
      for (const window of sizeOnlyPrepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return yield* broker.checkpoint
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  expect(withOrphanOrder.state.orders).toHaveLength(4)
  expect(await assessAsync(withSizeOnly(withOrphanOrder), registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('broker order lacks a verified native Jev decision or protection intent'),
    },
  })

  // Tape provenance Negative 1: fabricated quote source not on the equity execution tape (ledger-consistent & rehashed).
  const forgedSource = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    ledger: {
      ...state.ledger,
      fills: state.ledger.fills.map((fill, index) =>
        index === 0
          ? {
              ...fill,
              priceMicros: '98000000',
              notionalMicros: ((BigInt(fill.quantityAtoms) * 98_000_000n) / 1_000_000_000n).toString(),
              quoteSource: { ...fill.quoteSource, offset: '999999' },
            }
          : fill,
      ),
    },
    orders: state.orders.map((entry, index) =>
      index === 0
        ? {
            ...entry,
            executions: entry.executions.map((execution) => ({
              ...execution,
              quote:
                execution.quote === null
                  ? null
                  : { ...execution.quote, sourceOffset: '999999', bidPrice: 97.95, askPrice: 98 },
              outcome:
                execution.outcome.status === 'filled'
                  ? {
                      ...execution.outcome,
                      fillPriceMicros: '98000000',
                      fillNotionalMicros: (
                        (BigInt(entry.order.quantityAtoms) * 98_000_000n) /
                        1_000_000_000n
                      ).toString(),
                    }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  const forgedPayload = withSizeOnly(forgedSource)
  expect(await assessAsync(forgedPayload, registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('executable equity execution tape quote') } },
    },
  })

  // Tape provenance Negative 2: point-in-time causality violation citing a superseded earlier tape quote at initial arrival.
  const supersededQuote = tape.quoteAt('AAPL', Date.parse(supersededAt), null)
  if (supersededQuote === undefined) throw new Error('Missing superseded AAPL tape quote')
  const supersededFill = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    ledger: {
      ...state.ledger,
      fills: state.ledger.fills.map((fill, index) =>
        index === 0
          ? {
              ...fill,
              priceMicros: '99060000',
              notionalMicros: ((BigInt(fill.quantityAtoms) * 99_060_000n) / 1_000_000_000n).toString(),
              quoteSource: {
                topic: supersededQuote.value.sourceTopic,
                partition: supersededQuote.value.sourcePartition,
                offset: supersededQuote.value.sourceOffset,
                availableAtMs: supersededQuote.availableAtMs,
              },
            }
          : fill,
      ),
    },
    orders: state.orders.map((entry, index) =>
      index === 0
        ? {
            ...entry,
            executions: entry.executions.map((execution) => ({
              ...execution,
              quote: replayArrivalQuote(supersededQuote, execution.arrivedAt),
              outcome:
                execution.outcome.status === 'filled'
                  ? {
                      ...execution.outcome,
                      fillPriceMicros: '99060000',
                      fillNotionalMicros: (
                        (BigInt(entry.order.quantityAtoms) * 99_060_000n) /
                        1_000_000_000n
                      ).toString(),
                    }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  expect(await assessAsync(withSizeOnly(supersededFill), registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('point-in-time execution tape quote') } },
    },
  })

  // Tape provenance Negative 3: replay fill-rule violation (price improvement ignoring slippage on the real point-in-time quote).
  const slippageBypass = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    ledger: {
      ...state.ledger,
      fills: state.ledger.fills.map((fill, index) =>
        index === 0
          ? {
              ...fill,
              priceMicros: '101980000',
              notionalMicros: ((BigInt(fill.quantityAtoms) * 101_980_000n) / 1_000_000_000n).toString(),
            }
          : fill,
      ),
    },
    orders: state.orders.map((entry, index) =>
      index === 0
        ? {
            ...entry,
            executions: entry.executions.map((execution) => ({
              ...execution,
              outcome:
                execution.outcome.status === 'filled'
                  ? {
                      ...execution.outcome,
                      fillPriceMicros: '101980000',
                      fillNotionalMicros: (
                        (BigInt(entry.order.quantityAtoms) * 101_980_000n) /
                        1_000_000_000n
                      ).toString(),
                    }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  expect(await assessAsync(withSizeOnly(slippageBypass), registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('replay quote execution rules') } },
    },
  })

  // Tape provenance Negative 4: missing equity execution tape fails qualification whenever fills are present.
  const withoutTape = fixture()
  const untaped = withoutTape.reportConfig(SizeOnly)
  const originalIex = streamingFixture().snapshot.quotes.find((quote) => quote.symbol === 'AAPL')
  if (originalIex === undefined) throw new Error('Missing IEX quote fixture')
  const untapedCheckpoint = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...untaped.brokerConfig,
        quoteAt: (_symbol, nowMs) => {
          const instant = new Date(nowMs).toISOString()
          const value = {
            ...originalIex,
            eventAt: instant,
            ingestedAt: instant,
            bidPrice: nowMs >= openMs + 300 ? 100.2 : 99.99,
            askPrice: nowMs >= openMs + 300 ? 100.25 : 100,
            bidSize: 100,
            askSize: 100,
          }
          return Effect.succeed({ value, availableAtMs: nowMs, sequence: nowMs, recordHash: hash(value) })
        },
      })
      const { protection: _omitProtection, ...simpleSubmitIntent } = sizeOnlyNative.submitIntent
      const submitUntaped = (order: Intent) =>
        Effect.gen(function* () {
          const pending = yield* broker.mutation.submit(order).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(untaped.brokerConfig.assumptions.latencyMs)
          return yield* Fiber.join(pending)
        })
      yield* submitUntaped({
        ...simpleSubmitIntent,
        accountId: `replay-${untaped.prepared.runId}`,
        clientOrderId: 'untaped-buy-1',
        quantityAtoms: '5000000000',
        limitPriceMicros: '101000000',
        notionalLimitMicros: '505000000',
        createdAt: at(0),
      })
      yield* TestClock.setTime(openMs + 300)
      yield* submitUntaped({
        ...simpleSubmitIntent,
        accountId: `replay-${untaped.prepared.runId}`,
        clientOrderId: 'untaped-sell-1',
        side: OrderSide.Sell,
        quantityAtoms: '5000000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '500000000',
        createdAt: at(300),
      })
      for (const window of untaped.prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return yield* broker.checkpoint
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  const untapedPayload = {
    ...withoutTape.payload,
    evidence: {
      ...withoutTape.payload.evidence,
      [SizeOnly]: {
        ...withoutTape.payload.evidence[SizeOnly],
        reportFileHash: withoutTape.retainReport(withoutTape.report(SizeOnly, untapedCheckpoint)),
      },
    },
  }
  expect(await assessAsync(untapedPayload, hash(untapedPayload.registration), withoutTape.artifacts)).toMatchObject({
    failure: { message: expect.stringContaining('require a verified equity execution tape for quote provenance') },
  })

  // End-to-end compiled CLI proof: positive native Jev control succeeds and forged-source fill is rejected.
  // Chart PNG IDAT bytes depend on runtime zlib (Bun vs Node 1.3.1); production runs both producer and verifier
  // on Node, so verify the Bun-generated native chart fixture through the compiled CLI on the same runtime.
  const directory = await mkdtemp(join(tmpdir(), 'bayn-sizing-provenance-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    await copyFile(await getSharedAssessmentCliPath(), join(directory, 'assessment.mjs'))
    for (const [digest, bytes] of artifacts)
      await writeFile(join(directory, digest), bytes, { flag: 'wx', mode: 0o600 })
    const runCli = async (name: string, candidatePayload: typeof payload, runtime: 'bun' | 'node' = 'bun') => {
      const packetPath = join(directory, `${name}.json`)
      const packet = JSON.stringify({
        payload: candidatePayload,
        artifacts: [...artifacts.keys()].map((sha256) => ({ sha256, path: sha256 })),
      })
      await writeFile(packetPath, packet, { flag: 'wx', mode: 0o600 })
      return Bun.spawnSync(
        [
          runtime,
          join(directory, 'assessment.mjs'),
          '--system-assess-sizing',
          packetPath,
          '--registration-sha256',
          registrationHash,
          '--packet-sha256',
          sha256(packet),
        ],
        { env: { PATH: process.env['PATH'], HOME: directory } },
      )
    }
    const cliPositive = await runCli('positive', positivePayload, 'bun')
    if (cliPositive.exitCode !== 0) throw new Error(cliPositive.stderr.toString())
    expect(JSON.parse(cliPositive.stdout.toString())).toEqual(positiveResult)

    const cliForged = await runCli('forged', forgedPayload, 'bun')
    expect(cliForged.exitCode).not.toBe(0)
    expect(cliForged.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(cliForged.stderr.toString()).toContain('Broker checkpoint validation failed')
    expect(cliForged.stdout.toString() + cliForged.stderr.toString()).toContain(
      'executable equity execution tape quote',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 25000)

test('trusted container execution attestation verifies embedded arm receipts and rejects tampering or caller-injected proofs', () => {
  const setup = fixture()
  const { payload, artifacts, report, retainReport } = setup
  const registrationHash = hash(payload.registration)
  const attested = new Map<SizingPolicy, typeof ReplayExecutionReceiptSchema.Type>()
  const updatedEvidence = { ...payload.evidence }

  for (const policy of policies) {
    const arm = payload.registration.policies[policy]
    const executableSha256 = hash({ executable: policy })
    const passLogSha256 = hash({ passes: policy })
    const reportBody = report(policy, undefined, {
      executableSha256,
      passLog: {
        file: 'passes.ndjson.gz',
        encoding: 'gzip-members-json-lines-order-execution-deltas-v1',
        sha256: passLogSha256,
        records: 4,
      },
      sourceAndStrategyVerification: 'embedded',
    })
    const reportHash = hash(reportBody)
    const reportFileHash = retainReport(reportBody)
    updatedEvidence[policy] = { ...payload.evidence[policy], reportFileHash }
    const policyDefinitionHash = hash(sizingReplayImagePolicy(policy, arm))
    attested.set(
      policy,
      Schema.decodeUnknownSync(
        ReplayExecutionReceiptSchema,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.replay-execution-receipt.v1',
        registrationHash,
        sourceCutHash: payload.sourceReceiptHash,
        policyDefinitionHash,
        containerId: hash({ container: policy }),
        daemonIdentityHash: hash('daemon'),
        inspectionHash: hash({ inspect: policy }),
        capturedAt: payload.asOf,
        startedAt: '2026-09-08T20:05:00.000000000Z',
        finishedAt: '2026-09-08T20:06:00.000000000Z',
        runId: reportBody.runId,
        inputFileHash: hash({ input: policy }),
        captureFileHash: payload.sourceReceiptHash,
        arrivalsFileHash: reportBody.comparisonInput.source.dataSha256,
        reportFileHash,
        reportHash,
        passLogFileHash: passLogSha256,
        image: {
          schemaVersion: 'bayn.replay-image-membership.v1',
          repository: arm.build.imageRepository,
          imageDigest: arm.build.imageDigest,
          platform: ReplayImagePlatform.Amd64,
          manifestDigest: `sha256:${hash({ manifest: policy })}`,
          configDigest: `sha256:${hash({ config: policy })}`,
          sourceRevision: arm.build.sourceRevision,
          executableSha256,
          dependencyReceiptSha256: hash({ deps: policy }),
          policyDefinitionHash,
          assurance: 'REGISTERED_IMAGE_MEMBERSHIP',
          runnerAuthentication: 'NOT_ESTABLISHED_BY_IMAGE_MEMBERSHIP',
        },
        assurance: 'TRUSTED_CONTAINER_DAEMON_OBSERVATION',
        assumptions: [...replayExecutionAssumptions],
      }),
    )
  }

  const observe =
    (receipts: typeof attested): SizingReplayObserver =>
    (target) =>
      Effect.sync(() => {
        expect(target.registrationHash).toBe(registrationHash)
        expect(target.sourceReceiptHash).toBe(payload.sourceReceiptHash)
        expect(target.build).toEqual(payload.registration.policies[target.policy].build)
        expect(target.entrySizingControl).toEqual(
          target.policy === SizeOnly ? payload.registration.sizeOnlyEntrySizingControl : undefined,
        )
        const receipt = receipts.get(target.policy)
        if (receipt === undefined) throw new Error('Test execution receipt is missing')
        return receipt
      })
  const attestedPayload = { ...payload, evidence: updatedEvidence }
  const verified = Result.getOrThrow(
    assessSizingResearch(attestedPayload, registrationHash, artifacts, observe(attested)),
  )
  expect(
    verified.policies.every((row) => row.executionAttestation.status === 'TRUSTED_CONTAINER_DAEMON_OBSERVATION'),
  ).toBe(true)

  // Tampering with passLogFileHash fails closed.
  const tampered = new Map(attested)
  tampered.set(SizeOnly, { ...attested.get(SizeOnly)!, passLogFileHash: hash('other-pass-log') })
  expect(assessSizingResearch(attestedPayload, registrationHash, artifacts, observe(tampered))).toMatchObject({
    failure: { message: expect.stringContaining('execution attestation differs from the registered arm') },
  })

  const secondDaemon = new Map(attested)
  secondDaemon.set(SizeOnly, { ...attested.get(SizeOnly)!, daemonIdentityHash: hash('other-daemon') })
  expect(assessSizingResearch(attestedPayload, registrationHash, artifacts, observe(secondDaemon))).toMatchObject({
    failure: { message: expect.stringContaining('distinct containers from one trusted daemon') },
  })

  // Non-embedded build report cannot claim container attestation.
  const nonEmbeddedReport = report(SizeOnly, undefined, {
    executableSha256: hash({ executable: SizeOnly }),
    passLog: {
      file: 'passes.ndjson.gz',
      encoding: 'gzip-members-json-lines-order-execution-deltas-v1',
      sha256: hash({ passes: SizeOnly }),
      records: 4,
    },
    sourceAndStrategyVerification: 'configured',
  })
  const nonEmbeddedHash = retainReport(nonEmbeddedReport)
  const nonEmbeddedAttested = new Map(attested)
  nonEmbeddedAttested.set(SizeOnly, {
    ...attested.get(SizeOnly)!,
    reportFileHash: nonEmbeddedHash,
    reportHash: hash(nonEmbeddedReport),
  })
  expect(
    assessSizingResearch(
      {
        ...attestedPayload,
        evidence: { ...updatedEvidence, [SizeOnly]: { ...updatedEvidence[SizeOnly], reportFileHash: nonEmbeddedHash } },
      },
      registrationHash,
      artifacts,
      observe(nonEmbeddedAttested),
    ),
  ).toMatchObject({
    failure: { message: expect.stringContaining('execution attestation differs from the registered arm') },
  })

  // Caller-injected attestation fields in the evidence packet fail strict decoding.
  expect(
    Result.isFailure(
      assessSizingResearch(
        { ...attestedPayload, attestedExecutions: [...attested.values()] },
        registrationHash,
        artifacts,
      ),
    ),
  ).toBe(true)
})

const buildFreshAnchorEpisodeDecision = async (input: {
  readonly policy: SizingPolicy
  readonly setup: ReturnType<typeof fixture>
  readonly observedAt: string
  readonly cycleKey: string
  readonly cashMicros: string
  readonly equityMicros: string
  readonly dailyTradedNotionalMicros: string
  readonly priorFreshAnchorEvidence: ReplayFreshAnchorEvidence
  readonly freshAnchorControl: NonNullable<
    ReturnType<typeof fixture>['payload']['registration']['candidateFreshAnchorControl']
  >
  readonly direction?: 'long' | 'short'
  readonly bidSizes?: Readonly<Record<string, number>>
  readonly decisionLatencyMs?: number
  readonly shortEligibilityAgeMs?: number
}) => {
  const direction = input.direction ?? 'long'
  const { selected, backtest, prepared, authorityGeneration } = input.setup.reportConfig(input.policy)
  if (selected.strategyBinding.engine !== ResearchStrategyEngine.Jev) throw new Error('Expected Jev binding')
  if (prepared.openingRisk === undefined) throw new Error('Expected opening risk')
  const protocol = selected.strategyBinding.parameters
  const accountId = prepared.identity.accountId
  const authorityGenerationHash = authorityGeneration.generationHash
  const firstDay = input.setup.rawCalendar[0]
  if (firstDay === undefined) throw new Error('Missing first session day in calendar fixture')
  const dayCalendar = Result.getOrThrow(
    normalizeMarketCalendarResult([firstDay], { start: firstDay.date, end: firstDay.date }),
  )
  const { query } = nativeJevMarketInputs(JevPurpose.Entry, input.observedAt, protocol, dayCalendar)
  const observationBidSizes = direction === 'short' ? { AAPL: 250 } : {}
  const pricingBidSizes = input.bidSizes ?? observationBidSizes
  const raw = withObservedEntryBars(
    makeIntradayMomentumTestSnapshot(protocol, query, { AAPL: 0.02, AMZN: 0.01 }, 100, observationBidSizes),
    protocol,
    direction === 'short',
  )
  const pricingRaw =
    input.bidSizes === undefined
      ? raw
      : withObservedEntryBars(
          makeIntradayMomentumTestSnapshot(protocol, query, { AAPL: 0.02, AMZN: 0.01 }, 100, pricingBidSizes),
          protocol,
          direction === 'short',
        )
  const simulatedSource = {
    runId: prepared.runId,
    sourceManifestHash: hash(backtest.source),
    marketSources: backtest.source.marketSources,
    deliveryModel: backtest.source.deliveryModel,
  }
  const makeSimSnapshot = (request: IntradaySnapshotQuery, snapshotRaw = raw) => {
    const built = streamingFixtureFromRaw(snapshotRaw, request)
    const baseCursor = Result.getOrThrow(
      createHistoricalMarketCursor(prepared.runId, backtest.source.marketSources, undefined, simulatedSource),
    )
    const cursor = {
      ...baseCursor,
      projection: {
        ...built.cut.projection,
        epoch: `historical-${prepared.runId}`,
        availabilityMode: 'simulated' as const,
      },
      processedRecords: built.cut.consumerSequence,
    }
    return Result.getOrThrow(constructSimulatedSnapshot(cursor, simulatedSource, built.query))
  }
  const decisionSnapshot = makeSimSnapshot(query)
  const material = {
    account: {
      schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
      cryptoFeeTier: null,
      accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: input.cashMicros,
      equityMicros: input.equityMicros,
      buyingPowerMicros: input.cashMicros,
      observedAt: input.observedAt,
    },
    positions: [],
    positionsObservedAt: input.observedAt,
    orders: [],
    ordersObservedAt: input.observedAt,
    accountingHash: hash({ accounting: prepared.runId, at: input.observedAt }),
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(material))
  const brokerState = {
    ...material,
    unknownOrderCount: 0,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: hash({ reconciliation: prepared.runId, at: input.observedAt }),
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      contentHash: hash(material),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: input.observedAt,
    },
  }
  const portfolio = Result.getOrThrow(decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState }))
  const draft = nativeJevCycleDraft(protocol, decisionSnapshot.manifest.calendar, accountId, hash(input.cycleKey))
  const shortEligibilityObservedAt = new Date(
    Date.parse(input.observedAt) - (input.shortEligibilityAgeMs ?? 0),
  ).toISOString()
  const shortEligibility: Readonly<Record<string, ReturnType<typeof shortEligibilityFixture>>> | undefined =
    direction === 'short' ? { AAPL: shortEligibilityFixture(accountId, 'AAPL', shortEligibilityObservedAt) } : undefined
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash,
      protocol,
      portfolio,
      snapshot: decisionSnapshot,
      ...(shortEligibility === undefined ? {} : { equityShortEligibility: shortEligibility }),
    }),
  )
  const decidedAt = new Date(Date.parse(input.observedAt) + (input.decisionLatencyMs ?? 100)).toISOString()
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: observation.payload,
      expiresAt: new Date(Date.parse(input.observedAt) + protocol.inferenceValidityMs).toISOString(),
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const initialBatchResult = nativeJevBatchResult(batchPlan, decidedAt, (symbol) => symbol === 'AAPL', 0.9)
  const batchResult =
    direction === 'long'
      ? initialBatchResult
      : Result.getOrThrow(
          makeJevBatchResult(batchPlan, {
            schemaVersion: 'bayn.jev-batch-result.v1',
            batchId: batchPlan.batchId,
            completedAt: decidedAt,
            candidates: initialBatchResult.candidates.map((candidate) => {
              if (
                candidate.symbol !== 'AAPL' ||
                candidate.status !== JevCandidateResultStatus.Resolved ||
                candidate.receipt?.outcome.status !== JevOutcome.Completed
              )
                return candidate
              const request = batchPlan.candidates.find((row) => row.symbol === candidate.symbol)
              if (request?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing short request')
              const completion = entryCompletionFixture(request.request, decidedAt)
              const disposition = completion.handoff.disposition
              if (disposition.status !== 'READY' || completion.jev.status !== 'RECEIVED')
                throw new Error('Missing short proposals')
              const preparedReq = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
              const response = Result.getOrThrow(
                decodeJevResponse(preparedReq.request, {
                  model: preparedReq.request.model,
                  answers: fixtureShortAnswers(preparedReq.request),
                  usage: { input_tokens: 200, output_tokens: 0 },
                }),
              )
              const receipt = Result.getOrThrow(
                makeJevEvaluationReceipt(request.request, {
                  schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                  requestId: request.request.requestId,
                  startedAt: decidedAt,
                  completedAt: decidedAt,
                  outcome: {
                    status: JevOutcome.Completed,
                    completion: {
                      ...completion,
                      jev: {
                        status: 'RECEIVED',
                        inference: {
                          ...completion.jev.inference,
                          response,
                          responseHash: hash(response),
                        },
                      },
                    },
                  },
                }),
              )
              const resolution = { ...candidate.resolution, receiptHash: receipt.receiptHash }
              const { resolutionHash: _old, ...resMaterial } = resolution
              return {
                ...candidate,
                receipt,
                resolution: { ...resMaterial, resolutionHash: hash(resMaterial) },
              }
            }),
          }),
        )
  const inferenceCalls: ReplayInferenceCall[] = []
  for (const candidate of batchResult.candidates) {
    if (candidate.status !== JevCandidateResultStatus.Resolved) continue
    const planned = batchPlan.candidates.find(
      (entry) => entry.status === JevCandidatePlanStatus.Requested && entry.symbol === candidate.symbol,
    )
    if (planned === undefined || planned.status !== JevCandidatePlanStatus.Requested) continue
    if (candidate.receipt === null || candidate.receipt.outcome.status !== 'COMPLETED') continue
    const { handoff, jev } = candidate.receipt.outcome.completion
    if (handoff.disposition.status !== 'SOURCE_INFEASIBLE' && handoff.disposition.status !== 'VISUAL_FAILED') {
      const chart = Result.getOrThrow(makeNativeChartEvidence(planned.request.request.chartSource))
      const rawChartRequest = Result.getOrThrow(
        makeInitialChartStageRequest({
          chart,
          protocol: planned.request.request.protocol,
          funding: planned.request.request.funding,
        }),
      )
      const chartRequest = Result.getOrThrow(prepareJevRequest(rawChartRequest.request))
      inferenceCalls.push(
        Schema.decodeUnknownSync(
          ReplayInferenceCallSchema,
          strictParseOptions,
        )({
          schemaVersion: 'bayn.replay-inference-call.v4',
          stage: 'CHART',
          budgetMs: 10_000,
          request: chartRequest.request,
          requestHash: chartRequest.requestHash,
          simulatedStartedAt: decidedAt,
          providerStartedAt: decidedAt,
          providerCompletedAt: decidedAt,
          outcome: {
            status: 'RECEIVED',
            inference:
              'visual' in handoff.disposition
                ? handoff.disposition.visual
                : (() => {
                    throw new Error('Expected visual stage')
                  })(),
          },
        }),
      )
    }
    if (handoff.disposition.status === 'READY' && jev.status === 'RECEIVED') {
      const jevRequest = Result.getOrThrow(prepareJevRequest(handoff.disposition.jevRequest))
      inferenceCalls.push({
        schemaVersion: 'bayn.replay-inference-call.v4',
        stage: 'JEV',
        budgetMs: 10_000,
        request: jevRequest.request,
        requestHash: jevRequest.requestHash,
        simulatedStartedAt: decidedAt,
        providerStartedAt: decidedAt,
        providerCompletedAt: decidedAt,
        outcome: { status: 'RECEIVED', inference: jev.inference },
      })
    }
  }
  const decisionTarget = Result.getOrThrow(
    decideJevEntry({ observation: observation.payload, batchPlan, batchResult, decidedAt }),
  )
  const definingBar = Result.getOrThrow(extractJevEntryDefiningBar(decisionTarget, decisionSnapshot.bars))
  const sessionDate = decisionSnapshot.manifest.sessionDate
  const stopWitness = Result.getOrThrow(
    resolveFreshAnchorStopWitnessFromFacts({
      accountId,
      symbol: definingBar.symbol,
      sessionDate,
      selectionAt: decidedAt,
      fills: input.priorFreshAnchorEvidence.fills,
      orders: input.priorFreshAnchorEvidence.orders,
      closures: [],
      protectionCancels: input.priorFreshAnchorEvidence.protectionCancels,
      reconciliations: input.priorFreshAnchorEvidence.reconciliations.map((rec) =>
        toFreshAnchorReconciliationFact(rec, definingBar.symbol),
      ),
    }),
  )
  const freshAnchorEvaluation = Result.getOrThrow(
    evaluateReplayFreshAnchor({
      control: input.freshAnchorControl,
      sessionDate,
      selectionAt: decidedAt,
      definingBar,
      stopWitness,
    }),
  )
  const { candidateEvidencePolicy: _candidates, candidateSymbols: _symbols, ...baseQuery } = query
  const pricingSnapshot = makeSimSnapshot(
    {
      ...baseQuery,
      observedAt: decisionTarget.decidedAt,
      symbols: decisionTarget.selectedSymbols,
      purpose: IntradaySnapshotPurpose.EntryPricing,
    },
    pricingRaw,
  )
  const compiled = Result.getOrThrow(compileJevEntry(decisionTarget, decisionSnapshot, pricingSnapshot))
  const cycle = { ...makeInitialCycle(draft, input.observedAt), state: CycleState.Active }
  const riskPolicy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox))
  const execMarket = compiled.executionMarketData
  const prices = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate: sessionDate,
    observedAt: execMarket.observedAt,
    snapshotId: execMarket.snapshotId,
    snapshotContentHash: execMarket.contentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: compiled.priceMicros,
    bidPriceMicros: compiled.bidPriceMicros,
    askPriceMicros: compiled.askPriceMicros,
  }
  const plannerInput: QuoteBoundTargetPlannerInput = {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: 'jev',
    cycleId: cycle.identity.cycleId,
    decisionHash: hash(decisionTarget),
    policyHash: hash(riskPolicy),
    accountId,
    signalDate: sessionDate,
    targetWeights: compiled.planningTargetWeights,
    referencePrices: { ...prices, contentHash: hash(prices) },
    brokerState,
    precision: { ...protocol.executionModel.precision, quantityIncrementAtoms: '1' },
    allocationCapitalMicros: input.equityMicros,
    freshAnchorControl: input.freshAnchorControl,
    freshAnchorEvaluation,
    executionTerms: {
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(decisionTarget.selectedSymbols[0] ?? 'AAPL')),
      priceReference: 'verified-adverse-quote-boundary' as const,
      snapshotId: execMarket.snapshotId,
      snapshotContentHash: execMarket.contentHash,
      maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
      maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
      ...(shortEligibility === undefined ? {} : { equityShortEntries: shortEligibility }),
    },
    maximumInputAgeMs: riskPolicy.maxMarketDataAgeMs,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
    observedAt: decidedAt,
  }
  const targetPlan = Result.getOrThrow(planTargets(plannerInput))
  const executionSession = Result.getOrThrow(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: sessionDate,
      planningBrokerState: { observedAt: input.observedAt, contentHash: brokerState.reconciliation.observedHash },
      calendar: decisionSnapshot.manifest.calendar,
      executionModel: protocol.executionModel,
    }),
  )
  const riskContext = {
    authority: {
      schemaVersion: 'bayn.paper-authority.v1' as const,
      generationHash: authorityGenerationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: decidedAt,
    },
    authorityObservedAt: decidedAt,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: input.dailyTradedNotionalMicros,
    dayStartEquityMicros: backtest.openingCashMicros,
    peakEquityMicros: prepared.openingRisk.peakEquityMicros,
  }
  const riskInputs = targetPlan.intentTargets.map((target) => {
    const planned = targetPlan.targets.find((item) => item.symbol === target.symbol)
    if (planned === undefined) throw new Error('Missing planned target')
    const pricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        ...target,
        quantityAtoms: BigInt(target.quantityAtoms),
        referencePriceMicros: BigInt(planned.referencePriceMicros),
        limitSlippageBps: 0n,
      }),
    )
    const state = Schema.decodeUnknownSync(StateSchema)({
      schemaVersion: 'bayn.paper-risk-state.v2',
      brokerMode: BrokerMode.Execution,
      ...brokerState,
      ...riskContext,
      marketDataSymbol: target.symbol,
      marketDataHash: execMarket.contentHash,
      executionMarketDataHash: execMarket.contentHash,
      referencePriceMicros: planned.referencePriceMicros,
      expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
      marketDataObservedAt: execMarket.observedAt,
      entryQuote: compiled.entryQuotes[target.symbol],
      ...(shortEligibility?.[target.symbol] === undefined
        ? {}
        : { equityShortEligibility: shortEligibility[target.symbol] }),
      executionSession,
      reservedBuyingPowerMicros: '0',
      evaluatedAt: decidedAt,
    })
    return {
      symbol: target.symbol,
      notionalLimitMicros: pricing.notionalLimitMicros.toString(),
      limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
      state,
    }
  })
  const decisionDocument = await Effect.runPromise(
    constructExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: decisionSnapshot.manifest.snapshotId,
        contentHash: decisionSnapshot.manifest.contentHash,
        finalizedAt: decisionSnapshot.manifest.observedAt,
      },
      compiledDecision: decisionTarget,
      ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
      ...(compiled.executionMarketDataRows === undefined
        ? {}
        : { executionMarketDataRows: compiled.executionMarketDataRows }),
      executionMarketData: execMarket,
      plannerInput,
      targetPlan,
      policy: riskPolicy,
      riskInputs,
      authorityGenerationHash,
      executionSession,
      riskContext,
    }),
  )
  const obsReconciliationRow = {
    reconciliationId: brokerState.reconciliation.reconciliationId,
    accountId,
    expectedHash: brokerState.reconciliation.expectedHash,
    observedHash: brokerState.reconciliation.observedHash,
    contentHash: brokerState.reconciliation.contentHash,
    status: 'EXACT' as const,
    discrepancyCount: 0,
    reconciledAt: brokerState.reconciliation.reconciledAt,
    positionSnapshotId: hash({ posSnap: brokerState.reconciliation.reconciliationId }),
    positionSnapshotObservedAt: brokerState.positionsObservedAt,
    positionCount: 0,
    openPositionRowCount: 0,
    positions: [],
  }
  return {
    decisionDocument,
    batch: { plan: batchPlan, result: batchResult },
    inferenceCalls,
    definingBar,
    freshAnchorEvaluation,
    obsReconciliationRow,
    decidedAt,
  }
}

test('same-engine three-arm fresh-anchor candidate verifies real tape-backed stop -> stale skip -> fresh re-entry, CLI, container attestation and adversarial tamper rejections', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile

  // Helper to build one native Jev entry decision + batch + inference calls for a given wall time.
  const buildEpisodeDecision = buildFreshAnchorEpisodeDecision

  // First build a probe fixture to discover the exact native Bracket stopPrice & stopLimitPrice for Episode 1.
  const probeSetup = fixture(undefined, '5000000', '12:00:00.000', true)
  const freshControl = probeSetup.payload.registration.candidateFreshAnchorControl
  if (freshControl === undefined) throw new Error('Expected candidateFreshAnchorControl on fixture')
  const probeAccountId = probeSetup.reportConfig(Candidate).prepared.identity.accountId
  const emptyEvidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: probeAccountId,
    fills: [],
    orders: [],
    protectionCancels: [],
    reconciliations: [],
  }
  const ep1At = '2026-09-04T15:55:02.000Z' // 11:55:02 EDT (before noon)
  const ep1Probe = await buildEpisodeDecision({
    policy: Candidate,
    setup: probeSetup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-ep1',
    cashMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    equityMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: emptyEvidence,
    freshAnchorControl: freshControl,
  })
  const ep1Prot = ep1Probe.decisionDocument.deltaRisk[0]?.protection
  if (ep1Prot === undefined || ep1Prot._tag !== 'Bracket') throw new Error('Expected long Bracket protection on ep1')
  const ep1EntryLimit = Number(ep1Probe.decisionDocument.deltaRisk[0]!.limitPriceMicros) / 1_000_000
  const ep1StopPrice = Number(ep1Prot.stopPriceMicros) / 1_000_000
  const ep3At = '2026-09-04T16:35:02.000Z' // 12:35:02 EDT (fresh anchor strictly after 15:59:55Z stop)
  const ep3Probe = await buildEpisodeDecision({
    policy: Candidate,
    setup: probeSetup,
    observedAt: ep3At,
    cycleKey: 'fresh-anchor-ep3-probe',
    cashMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    equityMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: emptyEvidence,
    freshAnchorControl: freshControl,
  })
  const ep3ProtProbe = ep3Probe.decisionDocument.deltaRisk[0]?.protection
  if (ep3ProtProbe === undefined || ep3ProtProbe._tag !== 'Bracket')
    throw new Error('Expected long Bracket protection on ep3')
  const ep3EntryLimit = Number(ep3Probe.decisionDocument.deltaRisk[0]!.limitPriceMicros) / 1_000_000
  const ep3ProfitLimit = Number(ep3ProtProbe.profitLimitPriceMicros) / 1_000_000

  // Build real equity execution tape covering:
  // - Episode 1 entry fill at 15:55:02.250Z + losing native STOP_LIMIT trigger & fill at 15:59:55.000Z
  // - Episode 3 fresh-anchor entry fill at 16:35:02.250Z + profit target fill at 16:35:05.000Z
  const openMs = Date.parse(interval.startAt)
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: new Date(openMs).toISOString(),
      bid: symbol === 'AAPL' ? ep1EntryLimit - 0.1 : 100,
      ask: symbol === 'AAPL' ? ep1EntryLimit - 0.05 : 100.01,
      bidSize: 1000,
      askSize: 1000,
    })),
    // Index symbols.length: Episode 1 entry quote
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:55:02.100Z',
      bid: ep1EntryLimit - 0.1,
      ask: ep1EntryLimit - 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    // Index symbols.length + 1: Episode 1 stop-zone quote bracketing stopPrice (slipped bid >= stopLimitPrice -> LOSS!)
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:59:54.900Z',
      bid: ep1StopPrice,
      ask: ep1StopPrice + 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    // Index symbols.length + 2: Episode 1 stop-electing print at exact stopPrice (fills STOP_LIMIT at slipped bid -> LOSS!)
    {
      kind: 'trade' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:59:55.000Z',
      price: ep1StopPrice,
    },
    // Index symbols.length + 3: Episode 3 entry quote
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T16:35:02.100Z',
      bid: ep3EntryLimit - 0.1,
      ask: ep3EntryLimit - 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    // Index symbols.length + 4: Episode 3 profit-target exit quote
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T16:35:05.000Z',
      bid: ep3ProfitLimit + 0.2,
      ask: ep3ProfitLimit + 0.25,
      bidSize: 1000,
      askSize: 1000,
    },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )

  const setup = fixture({ ...executionTape, tape }, '500000000', '12:00:00.000', true)
  const candConfig = setup.reportConfig(Candidate)
  const candAccountId = candConfig.prepared.identity.accountId
  const candAuthHash = candConfig.authorityGeneration.generationHash
  const candFreshControl = setup.payload.registration.candidateFreshAnchorControl!
  const openingCash = candConfig.backtest.openingCashMicros

  const makeSubmitBundle = (doc: typeof ep1Probe.decisionDocument, decidedAt: string) => {
    const targetIntent = doc.targetPlan.intentTargets[0]!
    const deltaRisk = doc.deltaRisk[0]!
    const baseIntent = Result.getOrThrow(
      makeExecutionIntentFromDecodedPlan(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...targetIntent,
          notionalLimitMicros: deltaRisk.notionalLimitMicros,
          limitPriceMicros: deltaRisk.limitPriceMicros,
          ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
        },
        candAuthHash,
      ),
    )
    const submitIntent: Intent = {
      ...baseIntent,
      riskDecisionId: deltaRisk.evaluation.decision.decisionId,
      state: IntentState.IoStarted,
    }
    const requestHash = hash(Result.getOrThrow(orderRequestBody(submitIntent)))
    const mutationId = Result.getOrThrow(mutationIdResult(submitIntent.intentId, MutationOperation.Submit))
    const submitMs = Date.parse(decidedAt) + 50
    const startedAt = new Date(submitMs).toISOString()
    const startedEvent = Result.getOrThrow(
      makeEventResult('begin-submit', {
        mutationId,
        intentId: submitIntent.intentId,
        sequence: 1,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        requestHash,
        consistencyDelayMs: 5_000,
        occurredAt: startedAt,
      }),
    )
    const admissionMaterial = { eventId: startedEvent.eventId, decisionId: doc.contentHash, observedAt: startedAt }
    return {
      submitIntent,
      requestHash,
      mutationId,
      submitMs,
      startedEvent,
      decisionAdmission: { ...admissionMaterial, sourceHash: hash(admissionMaterial) },
    }
  }

  // Episode 1: Before noon (11:55:02 EDT) -> BEFORE_NOON_UNCHANGED, enters & stops out at a loss at 15:59:55.000Z.
  const ep1 = await buildEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-ep1',
    cashMicros: openingCash,
    equityMicros: openingCash,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: [],
      orders: [],
      protectionCancels: [],
      reconciliations: [],
    },
    freshAnchorControl: candFreshControl,
  })
  expect(ep1.freshAnchorEvaluation.outcome).toBe('BEFORE_NOON_UNCHANGED')
  const ep1Submit = makeSubmitBundle(ep1.decisionDocument, ep1.decidedAt)

  // Execute Episode 1 on real ReplayBroker to get exact broker orders, fills & post-stop cash!
  const ep1BrokerResult = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...candConfig.brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      yield* TestClock.setTime(Date.parse('2026-09-04T15:55:02.100Z'))
      yield* broker.observeEquityExecution(symbols.length)
      yield* TestClock.setTime(ep1Submit.submitMs)
      const pending = yield* broker.mutation
        .submit(ep1Submit.submitIntent)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
      const submitReceipt = yield* Fiber.join(pending)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:54.900Z'))
      yield* broker.observeEquityExecution(symbols.length + 1)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:55.000Z'))
      yield* broker.observeEquityExecution(symbols.length + 2)
      return { state: yield* broker.snapshot, submitReceipt }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  expect(ep1BrokerResult.state.ledger.fills).toHaveLength(2)
  expect(ep1BrokerResult.state.ledger.positions).toHaveLength(0)
  const ep1EntryFill = ep1BrokerResult.state.ledger.fills[0]!
  const ep1StopFill = ep1BrokerResult.state.ledger.fills[1]!
  const ep1RealizedPnl = BigInt(ep1StopFill.notionalMicros) - BigInt(ep1EntryFill.notionalMicros)
  expect(ep1RealizedPnl).toBeLessThan(0n)

  const ep1ParentOrder = ep1BrokerResult.state.orders.find((o) => o.order.parentBrokerOrderId === undefined)!
  const ep1StopOrder = ep1BrokerResult.state.orders.find((o) => o.order.orderType === 'stop_limit')!
  const ep1StopFlatRecAt = '2026-09-04T15:59:56.000Z'
  const ep1FlatStateHash = hash({ ep1Flat: candAccountId })
  const ep1FlatRecRow = {
    reconciliationId: hash({ rec: 'ep1-flat', accountId: candAccountId }),
    accountId: candAccountId,
    expectedHash: ep1FlatStateHash,
    observedHash: ep1FlatStateHash,
    contentHash: hash({ recContent: 'ep1-flat', accountId: candAccountId }),
    status: 'EXACT' as const,
    discrepancyCount: 0,
    reconciledAt: ep1StopFlatRecAt,
    positionSnapshotId: hash({ posSnap: 'ep1-flat', accountId: candAccountId }),
    positionSnapshotObservedAt: ep1StopFill.observedAt,
    positionCount: 0,
    openPositionRowCount: 0,
    positions: [],
  }
  const ep1ProtProjected = {
    _tag: 'Bracket' as const,
    stopPriceMicros: ep1Prot.stopPriceMicros,
    stopLimitPriceMicros: ep1Prot.stopLimitPriceMicros,
    profitLimitPriceMicros: ep1Prot.profitLimitPriceMicros,
  }
  const ep1EvidenceFills = [
    {
      eventId: hash({ fillEvt: 'ep1-open' }),
      accountId: candAccountId,
      symbol: ep1EntryFill.symbol,
      side: 'BUY' as const,
      brokerOrderId: ep1EntryFill.brokerOrderId,
      clientOrderId: ep1EntryFill.clientOrderId,
      intentId: ep1Submit.submitIntent.intentId,
      cycleId: ep1.decisionDocument.bindings.cycleId,
      cycleSessionDate: '2026-09-04' as const,
      intentQuantityAtoms: ep1Submit.submitIntent.quantityAtoms,
      intentSide: 'BUY' as const,
      intentClientOrderId: ep1Submit.submitIntent.clientOrderId,
      intentLimitPriceMicros: ep1Submit.submitIntent.limitPriceMicros,
      intentProtection: ep1ProtProjected,
      quantityAtoms: ep1EntryFill.quantityAtoms,
      priceAtoms: (BigInt(ep1EntryFill.priceMicros) * 1000n).toString(),
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(ep1EntryFill.observedAt)),
      occurredAt: ep1EntryFill.observedAt,
      observedAt: ep1EntryFill.observedAt,
      accountingTransaction: {
        transactionId: hash({
          schemaVersion: legacyAccountingTransactionIdSchemaVersion,
          brokerEventId: hash({ fillEvt: 'ep1-open' }),
        }),
        schemaVersion: 'bayn.accounting-transaction.v2' as const,
        brokerEventId: hash({ fillEvt: 'ep1-open' }),
        intentId: ep1Submit.submitIntent.intentId,
        accountId: candAccountId,
        symbol: ep1EntryFill.symbol,
        side: 'BUY' as const,
        quantityAtoms: ep1EntryFill.quantityAtoms,
        priceAtoms: (BigInt(ep1EntryFill.priceMicros) * 1000n).toString(),
        feeMicros: '0',
        realizedPnlMicros: '0',
        quantityDeltaAtoms: ep1EntryFill.quantityAtoms,
        occurredAt: ep1EntryFill.observedAt,
      },
      accountingReceipt: {
        receiptId: hash({ rcpt: 'ep1-open' }),
        brokerEventId: hash({ fillEvt: 'ep1-open' }),
        intentId: ep1Submit.submitIntent.intentId,
        debitMicros: ep1EntryFill.notionalMicros,
        creditMicros: ep1EntryFill.notionalMicros,
        recordedAt: ep1EntryFill.observedAt,
      },
    },
    {
      eventId: hash({ fillEvt: 'ep1-stop' }),
      accountId: candAccountId,
      symbol: ep1StopFill.symbol,
      side: 'SELL' as const,
      brokerOrderId: ep1StopFill.brokerOrderId,
      clientOrderId: ep1StopFill.clientOrderId,
      intentId: ep1Submit.submitIntent.intentId,
      cycleId: ep1.decisionDocument.bindings.cycleId,
      cycleSessionDate: '2026-09-04' as const,
      intentQuantityAtoms: ep1Submit.submitIntent.quantityAtoms,
      intentSide: 'BUY' as const,
      intentClientOrderId: ep1Submit.submitIntent.clientOrderId,
      intentLimitPriceMicros: ep1Submit.submitIntent.limitPriceMicros,
      intentProtection: ep1ProtProjected,
      quantityAtoms: ep1StopFill.quantityAtoms,
      priceAtoms: (BigInt(ep1StopFill.priceMicros) * 1000n).toString(),
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(ep1StopFill.observedAt)),
      occurredAt: ep1StopFill.observedAt,
      observedAt: ep1StopFill.observedAt,
      accountingTransaction: {
        transactionId: hash({
          schemaVersion: legacyAccountingTransactionIdSchemaVersion,
          brokerEventId: hash({ fillEvt: 'ep1-stop' }),
        }),
        schemaVersion: 'bayn.accounting-transaction.v2' as const,
        brokerEventId: hash({ fillEvt: 'ep1-stop' }),
        intentId: ep1Submit.submitIntent.intentId,
        accountId: candAccountId,
        symbol: ep1StopFill.symbol,
        side: 'SELL' as const,
        quantityAtoms: ep1StopFill.quantityAtoms,
        priceAtoms: (BigInt(ep1StopFill.priceMicros) * 1000n).toString(),
        feeMicros: '0',
        realizedPnlMicros: ep1RealizedPnl.toString(),
        quantityDeltaAtoms: `-${ep1StopFill.quantityAtoms}`,
        occurredAt: ep1StopFill.observedAt,
      },
      accountingReceipt: {
        receiptId: hash({ rcpt: 'ep1-stop' }),
        brokerEventId: hash({ fillEvt: 'ep1-stop' }),
        intentId: ep1Submit.submitIntent.intentId,
        debitMicros: ep1EntryFill.notionalMicros,
        creditMicros: ep1EntryFill.notionalMicros,
        recordedAt: ep1StopFill.observedAt,
      },
    },
  ]
  const ep1EvidenceOrders = [
    {
      eventId: hash({ ordEvt: 'ep1-parent' }),
      accountId: candAccountId,
      brokerOrderId: ep1ParentOrder.order.brokerOrderId,
      clientOrderId: ep1ParentOrder.order.clientOrderId,
      parentBrokerOrderId: null,
      intentId: ep1Submit.submitIntent.intentId,
      symbol: ep1ParentOrder.order.symbol,
      side: 'BUY' as const,
      orderType: 'LIMIT' as const,
      timeInForce: 'DAY' as const,
      quantityAtoms: ep1ParentOrder.order.quantityAtoms!,
      filledQuantityAtoms: ep1ParentOrder.order.filledQuantityAtoms,
      limitPriceMicros: ep1ParentOrder.order.limitPriceMicros ?? null,
      stopPriceMicros: null,
      occurredAt: ep1ParentOrder.order.observedAt,
      observedAt: ep1ParentOrder.order.observedAt,
    },
    {
      eventId: hash({ ordEvt: 'ep1-stop' }),
      accountId: candAccountId,
      brokerOrderId: ep1StopOrder.order.brokerOrderId,
      clientOrderId: ep1StopOrder.order.clientOrderId,
      parentBrokerOrderId: ep1ParentOrder.order.brokerOrderId,
      intentId: ep1Submit.submitIntent.intentId,
      symbol: ep1StopOrder.order.symbol,
      side: 'SELL' as const,
      orderType: 'STOP_LIMIT' as const,
      timeInForce: 'DAY' as const,
      quantityAtoms: ep1StopOrder.order.quantityAtoms!,
      filledQuantityAtoms: ep1StopOrder.order.filledQuantityAtoms,
      limitPriceMicros: ep1StopOrder.order.limitPriceMicros ?? null,
      stopPriceMicros: ep1StopOrder.order.stopPriceMicros ?? null,
      occurredAt: ep1StopOrder.order.observedAt,
      observedAt: ep1StopOrder.order.observedAt,
    },
  ]
  const afterEp1Evidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: candAccountId,
    fills: ep1EvidenceFills,
    orders: ep1EvidenceOrders,
    protectionCancels: [],
    reconciliations: [ep1.obsReconciliationRow, ep1FlatRecRow],
  }
  const cashAfterEp1 = ep1BrokerResult.state.ledger.cashMicros
  const tradedAfterEp1 = (BigInt(ep1EntryFill.notionalMicros) + BigInt(ep1StopFill.notionalMicros)).toString()

  // Episode 2: 12:00:02 EDT (16:00:02.000Z) — defining bar precedes 15:59:55Z losing stop -> STALE_ANCHOR_SKIPPED (NO_TRADE, zero orders!).
  const ep2 = await buildEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:00:02.000Z',
    cycleKey: 'fresh-anchor-ep2-stale-skip',
    cashMicros: cashAfterEp1,
    equityMicros: cashAfterEp1,
    dailyTradedNotionalMicros: tradedAfterEp1,
    priorFreshAnchorEvidence: afterEp1Evidence,
    freshAnchorControl: candFreshControl,
  })
  expect(ep2.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
  expect(ep2.decisionDocument.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
  expect(ep2.decisionDocument.targetPlan.reason).toBe(TargetPlanReason.TargetsSatisfied)
  expect(ep2.decisionDocument.orderedIntentIds).toEqual([])

  // Episode 3: 12:35:02 EDT (16:35:02.000Z) — defining bar strictly AFTER 15:59:55Z losing stop -> FRESH_ANCHOR_ALLOWED!
  const ep3 = await buildEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:35:02.000Z',
    cycleKey: 'fresh-anchor-ep3-fresh-reentry',
    cashMicros: cashAfterEp1,
    equityMicros: cashAfterEp1,
    dailyTradedNotionalMicros: tradedAfterEp1,
    priorFreshAnchorEvidence: {
      ...afterEp1Evidence,
      reconciliations: [...afterEp1Evidence.reconciliations, ep2.obsReconciliationRow],
    },
    freshAnchorControl: candFreshControl,
  })
  expect(ep3.freshAnchorEvaluation.outcome).toBe('FRESH_ANCHOR_ALLOWED')
  expect(ep3.decisionDocument.orderedIntentIds).toHaveLength(1)
  const ep3Submit = makeSubmitBundle(ep3.decisionDocument, ep3.decidedAt)

  // Run full 2-trade (Ep1 stop + Ep3 fresh re-entry TP) broker session end-to-end!
  const fullBrokerResult = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...candConfig.brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      yield* TestClock.setTime(Date.parse('2026-09-04T15:55:02.100Z'))
      yield* broker.observeEquityExecution(symbols.length)
      yield* TestClock.setTime(ep1Submit.submitMs)
      const p1 = yield* broker.mutation
        .submit(ep1Submit.submitIntent)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
      const r1 = yield* Fiber.join(p1)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:54.900Z'))
      yield* broker.observeEquityExecution(symbols.length + 1)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:55.000Z'))
      yield* broker.observeEquityExecution(symbols.length + 2)

      // Episode 2 was STALE_ANCHOR_SKIPPED -> zero orders submitted!
      // Episode 3 was FRESH_ANCHOR_ALLOWED -> submit & fill TP!
      yield* TestClock.setTime(Date.parse('2026-09-04T16:35:02.100Z'))
      yield* broker.observeEquityExecution(symbols.length + 3)
      yield* TestClock.setTime(ep3Submit.submitMs)
      const p3 = yield* broker.mutation
        .submit(ep3Submit.submitIntent)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
      const r3 = yield* Fiber.join(p3)
      yield* TestClock.setTime(Date.parse('2026-09-04T16:35:05.000Z'))
      yield* broker.observeEquityExecution(symbols.length + 4)

      for (const window of candConfig.prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return { checkpoint: yield* broker.checkpoint, r1, r3 }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
  expect(fullBrokerResult.checkpoint.state.ledger.fills).toHaveLength(4)
  const ep3EntryFill = fullBrokerResult.checkpoint.state.ledger.fills[2]!
  const ep3ProfitFill = fullBrokerResult.checkpoint.state.ledger.fills[3]!
  const ep3Prot = ep3.decisionDocument.deltaRisk[0]!.protection!
  if (ep3Prot._tag !== 'Bracket') throw new Error('Expected Bracket on ep3')
  const ep3ProtProjected = {
    _tag: 'Bracket' as const,
    stopPriceMicros: ep3Prot.stopPriceMicros,
    stopLimitPriceMicros: ep3Prot.stopLimitPriceMicros,
    profitLimitPriceMicros: ep3Prot.profitLimitPriceMicros,
  }
  const ep3RealizedPnl = BigInt(ep3ProfitFill.notionalMicros) - BigInt(ep3EntryFill.notionalMicros)
  const ep3ParentOrder = fullBrokerResult.checkpoint.state.orders.find(
    (o) => o.order.brokerOrderId === fullBrokerResult.r3.order.brokerOrderId,
  )!
  const ep3ProfitOrder = fullBrokerResult.checkpoint.state.orders.find(
    (o) => o.order.parentBrokerOrderId === ep3ParentOrder.order.brokerOrderId && o.order.orderType === 'limit',
  )!
  const fullFreshAnchorEvidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: candAccountId,
    fills: [
      ...ep1EvidenceFills,
      {
        eventId: hash({ fillEvt: 'ep3-open' }),
        accountId: candAccountId,
        symbol: ep3EntryFill.symbol,
        side: 'BUY' as const,
        brokerOrderId: ep3EntryFill.brokerOrderId,
        clientOrderId: ep3EntryFill.clientOrderId,
        intentId: ep3Submit.submitIntent.intentId,
        cycleId: ep3.decisionDocument.bindings.cycleId,
        cycleSessionDate: '2026-09-04' as const,
        intentQuantityAtoms: ep3Submit.submitIntent.quantityAtoms,
        intentSide: 'BUY' as const,
        intentClientOrderId: ep3Submit.submitIntent.clientOrderId,
        intentLimitPriceMicros: ep3Submit.submitIntent.limitPriceMicros,
        intentProtection: ep3ProtProjected,
        quantityAtoms: ep3EntryFill.quantityAtoms,
        priceAtoms: (BigInt(ep3EntryFill.priceMicros) * 1000n).toString(),
        feeMicros: '0',
        sourceTimestamp: Result.getOrThrow(sourceTimestamp(ep3EntryFill.observedAt)),
        occurredAt: ep3EntryFill.observedAt,
        observedAt: ep3EntryFill.observedAt,
        accountingTransaction: {
          transactionId: hash({
            schemaVersion: legacyAccountingTransactionIdSchemaVersion,
            brokerEventId: hash({ fillEvt: 'ep3-open' }),
          }),
          schemaVersion: 'bayn.accounting-transaction.v2' as const,
          brokerEventId: hash({ fillEvt: 'ep3-open' }),
          intentId: ep3Submit.submitIntent.intentId,
          accountId: candAccountId,
          symbol: ep3EntryFill.symbol,
          side: 'BUY' as const,
          quantityAtoms: ep3EntryFill.quantityAtoms,
          priceAtoms: (BigInt(ep3EntryFill.priceMicros) * 1000n).toString(),
          feeMicros: '0',
          realizedPnlMicros: '0',
          quantityDeltaAtoms: ep3EntryFill.quantityAtoms,
          occurredAt: ep3EntryFill.observedAt,
        },
        accountingReceipt: {
          receiptId: hash({ rcpt: 'ep3-open' }),
          brokerEventId: hash({ fillEvt: 'ep3-open' }),
          intentId: ep3Submit.submitIntent.intentId,
          debitMicros: ep3EntryFill.notionalMicros,
          creditMicros: ep3EntryFill.notionalMicros,
          recordedAt: ep3EntryFill.observedAt,
        },
      },
      {
        eventId: hash({ fillEvt: 'ep3-profit' }),
        accountId: candAccountId,
        symbol: ep3ProfitFill.symbol,
        side: 'SELL' as const,
        brokerOrderId: ep3ProfitFill.brokerOrderId,
        clientOrderId: ep3ProfitFill.clientOrderId,
        intentId: ep3Submit.submitIntent.intentId,
        cycleId: ep3.decisionDocument.bindings.cycleId,
        cycleSessionDate: '2026-09-04' as const,
        intentQuantityAtoms: ep3Submit.submitIntent.quantityAtoms,
        intentSide: 'BUY' as const,
        intentClientOrderId: ep3Submit.submitIntent.clientOrderId,
        intentLimitPriceMicros: ep3Submit.submitIntent.limitPriceMicros,
        intentProtection: ep3ProtProjected,
        quantityAtoms: ep3ProfitFill.quantityAtoms,
        priceAtoms: (BigInt(ep3ProfitFill.priceMicros) * 1000n).toString(),
        feeMicros: '0',
        sourceTimestamp: Result.getOrThrow(sourceTimestamp(ep3ProfitFill.observedAt)),
        occurredAt: ep3ProfitFill.observedAt,
        observedAt: ep3ProfitFill.observedAt,
        accountingTransaction: {
          transactionId: hash({
            schemaVersion: legacyAccountingTransactionIdSchemaVersion,
            brokerEventId: hash({ fillEvt: 'ep3-profit' }),
          }),
          schemaVersion: 'bayn.accounting-transaction.v2' as const,
          brokerEventId: hash({ fillEvt: 'ep3-profit' }),
          intentId: ep3Submit.submitIntent.intentId,
          accountId: candAccountId,
          symbol: ep3ProfitFill.symbol,
          side: 'SELL' as const,
          quantityAtoms: ep3ProfitFill.quantityAtoms,
          priceAtoms: (BigInt(ep3ProfitFill.priceMicros) * 1000n).toString(),
          feeMicros: '0',
          realizedPnlMicros: ep3RealizedPnl.toString(),
          quantityDeltaAtoms: `-${ep3ProfitFill.quantityAtoms}`,
          occurredAt: ep3ProfitFill.observedAt,
        },
        accountingReceipt: {
          receiptId: hash({ rcpt: 'ep3-profit' }),
          brokerEventId: hash({ fillEvt: 'ep3-profit' }),
          intentId: ep3Submit.submitIntent.intentId,
          debitMicros: ep3ProfitFill.notionalMicros,
          creditMicros: ep3ProfitFill.notionalMicros,
          recordedAt: ep3ProfitFill.observedAt,
        },
      },
    ],
    orders: [
      ...ep1EvidenceOrders,
      {
        eventId: hash({ ordEvt: 'ep3-parent' }),
        accountId: candAccountId,
        brokerOrderId: ep3ParentOrder.order.brokerOrderId,
        clientOrderId: ep3ParentOrder.order.clientOrderId,
        parentBrokerOrderId: null,
        intentId: ep3Submit.submitIntent.intentId,
        symbol: ep3ParentOrder.order.symbol,
        side: 'BUY' as const,
        orderType: 'LIMIT' as const,
        timeInForce: 'DAY' as const,
        quantityAtoms: ep3ParentOrder.order.quantityAtoms!,
        filledQuantityAtoms: ep3ParentOrder.order.filledQuantityAtoms,
        limitPriceMicros: ep3ParentOrder.order.limitPriceMicros ?? null,
        stopPriceMicros: null,
        occurredAt: ep3ParentOrder.order.observedAt,
        observedAt: ep3ParentOrder.order.observedAt,
      },
      {
        eventId: hash({ ordEvt: 'ep3-profit' }),
        accountId: candAccountId,
        brokerOrderId: ep3ProfitOrder.order.brokerOrderId,
        clientOrderId: ep3ProfitOrder.order.clientOrderId,
        parentBrokerOrderId: ep3ParentOrder.order.brokerOrderId,
        intentId: ep3Submit.submitIntent.intentId,
        symbol: ep3ProfitOrder.order.symbol,
        side: 'SELL' as const,
        orderType: 'LIMIT' as const,
        timeInForce: 'DAY' as const,
        quantityAtoms: ep3ProfitOrder.order.quantityAtoms!,
        filledQuantityAtoms: ep3ProfitOrder.order.filledQuantityAtoms,
        limitPriceMicros: ep3ProfitOrder.order.limitPriceMicros ?? null,
        stopPriceMicros: null,
        occurredAt: ep3ProfitOrder.order.observedAt,
        observedAt: ep3ProfitOrder.order.observedAt,
      },
    ],
    protectionCancels: [],
    reconciliations: [ep1.obsReconciliationRow, ep1FlatRecRow, ep2.obsReconciliationRow, ep3.obsReconciliationRow],
  }

  const makeAccepted = (submit: ReturnType<typeof makeSubmitBundle>, receipt: typeof fullBrokerResult.r1) =>
    Result.getOrThrow(
      makeEventResult('record-submit', {
        mutationId: submit.mutationId,
        intentId: submit.submitIntent.intentId,
        sequence: 2,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitAccepted,
        requestHash: submit.requestHash,
        consistencyDelayMs: 5_000,
        brokerOrderId: receipt.order.brokerOrderId,
        requestId: receipt.evidence.requestId,
        responseStatus: receipt.evidence.status,
        responseContentHash: receipt.evidence.contentHash,
        ...(receipt.evidence.routing === undefined ? {} : { routing: receipt.evidence.routing }),
        occurredAt: receipt.evidence.observedAt,
      }),
    )

  const allInferenceCalls = [...ep1.inferenceCalls, ...ep2.inferenceCalls, ...ep3.inferenceCalls]
  const candReport = setup.report(Candidate, fullBrokerResult.checkpoint, {
    batches: [ep1.batch, ep2.batch, ep3.batch],
    inferenceCalls: allInferenceCalls,
    decisions: [ep1.decisionDocument, ep2.decisionDocument, ep3.decisionDocument],
    mutations: [
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
        event: ep1Submit.startedEvent,
      },
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
        event: makeAccepted(ep1Submit, fullBrokerResult.r1),
      },
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep3.decisionDocument.bindings.strategyDecisionHash,
        event: ep3Submit.startedEvent,
      },
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep3.decisionDocument.bindings.strategyDecisionHash,
        event: makeAccepted(ep3Submit, fullBrokerResult.r3),
      },
    ],
    decisionAdmissions: [ep1Submit.decisionAdmission, ep3Submit.decisionAdmission],
    freshAnchorEvidence: fullFreshAnchorEvidence,
  })
  const candReportFileHash = setup.retainReport(candReport)
  const positivePayload = {
    ...setup.payload,
    evidence: {
      ...setup.payload.evidence,
      [Candidate]: {
        ...setup.payload.evidence[Candidate],
        reportFileHash: candReportFileHash,
        costs: { ...setup.payload.evidence[Candidate].costs, inferenceCalls: allInferenceCalls },
      },
    },
  }
  const registrationHash = hash(positivePayload.registration)
  const assessAsync = (...args: Parameters<typeof assess<never>>) => Effect.runPromise(Effect.result(assess(...args)))
  const positive = Result.getOrThrow(await assessAsync(positivePayload, registrationHash, setup.artifacts))
  // Synthetic fixture proves causal contract & authority binding only — NOT profitability or actual alpha comparison.
  expect(positive.scope).toBe('RESEARCH_ONLY')
  expect(positive.qualification).toBe('NOT_ASSESSED')
  expect(positive.policies.map((row) => [row.policy, row.complete])).toEqual([
    [Candidate, true],
    [Incumbent, true],
    [SizeOnly, true],
  ])
  expect(positive.policies[0]?.orderAuthority).toMatchObject({
    decisionCount: 3,
    verifiedOrderCount: 6,
    verifiedFillCount: 4,
  })

  // Adversarial 1: Omitting ep1FlatRecRow to hide the losing stop fails closed (outcome mismatch).
  const omittedFlatReport = setup.report(Candidate, fullBrokerResult.checkpoint, {
    batches: [ep1.batch, ep2.batch, ep3.batch],
    inferenceCalls: allInferenceCalls,
    decisions: [ep1.decisionDocument, ep2.decisionDocument, ep3.decisionDocument],
    mutations: candReport.mutations,
    decisionAdmissions: candReport.decisionAdmissions,
    freshAnchorEvidence: {
      ...fullFreshAnchorEvidence,
      reconciliations: [ep1.obsReconciliationRow, ep2.obsReconciliationRow, ep3.obsReconciliationRow],
    },
  })
  expect(
    Result.isFailure(
      await assessAsync(
        {
          ...positivePayload,
          evidence: {
            ...positivePayload.evidence,
            [Candidate]: {
              ...positivePayload.evidence[Candidate],
              reportFileHash: setup.retainReport(omittedFlatReport),
            },
          },
        },
        registrationHash,
        setup.artifacts,
      ),
    ),
  ).toBe(true)

  // Adversarial 2: Omitting an entry decision's sealed observation reconciliation fails anti-omission check.
  const omittedObsRecReport = setup.report(Candidate, fullBrokerResult.checkpoint, {
    batches: [ep1.batch, ep2.batch, ep3.batch],
    inferenceCalls: allInferenceCalls,
    decisions: [ep1.decisionDocument, ep2.decisionDocument, ep3.decisionDocument],
    mutations: candReport.mutations,
    decisionAdmissions: candReport.decisionAdmissions,
    freshAnchorEvidence: {
      ...fullFreshAnchorEvidence,
      reconciliations: [ep1.obsReconciliationRow, ep1FlatRecRow, ep3.obsReconciliationRow],
    },
  })
  expect(
    await assessAsync(
      {
        ...positivePayload,
        evidence: {
          ...positivePayload.evidence,
          [Candidate]: {
            ...positivePayload.evidence[Candidate],
            reportFileHash: setup.retainReport(omittedObsRecReport),
          },
        },
      },
      registrationHash,
      setup.artifacts,
    ),
  ).toMatchObject({
    failure: { message: expect.stringContaining('omits or alters a sealed entry observation reconciliation') },
  })

  // Adversarial 3: Forging ep1 stop fill's accountingTransaction.realizedPnlMicros to positive fails exact accounting reproduction.
  const forgedPnlReport = setup.report(Candidate, fullBrokerResult.checkpoint, {
    batches: [ep1.batch, ep2.batch, ep3.batch],
    inferenceCalls: allInferenceCalls,
    decisions: [ep1.decisionDocument, ep2.decisionDocument, ep3.decisionDocument],
    mutations: candReport.mutations,
    decisionAdmissions: candReport.decisionAdmissions,
    freshAnchorEvidence: {
      ...fullFreshAnchorEvidence,
      fills: fullFreshAnchorEvidence.fills.map((fill, index) =>
        index === 1 && fill.accountingTransaction !== null
          ? { ...fill, accountingTransaction: { ...fill.accountingTransaction, realizedPnlMicros: '100000' } }
          : fill,
      ),
    },
  })
  expect(
    await assessAsync(
      {
        ...positivePayload,
        evidence: {
          ...positivePayload.evidence,
          [Candidate]: { ...positivePayload.evidence[Candidate], reportFileHash: setup.retainReport(forgedPnlReport) },
        },
      },
      registrationHash,
      setup.artifacts,
    ),
  ).toMatchObject({
    failure: {
      message: expect.stringContaining('fresh-anchor accounting PnL or inventory delta fails exact reproduction'),
    },
  })

  // Adversarial 4: Missing freshAnchorEvidence on Candidate fails closed.
  const { freshAnchorEvidence: _droppedEvidence, ...reportWithoutEvidence } = candReport
  expect(
    await assessAsync(
      {
        ...positivePayload,
        evidence: {
          ...positivePayload.evidence,
          [Candidate]: {
            ...positivePayload.evidence[Candidate],
            reportFileHash: setup.retainReport(reportWithoutEvidence as typeof candReport),
          },
        },
      },
      registrationHash,
      setup.artifacts,
    ),
  ).toMatchObject({
    failure: { message: expect.stringContaining('requires account-bound replay fresh-anchor witness evidence') },
  })

  // Adversarial 5: Container attestation passes candidateFreshAnchorControl ONLY on Candidate and entrySizingControl ONLY on SizeOnly.
  const seenTargets: { policy: SizingPolicy; hasFresh: boolean; hasSizing: boolean }[] = []
  const attestedSetup = fixture(undefined, '5000000', '12:00:00.000', true)
  const attestedRegHash = hash(attestedSetup.payload.registration)
  const receipts = new Map<SizingPolicy, typeof ReplayExecutionReceiptSchema.Type>()
  const attestedEvidence = { ...attestedSetup.payload.evidence }
  for (const policy of policies) {
    const arm = attestedSetup.payload.registration.policies[policy]
    const executableSha256 = hash({ freshExec: policy })
    const passLogSha256 = hash({ freshPass: policy })
    const body = attestedSetup.report(policy, undefined, {
      executableSha256,
      passLog: {
        file: 'passes.ndjson.gz',
        encoding: 'gzip-members-json-lines-order-execution-deltas-v1',
        sha256: passLogSha256,
        records: 2,
      },
      sourceAndStrategyVerification: 'embedded',
    })
    const fileHash = attestedSetup.retainReport(body)
    attestedEvidence[policy] = { ...attestedSetup.payload.evidence[policy], reportFileHash: fileHash }
    const policyDefinitionHash = hash(sizingReplayImagePolicy(policy, arm))
    receipts.set(
      policy,
      Schema.decodeUnknownSync(
        ReplayExecutionReceiptSchema,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.replay-execution-receipt.v1',
        registrationHash: attestedRegHash,
        sourceCutHash: attestedSetup.payload.sourceReceiptHash,
        policyDefinitionHash,
        containerId: hash({ freshContainer: policy }),
        daemonIdentityHash: hash('fresh-daemon'),
        inspectionHash: hash({ freshInspect: policy }),
        capturedAt: attestedSetup.payload.asOf,
        startedAt: '2026-09-08T20:05:00.000000000Z',
        finishedAt: '2026-09-08T20:06:00.000000000Z',
        runId: body.runId,
        inputFileHash: hash({ freshInput: policy }),
        captureFileHash: attestedSetup.payload.sourceReceiptHash,
        arrivalsFileHash: body.comparisonInput.source.dataSha256,
        reportFileHash: fileHash,
        reportHash: hash(body),
        passLogFileHash: passLogSha256,
        image: {
          schemaVersion: 'bayn.replay-image-membership.v1',
          repository: arm.build.imageRepository,
          imageDigest: arm.build.imageDigest,
          platform: ReplayImagePlatform.Amd64,
          manifestDigest: `sha256:${hash({ freshManifest: policy })}`,
          configDigest: `sha256:${hash({ freshConfig: policy })}`,
          sourceRevision: arm.build.sourceRevision,
          executableSha256,
          dependencyReceiptSha256: hash({ freshDeps: policy }),
          policyDefinitionHash,
          assurance: 'REGISTERED_IMAGE_MEMBERSHIP',
          runnerAuthentication: 'NOT_ESTABLISHED_BY_IMAGE_MEMBERSHIP',
        },
        assurance: 'TRUSTED_CONTAINER_DAEMON_OBSERVATION',
        assumptions: [...replayExecutionAssumptions],
      }),
    )
  }
  const attestedVerified = Result.getOrThrow(
    assessSizingResearch(
      { ...attestedSetup.payload, evidence: attestedEvidence },
      attestedRegHash,
      attestedSetup.artifacts,
      (target) =>
        Effect.sync(() => {
          seenTargets.push({
            policy: target.policy,
            hasFresh: target.freshAnchorControl !== undefined,
            hasSizing: target.entrySizingControl !== undefined,
          })
          return receipts.get(target.policy)!
        }),
    ),
  )
  expect(
    attestedVerified.policies.every(
      (row) => row.executionAttestation.status === 'TRUSTED_CONTAINER_DAEMON_OBSERVATION',
    ),
  ).toBe(true)
  expect(seenTargets).toEqual([
    { policy: Candidate, hasFresh: true, hasSizing: false },
    { policy: Incumbent, hasFresh: false, hasSizing: false },
    { policy: SizeOnly, hasFresh: false, hasSizing: true },
  ])

  // Adversarial 6: Compiled CLI --system-assess-sizing matches positive output byte-for-byte and rejects tampered witness.
  const directory = await mkdtemp(join(tmpdir(), 'bayn-fresh-anchor-cli-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    await copyFile(await getSharedAssessmentCliPath(), join(directory, 'assessment.mjs'))
    for (const [digest, bytes] of setup.artifacts) {
      await writeFile(join(directory, digest), bytes, { flag: 'wx', mode: 0o600 })
    }
    const runCli = async (name: string, candidatePayload: typeof positivePayload) => {
      const packetPath = join(directory, `${name}.json`)
      const packet = JSON.stringify({
        payload: candidatePayload,
        artifacts: [...setup.artifacts.keys()].map((digest) => ({ sha256: digest, path: digest })),
      })
      await writeFile(packetPath, packet, { flag: 'wx', mode: 0o600 })
      return Bun.spawnSync(
        [
          'bun',
          join(directory, 'assessment.mjs'),
          '--system-assess-sizing',
          packetPath,
          '--registration-sha256',
          registrationHash,
          '--packet-sha256',
          sha256(packet),
        ],
        { env: { PATH: process.env['PATH'], HOME: directory } },
      )
    }
    const cliPositive = await runCli('fresh-anchor-positive', positivePayload)
    if (cliPositive.exitCode !== 0) throw new Error(cliPositive.stderr.toString())
    expect(JSON.parse(cliPositive.stdout.toString())).toEqual(positive)

    const forgedCli = await runCli('fresh-anchor-forged', {
      ...positivePayload,
      evidence: {
        ...positivePayload.evidence,
        [Candidate]: {
          ...positivePayload.evidence[Candidate],
          reportFileHash: setup.retainReport(forgedPnlReport),
        },
      },
    })
    expect(forgedCli.exitCode).not.toBe(0)
    expect(forgedCli.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(forgedCli.stderr.toString()).toContain(
      'fresh-anchor accounting PnL or inventory delta fails exact reproduction',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

test('fresh-anchor assessment validates causal historical stop quantities after earlier partial profit fills and rejects stale, premature or fabricated quantities', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile

  const probeSetup = fixture(undefined, '5000000', '12:00:00.000', true)
  const freshControl = probeSetup.payload.registration.candidateFreshAnchorControl
  if (freshControl === undefined) throw new Error('Expected candidateFreshAnchorControl on fixture')
  const probeAccountId = probeSetup.reportConfig(Candidate).prepared.identity.accountId
  const emptyEvidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: probeAccountId,
    fills: [],
    orders: [],
    protectionCancels: [],
    reconciliations: [],
  }
  const ep1At = '2026-09-04T15:55:02.000Z'
  const ep1Probe = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup: probeSetup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-partial-profit-ep1',
    cashMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    equityMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: emptyEvidence,
    freshAnchorControl: freshControl,
  })
  const ep1Prot = ep1Probe.decisionDocument.deltaRisk[0]?.protection
  if (ep1Prot === undefined || ep1Prot._tag !== 'Bracket') throw new Error('Expected long Bracket protection on ep1')
  const ep1EntryLimit = Number(ep1Probe.decisionDocument.deltaRisk[0]!.limitPriceMicros) / 1_000_000
  const ep1ProfitLimit = Number(ep1Prot.profitLimitPriceMicros) / 1_000_000
  const ep1StopPrice = Number(ep1Prot.stopPriceMicros) / 1_000_000
  const totalShares = Number(
    BigInt(ep1Probe.decisionDocument.targetPlan.intentTargets[0]!.quantityAtoms) / 1_000_000_000n,
  )
  expect(totalShares).toBeGreaterThanOrEqual(8)

  const openMs = Date.parse(interval.startAt)
  const profit1At = '2026-09-04T15:56:00.000Z'
  const profit2At = '2026-09-04T15:57:00.000Z'
  const stopQuoteAt = '2026-09-04T15:59:54.900Z'
  const stopTradeAt = '2026-09-04T15:59:55.000Z'
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: new Date(openMs).toISOString(),
      bid: symbol === 'AAPL' ? ep1EntryLimit - 0.1 : 100,
      ask: symbol === 'AAPL' ? ep1EntryLimit - 0.05 : 100.01,
      bidSize: 1000,
      askSize: 1000,
    })),
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:55:02.100Z',
      bid: ep1EntryLimit - 0.1,
      ask: ep1EntryLimit - 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    // Partial profit fill 1: 2 shares at profit limit -> reconcileProtectionGroups reduces stop qty by 2 shares.
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: profit1At,
      bid: ep1ProfitLimit + 0.05,
      ask: ep1ProfitLimit + 0.1,
      bidSize: 2,
      askSize: 1000,
    },
    // Partial profit fill 2: 3 shares at profit limit -> reconcileProtectionGroups reduces stop qty by 3 more shares.
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: profit2At,
      bid: ep1ProfitLimit + 0.05,
      ask: ep1ProfitLimit + 0.1,
      bidSize: 3,
      askSize: 1000,
    },
    // Losing stop fill for the remaining shares.
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: stopQuoteAt,
      bid: ep1StopPrice,
      ask: ep1StopPrice + 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    {
      kind: 'trade' as const,
      symbol: 'AAPL',
      at: stopTradeAt,
      price: ep1StopPrice,
    },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )

  const setup = fixture({ ...executionTape, tape }, '5000000000', '12:00:00.000', true)
  const candConfig = setup.reportConfig(Candidate)
  const candAccountId = candConfig.prepared.identity.accountId
  const candAuthHash = candConfig.authorityGeneration.generationHash
  const candFreshControl = setup.payload.registration.candidateFreshAnchorControl!
  const openingCash = candConfig.backtest.openingCashMicros

  const ep1 = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-partial-profit-ep1',
    cashMicros: openingCash,
    equityMicros: openingCash,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: [],
      orders: [],
      protectionCancels: [],
      reconciliations: [],
    },
    freshAnchorControl: candFreshControl,
  })
  const targetIntent = ep1.decisionDocument.targetPlan.intentTargets[0]!
  const deltaRisk = ep1.decisionDocument.deltaRisk[0]!
  const baseIntent = Result.getOrThrow(
    makeExecutionIntentFromDecodedPlan(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...targetIntent,
        notionalLimitMicros: deltaRisk.notionalLimitMicros,
        limitPriceMicros: deltaRisk.limitPriceMicros,
        ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
      },
      candAuthHash,
    ),
  )
  const submitIntent: Intent = {
    ...baseIntent,
    riskDecisionId: deltaRisk.evaluation.decision.decisionId,
    state: IntentState.IoStarted,
  }
  const requestHash = hash(Result.getOrThrow(orderRequestBody(submitIntent)))
  const mutationId = Result.getOrThrow(mutationIdResult(submitIntent.intentId, MutationOperation.Submit))
  const submitMs = Date.parse(ep1.decidedAt) + 50
  const startedAt = new Date(submitMs).toISOString()
  const startedEvent = Result.getOrThrow(
    makeEventResult('begin-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 1,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitStarted,
      requestHash,
      consistencyDelayMs: 5_000,
      occurredAt: startedAt,
    }),
  )
  const admissionMaterial = {
    eventId: startedEvent.eventId,
    decisionId: ep1.decisionDocument.contentHash,
    observedAt: startedAt,
  }
  const decisionAdmission = { ...admissionMaterial, sourceHash: hash(admissionMaterial) }

  // Run real ReplayBroker and capture real historical stop observations before profit1, after profit1, and after stop fill.
  const brokerRun = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...candConfig.brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      yield* TestClock.setTime(Date.parse('2026-09-04T15:55:02.100Z'))
      yield* broker.observeEquityExecution(symbols.length)
      yield* TestClock.setTime(submitMs)
      const pending = yield* broker.mutation.submit(submitIntent).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
      const submitReceipt = yield* Fiber.join(pending)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:55:10.000Z'))
      const snapBeforeProfit = yield* broker.snapshot
      yield* TestClock.setTime(Date.parse(profit1At))
      yield* broker.observeEquityExecution(symbols.length + 1)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:56:10.000Z'))
      const snapAfterProfit1 = yield* broker.snapshot
      yield* TestClock.setTime(Date.parse(profit2At))
      yield* broker.observeEquityExecution(symbols.length + 2)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:57:10.000Z'))
      const snapAfterProfit2 = yield* broker.snapshot
      yield* TestClock.setTime(Date.parse(stopQuoteAt))
      yield* broker.observeEquityExecution(symbols.length + 3)
      yield* TestClock.setTime(Date.parse(stopTradeAt))
      yield* broker.observeEquityExecution(symbols.length + 4)
      for (const window of candConfig.prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return {
        submitReceipt,
        snapBeforeProfit,
        snapAfterProfit1,
        snapAfterProfit2,
        terminal: yield* broker.snapshot,
        checkpoint: yield* broker.checkpoint,
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )

  expect(brokerRun.terminal.ledger.fills).toHaveLength(4)
  expect(brokerRun.terminal.ledger.positions).toHaveLength(0)
  const stopBeforeProfit = brokerRun.snapBeforeProfit.orders.find((o) => o.order.orderType === 'stop_limit')!.order
  const stopAfterProfit1 = brokerRun.snapAfterProfit1.orders.find((o) => o.order.orderType === 'stop_limit')!.order
  const stopAfterProfit2 = brokerRun.snapAfterProfit2.orders.find((o) => o.order.orderType === 'stop_limit')!.order
  const stopTerminal = brokerRun.terminal.orders.find((o) => o.order.orderType === 'stop_limit')!.order
  const parentTerminal = brokerRun.terminal.orders.find((o) => o.order.parentBrokerOrderId === undefined)!.order
  const profitTerminal = brokerRun.terminal.orders.find(
    (o) => o.order.parentBrokerOrderId !== undefined && o.order.orderType === 'limit',
  )!.order
  expect(BigInt(stopBeforeProfit.quantityAtoms)).toBe(BigInt(parentTerminal.quantityAtoms))
  expect(BigInt(stopAfterProfit1.quantityAtoms)).toBe(BigInt(parentTerminal.quantityAtoms) - 2_000_000_000n)
  expect(BigInt(stopAfterProfit2.quantityAtoms)).toBe(BigInt(parentTerminal.quantityAtoms) - 5_000_000_000n)
  expect(stopTerminal.quantityAtoms).toBe(stopAfterProfit2.quantityAtoms)
  expect(stopTerminal.filledQuantityAtoms).toBe(stopTerminal.quantityAtoms)

  const ep1ProtProjected = {
    _tag: 'Bracket' as const,
    stopPriceMicros: ep1Prot.stopPriceMicros,
    stopLimitPriceMicros: ep1Prot.stopLimitPriceMicros,
    profitLimitPriceMicros: ep1Prot.profitLimitPriceMicros,
  }
  const [entryFill, profitFill1, profitFill2, stopFill] = brokerRun.terminal.ledger.fills
  if (!entryFill || !profitFill1 || !profitFill2 || !stopFill) throw new Error('Expected 4 fills')
  const roundHalfUp = (num: bigint, den: bigint) => (num + den / 2n) / den
  let openQty = 0n
  let openCost = 0n
  const buildEvidenceFill = (fill: typeof entryFill, key: string) => {
    const qty = BigInt(fill.quantityAtoms)
    const priceAtoms = BigInt(fill.priceMicros) * 1000n
    const notional = roundHalfUp(qty * priceAtoms, 1_000_000_000_000n)
    const side = fill.side === AlpacaOrderSide.Buy ? ('BUY' as const) : ('SELL' as const)
    let realizedPnl = 0n
    let qtyDelta = qty
    let postedMicros = notional
    if (side === 'BUY') {
      openQty += qty
      openCost += notional
    } else {
      const basis = qty === openQty ? openCost : roundHalfUp(openCost * qty, openQty)
      realizedPnl = notional - basis
      qtyDelta = -qty
      postedMicros = realizedPnl >= 0n ? notional : basis
      openQty -= qty
      openCost -= basis
    }
    const eventId = hash({ partialProfitFillEvt: key })
    return {
      eventId,
      accountId: candAccountId,
      symbol: fill.symbol,
      side,
      brokerOrderId: fill.brokerOrderId,
      clientOrderId: fill.clientOrderId,
      intentId: submitIntent.intentId,
      cycleId: ep1.decisionDocument.bindings.cycleId,
      cycleSessionDate: '2026-09-04' as const,
      intentQuantityAtoms: submitIntent.quantityAtoms,
      intentSide: 'BUY' as const,
      intentClientOrderId: submitIntent.clientOrderId,
      intentLimitPriceMicros: submitIntent.limitPriceMicros,
      intentProtection: ep1ProtProjected,
      quantityAtoms: fill.quantityAtoms,
      priceAtoms: priceAtoms.toString(),
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(fill.observedAt)),
      occurredAt: fill.observedAt,
      observedAt: fill.observedAt,
      accountingTransaction: {
        transactionId: hash({
          schemaVersion: legacyAccountingTransactionIdSchemaVersion,
          brokerEventId: eventId,
        }),
        schemaVersion: 'bayn.accounting-transaction.v2' as const,
        brokerEventId: eventId,
        intentId: submitIntent.intentId,
        accountId: candAccountId,
        symbol: fill.symbol,
        side,
        quantityAtoms: fill.quantityAtoms,
        priceAtoms: priceAtoms.toString(),
        feeMicros: '0',
        realizedPnlMicros: realizedPnl.toString(),
        quantityDeltaAtoms: qtyDelta.toString(),
        occurredAt: fill.observedAt,
      },
      accountingReceipt: {
        receiptId: hash({ partialProfitRcpt: key }),
        brokerEventId: eventId,
        intentId: submitIntent.intentId,
        debitMicros: postedMicros.toString(),
        creditMicros: postedMicros.toString(),
        recordedAt: fill.observedAt,
      },
    }
  }

  const evidenceFills = [
    buildEvidenceFill(entryFill, 'open'),
    buildEvidenceFill(profitFill1, 'profit-1'),
    buildEvidenceFill(profitFill2, 'profit-2'),
    buildEvidenceFill(stopFill, 'stop'),
  ]
  const toOrderFact = (
    key: string,
    order: typeof stopTerminal,
    observedAt: string,
    overrides?: { readonly quantityAtoms?: string; readonly occurredAt?: string; readonly observedAt?: string },
  ) => ({
    eventId: hash({ partialProfitOrdEvt: key }),
    accountId: candAccountId,
    brokerOrderId: order.brokerOrderId,
    clientOrderId: order.clientOrderId,
    parentBrokerOrderId: order.parentBrokerOrderId ?? null,
    intentId: submitIntent.intentId,
    symbol: order.symbol,
    side: order.side === AlpacaOrderSide.Buy ? ('BUY' as const) : ('SELL' as const),
    orderType: order.orderType === 'stop_limit' ? ('STOP_LIMIT' as const) : ('LIMIT' as const),
    timeInForce: 'DAY' as const,
    quantityAtoms: overrides?.quantityAtoms ?? order.quantityAtoms,
    filledQuantityAtoms: order.filledQuantityAtoms,
    limitPriceMicros: order.limitPriceMicros ?? null,
    stopPriceMicros: order.stopPriceMicros ?? null,
    occurredAt: overrides?.occurredAt ?? order.updatedAt,
    observedAt: overrides?.observedAt ?? observedAt,
  })
  const baseEvidenceOrders = [
    toOrderFact('parent', parentTerminal, parentTerminal.observedAt),
    toOrderFact('profit', profitTerminal, profitTerminal.observedAt),
    // Historical stop observations across BOTH partial profit reductions plus terminal filled stop:
    toOrderFact('stop-before-profit', stopBeforeProfit, '2026-09-04T15:55:10.000Z'),
    toOrderFact('stop-after-profit-1', stopAfterProfit1, '2026-09-04T15:56:10.000Z'),
    toOrderFact('stop-after-profit-2', stopAfterProfit2, '2026-09-04T15:57:10.000Z'),
    toOrderFact('stop-terminal', stopTerminal, stopTerminal.observedAt),
  ]

  const flatRecRow = {
    reconciliationId: hash({ rec: 'partial-profit-flat', accountId: candAccountId }),
    accountId: candAccountId,
    expectedHash: hash({ flatState: 'partial-profit' }),
    observedHash: hash({ flatState: 'partial-profit' }),
    contentHash: hash({ flatContent: 'partial-profit' }),
    status: 'EXACT' as const,
    discrepancyCount: 0,
    reconciledAt: '2026-09-04T15:59:56.000Z',
    positionSnapshotId: hash({ posSnap: 'partial-profit-flat' }),
    positionSnapshotObservedAt: stopFill.observedAt,
    positionCount: 0,
    openPositionRowCount: 0,
    positions: [],
  }
  const ep2 = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:00:02.000Z',
    cycleKey: 'fresh-anchor-partial-profit-ep2-stale',
    cashMicros: brokerRun.terminal.ledger.cashMicros,
    equityMicros: brokerRun.terminal.ledger.cashMicros,
    dailyTradedNotionalMicros: brokerRun.terminal.ledger.fills
      .reduce((sum, f) => sum + BigInt(f.notionalMicros), 0n)
      .toString(),
    priorFreshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: evidenceFills,
      orders: baseEvidenceOrders,
      protectionCancels: [],
      reconciliations: [ep1.obsReconciliationRow, flatRecRow],
    },
    freshAnchorControl: candFreshControl,
  })
  expect(ep2.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')

  const acceptedEvent = Result.getOrThrow(
    makeEventResult('record-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash,
      consistencyDelayMs: 5_000,
      brokerOrderId: brokerRun.submitReceipt.order.brokerOrderId,
      requestId: brokerRun.submitReceipt.evidence.requestId,
      responseStatus: brokerRun.submitReceipt.evidence.status,
      responseContentHash: brokerRun.submitReceipt.evidence.contentHash,
      ...(brokerRun.submitReceipt.evidence.routing === undefined
        ? {}
        : { routing: brokerRun.submitReceipt.evidence.routing }),
      occurredAt: brokerRun.submitReceipt.evidence.observedAt,
    }),
  )
  const allCalls = [...ep1.inferenceCalls, ...ep2.inferenceCalls]
  const assessOrders = async (orders: typeof baseEvidenceOrders) => {
    const report = setup.report(Candidate, brokerRun.checkpoint, {
      batches: [ep1.batch, ep2.batch],
      inferenceCalls: allCalls,
      decisions: [ep1.decisionDocument, ep2.decisionDocument],
      mutations: [
        {
          authorityGenerationHash: candAuthHash,
          strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
          event: startedEvent,
        },
        {
          authorityGenerationHash: candAuthHash,
          strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
          event: acceptedEvent,
        },
      ],
      decisionAdmissions: [decisionAdmission],
      freshAnchorEvidence: {
        schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
        accountId: candAccountId,
        fills: evidenceFills,
        orders,
        protectionCancels: [],
        reconciliations: [ep1.obsReconciliationRow, flatRecRow, ep2.obsReconciliationRow],
      },
    })
    const payload = {
      ...setup.payload,
      evidence: {
        ...setup.payload.evidence,
        [Candidate]: {
          ...setup.payload.evidence[Candidate],
          reportFileHash: setup.retainReport(report),
          costs: { ...setup.payload.evidence[Candidate].costs, inferenceCalls: allCalls },
        },
      },
    }
    return Effect.runPromise(Effect.result(assess(payload, hash(payload.registration), setup.artifacts)))
  }

  // Positive: legitimate historical stop quantities across partial profit reductions pass all 3 registered policies.
  const positive = Result.getOrThrow(await assessOrders(baseEvidenceOrders))
  expect(positive.policies.map((row) => [row.policy, row.complete])).toEqual([
    [Candidate, true],
    [Incumbent, true],
    [SizeOnly, true],
  ])

  // Adversarial 1: Stale pre-reduction quantity observed strictly AFTER profit fill 1 fails closed.
  expect(
    await assessOrders([
      ...baseEvidenceOrders,
      toOrderFact('stale-stop-after-profit1', stopBeforeProfit, '2026-09-04T15:56:05.000Z', {
        quantityAtoms: stopBeforeProfit.quantityAtoms,
        occurredAt: stopBeforeProfit.updatedAt,
        observedAt: '2026-09-04T15:56:05.000Z',
      }),
    ]),
  ).toMatchObject({
    failure: { message: expect.stringContaining('fresh-anchor order evidence differs from verified broker orders') },
  })

  // Adversarial 2: Premature reduced quantity with occurredAt strictly BEFORE profit fill 1 fails closed.
  expect(
    await assessOrders([
      ...baseEvidenceOrders,
      toOrderFact('premature-stop-before-profit1', stopAfterProfit1, '2026-09-04T15:55:15.000Z', {
        quantityAtoms: stopAfterProfit1.quantityAtoms,
        occurredAt: '2026-09-04T15:55:10.000Z',
        observedAt: '2026-09-04T15:55:15.000Z',
      }),
    ]),
  ).toMatchObject({
    failure: { message: expect.stringContaining('fresh-anchor order evidence differs from verified broker orders') },
  })

  // Adversarial 3: Fabricated intermediate stop quantity that never occurred in protection-group transitions fails closed.
  expect(
    await assessOrders([
      ...baseEvidenceOrders,
      toOrderFact('fabricated-stop-qty', stopAfterProfit1, '2026-09-04T15:56:15.000Z', {
        quantityAtoms: (BigInt(parentTerminal.quantityAtoms) - 1_000_000_000n).toString(),
      }),
    ]),
  ).toMatchObject({
    failure: { message: expect.stringContaining('fresh-anchor order evidence differs from verified broker orders') },
  })
}, 45_000)

const buildNativeFreshAnchorEvidenceFills = (input: {
  readonly checkpoint: ReplayBrokerCheckpoint
  readonly accountId: string
  readonly cycleId: string
  readonly sessionDate: '2026-09-04'
  readonly submitIntent: Intent
  readonly protection: {
    readonly _tag: 'Bracket'
    readonly stopPriceMicros: string
    readonly stopLimitPriceMicros: string
    readonly profitLimitPriceMicros: string
  }
  readonly keyPrefix: string
}) => {
  const orderById = new Map(input.checkpoint.state.orders.map((entry) => [entry.order.brokerOrderId, entry.order]))
  const positionBySymbol = new Map<string, { qty: bigint; cost: bigint }>()
  return input.checkpoint.state.ledger.fills.map((ledgerFill, index) => {
    const activity = input.checkpoint.state.fills[index]
    const order = orderById.get(ledgerFill.brokerOrderId)
    if (activity === undefined || order === undefined) throw new Error('Missing replay fill activity or order')
    const normalized = Result.getOrThrow(
      fillObservation(
        activity,
        order,
        { requestId: 'replay', status: 200, contentHash: hash(activity), observedAt: order.observedAt },
        { intentId: input.submitIntent.intentId },
      ),
    )
    const eventId = hash({ nativeFreshFillEvt: input.keyPrefix, index })
    const prior = positionBySymbol.get(ledgerFill.symbol) ?? { qty: 0n, cost: 0n }
    const prepared = Result.getOrThrow(
      prepareAccounting(
        eventId,
        normalized.fill,
        { quantityAtoms: prior.qty.toString(), costMicros: prior.cost.toString() },
        1,
        ledgerFill.inventorySide === 'SHORT' ? AccountingInventorySide.Short : AccountingInventorySide.Long,
      ),
    )
    positionBySymbol.set(ledgerFill.symbol, {
      qty: prior.qty + BigInt(prepared.transaction.quantityDeltaAtoms),
      cost: prior.cost + BigInt(prepared.transaction.costBasisDeltaMicros),
    })
    const postedMicros = prepared.ledger.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n).toString()
    return {
      eventId,
      accountId: input.accountId,
      symbol: normalized.fill.symbol,
      side: normalized.fill.side,
      brokerOrderId: normalized.fill.brokerOrderId,
      clientOrderId: normalized.fill.clientOrderId,
      intentId: input.submitIntent.intentId,
      cycleId: input.cycleId,
      cycleSessionDate: input.sessionDate,
      intentQuantityAtoms: input.submitIntent.quantityAtoms,
      intentSide: input.submitIntent.side,
      intentClientOrderId: input.submitIntent.clientOrderId,
      intentLimitPriceMicros: input.submitIntent.limitPriceMicros,
      intentProtection: input.protection,
      quantityAtoms: normalized.fill.quantityAtoms,
      priceAtoms: normalized.fill.priceAtoms,
      feeMicros: normalized.fill.feeMicros,
      sourceTimestamp: normalized.sourceTimestamp,
      occurredAt: normalized.fill.occurredAt,
      observedAt: ledgerFill.observedAt,
      accountingTransaction: {
        transactionId: prepared.transaction.transactionId,
        schemaVersion: prepared.transaction.schemaVersion,
        brokerEventId: prepared.transaction.brokerEventId,
        intentId: prepared.transaction.intentId ?? null,
        accountId: prepared.transaction.accountId,
        symbol: prepared.transaction.symbol,
        side: prepared.transaction.side,
        quantityAtoms: prepared.transaction.quantityAtoms,
        priceAtoms: prepared.transaction.priceAtoms,
        feeMicros: prepared.transaction.feeMicros,
        realizedPnlMicros: prepared.transaction.realizedPnlMicros,
        quantityDeltaAtoms: prepared.transaction.quantityDeltaAtoms,
        occurredAt: prepared.transaction.occurredAt,
      },
      accountingReceipt: {
        receiptId: hash({ nativeFreshFillRcpt: input.keyPrefix, index }),
        brokerEventId: eventId,
        intentId: prepared.transaction.intentId ?? null,
        debitMicros: postedMicros,
        creditMicros: postedMicros,
        recordedAt: ledgerFill.observedAt,
      },
    }
  })
}

test('fresh-anchor assessment accepts zero-order independently blocked stale-anchor plans (sell liquidity and preflight blocks) without admitting risk or adding orders', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile

  const probeSetup = fixture(undefined, '5000000', '12:00:00.000', true)
  const freshControl = probeSetup.payload.registration.candidateFreshAnchorControl!
  const probeAccountId = probeSetup.reportConfig(Candidate).prepared.identity.accountId
  const emptyEvidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: probeAccountId,
    fills: [],
    orders: [],
    protectionCancels: [],
    reconciliations: [],
  }
  const ep1At = '2026-09-04T15:55:02.000Z'
  const ep1Probe = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup: probeSetup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-blocked-ep1',
    cashMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    equityMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: emptyEvidence,
    freshAnchorControl: freshControl,
  })
  const ep1Prot = ep1Probe.decisionDocument.deltaRisk[0]?.protection
  if (ep1Prot === undefined || ep1Prot._tag !== 'Bracket') throw new Error('Expected Bracket on ep1')
  const ep1EntryLimit = Number(ep1Probe.decisionDocument.deltaRisk[0]!.limitPriceMicros) / 1_000_000
  const ep1StopPrice = Number(ep1Prot.stopPriceMicros) / 1_000_000

  const openMs = Date.parse(interval.startAt)
  const executionTape = equityExecutionTapeFixture(interval, [
    ...symbols.map((symbol) => ({
      kind: 'quote' as const,
      symbol,
      at: new Date(openMs).toISOString(),
      bid: symbol === 'AAPL' ? ep1EntryLimit - 0.1 : 100,
      ask: symbol === 'AAPL' ? ep1EntryLimit - 0.05 : 100.01,
      bidSize: 1000,
      askSize: 1000,
    })),
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:55:02.100Z',
      bid: ep1EntryLimit - 0.1,
      ask: ep1EntryLimit - 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    {
      kind: 'quote' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:59:54.900Z',
      bid: ep1StopPrice,
      ask: ep1StopPrice + 0.05,
      bidSize: 1000,
      askSize: 1000,
    },
    {
      kind: 'trade' as const,
      symbol: 'AAPL',
      at: '2026-09-04T15:59:55.000Z',
      price: ep1StopPrice,
    },
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )

  const setup = fixture({ ...executionTape, tape }, '5000000000', '12:00:00.000', true)
  const candConfig = setup.reportConfig(Candidate)
  const candAccountId = candConfig.prepared.identity.accountId
  const candAuthHash = candConfig.authorityGeneration.generationHash
  const candFreshControl = setup.payload.registration.candidateFreshAnchorControl!
  const openingCash = candConfig.backtest.openingCashMicros

  const ep1 = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-blocked-ep1',
    cashMicros: openingCash,
    equityMicros: openingCash,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: [],
      orders: [],
      protectionCancels: [],
      reconciliations: [],
    },
    freshAnchorControl: candFreshControl,
  })
  const targetIntent = ep1.decisionDocument.targetPlan.intentTargets[0]!
  const deltaRisk = ep1.decisionDocument.deltaRisk[0]!
  const baseIntent = Result.getOrThrow(
    makeExecutionIntentFromDecodedPlan(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...targetIntent,
        notionalLimitMicros: deltaRisk.notionalLimitMicros,
        limitPriceMicros: deltaRisk.limitPriceMicros,
        ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
      },
      candAuthHash,
    ),
  )
  const submitIntent: Intent = {
    ...baseIntent,
    riskDecisionId: deltaRisk.evaluation.decision.decisionId,
    state: IntentState.IoStarted,
  }
  const requestHash = hash(Result.getOrThrow(orderRequestBody(submitIntent)))
  const mutationId = Result.getOrThrow(mutationIdResult(submitIntent.intentId, MutationOperation.Submit))
  const submitMs = Date.parse(ep1.decidedAt) + 50
  const startedAt = new Date(submitMs).toISOString()
  const startedEvent = Result.getOrThrow(
    makeEventResult('begin-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 1,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitStarted,
      requestHash,
      consistencyDelayMs: 5_000,
      occurredAt: startedAt,
    }),
  )
  const admissionMaterial = {
    eventId: startedEvent.eventId,
    decisionId: ep1.decisionDocument.contentHash,
    observedAt: startedAt,
  }
  const decisionAdmission = { ...admissionMaterial, sourceHash: hash(admissionMaterial) }

  const brokerRun = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(openMs)
      const broker = yield* makeReplayBroker({
        ...candConfig.brokerConfig,
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
      })
      yield* TestClock.setTime(Date.parse('2026-09-04T15:55:02.100Z'))
      yield* broker.observeEquityExecution(symbols.length)
      yield* TestClock.setTime(submitMs)
      const pending = yield* broker.mutation.submit(submitIntent).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
      const submitReceipt = yield* Fiber.join(pending)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:54.900Z'))
      yield* broker.observeEquityExecution(symbols.length + 1)
      yield* TestClock.setTime(Date.parse('2026-09-04T15:59:55.000Z'))
      yield* broker.observeEquityExecution(symbols.length + 2)
      for (const window of candConfig.prepared.reportingWindows) {
        yield* TestClock.setTime(Date.parse(window.closeAt))
        yield* broker.valuationAt(window.closeAt)
      }
      return { submitReceipt, checkpoint: yield* broker.checkpoint }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )

  const ep1ProtProjected = {
    _tag: 'Bracket' as const,
    stopPriceMicros: ep1Prot.stopPriceMicros,
    stopLimitPriceMicros: ep1Prot.stopLimitPriceMicros,
    profitLimitPriceMicros: ep1Prot.profitLimitPriceMicros,
  }
  const evidenceFills = buildNativeFreshAnchorEvidenceFills({
    checkpoint: brokerRun.checkpoint,
    accountId: candAccountId,
    cycleId: ep1.decisionDocument.bindings.cycleId,
    sessionDate: '2026-09-04',
    submitIntent,
    protection: ep1ProtProjected,
    keyPrefix: 'blocked-stale-ep1',
  })
  const parentOrder = brokerRun.checkpoint.state.orders.find((o) => o.order.parentBrokerOrderId === undefined)!.order
  const stopOrder = brokerRun.checkpoint.state.orders.find((o) => o.order.orderType === 'stop_limit')!.order
  const evidenceOrders = [
    {
      eventId: hash({ blockedOrd: 'parent' }),
      accountId: candAccountId,
      brokerOrderId: parentOrder.brokerOrderId,
      clientOrderId: parentOrder.clientOrderId,
      parentBrokerOrderId: null,
      intentId: submitIntent.intentId,
      symbol: parentOrder.symbol,
      side: 'BUY' as const,
      orderType: 'LIMIT' as const,
      timeInForce: 'DAY' as const,
      quantityAtoms: parentOrder.quantityAtoms,
      filledQuantityAtoms: parentOrder.filledQuantityAtoms,
      limitPriceMicros: parentOrder.limitPriceMicros ?? null,
      stopPriceMicros: null,
      occurredAt: parentOrder.observedAt,
      observedAt: parentOrder.observedAt,
    },
    {
      eventId: hash({ blockedOrd: 'stop' }),
      accountId: candAccountId,
      brokerOrderId: stopOrder.brokerOrderId,
      clientOrderId: stopOrder.clientOrderId,
      parentBrokerOrderId: parentOrder.brokerOrderId,
      intentId: submitIntent.intentId,
      symbol: stopOrder.symbol,
      side: 'SELL' as const,
      orderType: 'STOP_LIMIT' as const,
      timeInForce: 'DAY' as const,
      quantityAtoms: stopOrder.quantityAtoms,
      filledQuantityAtoms: stopOrder.filledQuantityAtoms,
      limitPriceMicros: stopOrder.limitPriceMicros ?? null,
      stopPriceMicros: stopOrder.stopPriceMicros ?? null,
      occurredAt: stopOrder.observedAt,
      observedAt: stopOrder.observedAt,
    },
  ]
  const stopFill = brokerRun.checkpoint.state.ledger.fills[1]!
  const flatRecRow = {
    reconciliationId: hash({ rec: 'blocked-stale-flat', accountId: candAccountId }),
    accountId: candAccountId,
    expectedHash: hash({ flatState: 'blocked-stale' }),
    observedHash: hash({ flatState: 'blocked-stale' }),
    contentHash: hash({ flatContent: 'blocked-stale' }),
    status: 'EXACT' as const,
    discrepancyCount: 0,
    reconciledAt: '2026-09-04T15:59:56.000Z',
    positionSnapshotId: hash({ posSnap: 'blocked-stale-flat' }),
    positionSnapshotObservedAt: stopFill.observedAt,
    positionCount: 0,
    openPositionRowCount: 0,
    positions: [],
  }
  const priorAfterEp1: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: candAccountId,
    fills: evidenceFills,
    orders: evidenceOrders,
    protectionCancels: [],
    reconciliations: [ep1.obsReconciliationRow, flatRecRow],
  }
  const tradedAfterEp1 = brokerRun.checkpoint.state.ledger.fills
    .reduce((sum, f) => sum + BigInt(f.notionalMicros), 0n)
    .toString()

  // Trigger 1A: Short stale-anchor entry with fractional <1 share displayed bid -> maximumSellQuantityAtoms='0'
  // -> native planner preserves BLOCKED/INSUFFICIENT_SELL_LIQUIDITY (zero orders, zero deltaRisk).
  const ep2SellLiquidityBlocked = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:00:02.000Z',
    cycleKey: 'fresh-anchor-blocked-sell-liquidity',
    cashMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    equityMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    dailyTradedNotionalMicros: tradedAfterEp1,
    priorFreshAnchorEvidence: priorAfterEp1,
    freshAnchorControl: candFreshControl,
    direction: 'short',
    bidSizes: { AAPL: 0.5 },
  })
  expect(ep2SellLiquidityBlocked.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
  expect(ep2SellLiquidityBlocked.decisionDocument.targetPlan).toMatchObject({
    status: TargetPlanStatus.Blocked,
    reason: TargetPlanReason.InsufficientSellLiquidity,
    intentTargets: [],
  })
  expect(ep2SellLiquidityBlocked.decisionDocument.orderedIntentIds).toEqual([])
  expect(ep2SellLiquidityBlocked.decisionDocument.deltaRisk).toEqual([])
  expect(ep2SellLiquidityBlocked.decisionDocument.riskBlock).toBeUndefined()

  // Trigger 1B: Short stale-anchor entry whose short-eligibility observation aged past 15s during inference
  // -> native planner preflight fails with BLOCKED/SHORT_POSITION_NOT_ALLOWED (zero orders, zero deltaRisk).
  const ep3PreflightBlocked = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:02:02.000Z',
    cycleKey: 'fresh-anchor-blocked-preflight',
    cashMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    equityMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    dailyTradedNotionalMicros: tradedAfterEp1,
    priorFreshAnchorEvidence: {
      ...priorAfterEp1,
      reconciliations: [...priorAfterEp1.reconciliations, ep2SellLiquidityBlocked.obsReconciliationRow],
    },
    freshAnchorControl: candFreshControl,
    direction: 'short',
    shortEligibilityAgeMs: 10_000,
    decisionLatencyMs: 5_500,
  })
  expect(ep3PreflightBlocked.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
  expect(ep3PreflightBlocked.decisionDocument.targetPlan).toMatchObject({
    status: TargetPlanStatus.Blocked,
    reason: TargetPlanReason.ShortPositionNotAllowed,
    intentTargets: [],
  })
  expect(ep3PreflightBlocked.decisionDocument.orderedIntentIds).toEqual([])
  expect(ep3PreflightBlocked.decisionDocument.deltaRisk).toEqual([])
  expect(ep3PreflightBlocked.decisionDocument.riskBlock).toBeUndefined()

  const acceptedEvent = Result.getOrThrow(
    makeEventResult('record-submit', {
      mutationId,
      intentId: submitIntent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash,
      consistencyDelayMs: 5_000,
      brokerOrderId: brokerRun.submitReceipt.order.brokerOrderId,
      requestId: brokerRun.submitReceipt.evidence.requestId,
      responseStatus: brokerRun.submitReceipt.evidence.status,
      responseContentHash: brokerRun.submitReceipt.evidence.contentHash,
      ...(brokerRun.submitReceipt.evidence.routing === undefined
        ? {}
        : { routing: brokerRun.submitReceipt.evidence.routing }),
      occurredAt: brokerRun.submitReceipt.evidence.observedAt,
    }),
  )

  const allCalls = [
    ...ep1.inferenceCalls,
    ...ep2SellLiquidityBlocked.inferenceCalls,
    ...ep3PreflightBlocked.inferenceCalls,
  ]
  const report = setup.report(Candidate, brokerRun.checkpoint, {
    batches: [ep1.batch, ep2SellLiquidityBlocked.batch, ep3PreflightBlocked.batch],
    inferenceCalls: allCalls,
    decisions: [ep1.decisionDocument, ep2SellLiquidityBlocked.decisionDocument, ep3PreflightBlocked.decisionDocument],
    mutations: [
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
        event: startedEvent,
      },
      {
        authorityGenerationHash: candAuthHash,
        strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
        event: acceptedEvent,
      },
    ],
    decisionAdmissions: [decisionAdmission],
    freshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: evidenceFills,
      orders: evidenceOrders,
      protectionCancels: [],
      reconciliations: [
        ep1.obsReconciliationRow,
        flatRecRow,
        ep2SellLiquidityBlocked.obsReconciliationRow,
        ep3PreflightBlocked.obsReconciliationRow,
      ],
    },
  })
  const payload = {
    ...setup.payload,
    evidence: {
      ...setup.payload.evidence,
      [Candidate]: {
        ...setup.payload.evidence[Candidate],
        reportFileHash: setup.retainReport(report),
        costs: { ...setup.payload.evidence[Candidate].costs, inferenceCalls: allCalls },
      },
    },
  }
  const assessed = Result.getOrThrow(
    await Effect.runPromise(Effect.result(assess(payload, hash(payload.registration), setup.artifacts))),
  )
  expect(assessed.policies.map((row) => [row.policy, row.complete])).toEqual([
    [Candidate, true],
    [Incumbent, true],
    [SizeOnly, true],
  ])
  // Exactly 3 decisions (ep1 + 2 zero-order blocked stale-anchor decisions) and still only ep1's 3 bracket orders / 2 fills.
  expect(assessed.policies[0]?.orderAuthority).toMatchObject({
    decisionCount: 3,
    verifiedOrderCount: 3,
    verifiedFillCount: 2,
  })

  // Negative control 1C: A stale-anchor selection cannot sneak through as PLANNED with non-zero orders/deltaRisk
  // (e.g. forging freshAnchorEvaluation to NO_PRIOR_LOSING_STOP on the same stale anchor -> fails closed).
  const forgedPlannedEp = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup,
    observedAt: '2026-09-04T16:00:02.000Z',
    cycleKey: 'fresh-anchor-forged-planned-stale',
    cashMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    equityMicros: brokerRun.checkpoint.state.ledger.cashMicros,
    dailyTradedNotionalMicros: tradedAfterEp1,
    priorFreshAnchorEvidence: {
      ...priorAfterEp1,
      reconciliations: [ep1.obsReconciliationRow], // omits flatRecRow so planner builds a PLANNED decision with 1 order!
    },
    freshAnchorControl: candFreshControl,
    direction: 'short',
  })
  expect(forgedPlannedEp.decisionDocument.targetPlan.status).toBe(TargetPlanStatus.Planned)
  expect(forgedPlannedEp.decisionDocument.orderedIntentIds).toHaveLength(1)
  expect(forgedPlannedEp.decisionDocument.deltaRisk).toHaveLength(1)
  const forgedPlannedCalls = [...ep1.inferenceCalls, ...forgedPlannedEp.inferenceCalls]
  const forgedPlannedReport = setup.report(Candidate, brokerRun.checkpoint, {
    batches: [ep1.batch, forgedPlannedEp.batch],
    inferenceCalls: forgedPlannedCalls,
    decisions: [ep1.decisionDocument, forgedPlannedEp.decisionDocument],
    mutations: report.mutations,
    decisionAdmissions: report.decisionAdmissions,
    freshAnchorEvidence: {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId: candAccountId,
      fills: evidenceFills,
      orders: evidenceOrders,
      protectionCancels: [],
      reconciliations: [ep1.obsReconciliationRow, flatRecRow, forgedPlannedEp.obsReconciliationRow],
    },
  })
  expect(
    await Effect.runPromise(
      Effect.result(
        assess(
          {
            ...setup.payload,
            evidence: {
              ...setup.payload.evidence,
              [Candidate]: {
                ...setup.payload.evidence[Candidate],
                reportFileHash: setup.retainReport(forgedPlannedReport),
                costs: { ...setup.payload.evidence[Candidate].costs, inferenceCalls: forgedPlannedCalls },
              },
            },
          },
          hash(setup.payload.registration),
          setup.artifacts,
        ),
      ),
    ),
  ).toMatchObject({
    failure: {
      message: expect.stringContaining('entry decision fresh-anchor evaluation does not reproduce causal evidence'),
    },
  })
}, 45_000)

test('fresh-anchor assessment enforces authoritative native equity fill fee and accounting reproduction across multi-fill stops, negative controls, and independent fee activities', async () => {
  const { interval } = controlBindingFixture().plan.controlTemplate.backtest
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile

  const probeSetup = fixture(undefined, '5000000', '12:00:00.000', true)
  const freshControl = probeSetup.payload.registration.candidateFreshAnchorControl!
  const probeAccountId = probeSetup.reportConfig(Candidate).prepared.identity.accountId
  const emptyEvidence: ReplayFreshAnchorEvidence = {
    schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
    accountId: probeAccountId,
    fills: [],
    orders: [],
    protectionCancels: [],
    reconciliations: [],
  }
  const ep1At = '2026-09-04T15:55:02.000Z'
  const ep1Probe = await buildFreshAnchorEpisodeDecision({
    policy: Candidate,
    setup: probeSetup,
    observedAt: ep1At,
    cycleKey: 'fresh-anchor-fee-probe',
    cashMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    equityMicros: probeSetup.reportConfig(Candidate).backtest.openingCashMicros,
    dailyTradedNotionalMicros: '0',
    priorFreshAnchorEvidence: emptyEvidence,
    freshAnchorControl: freshControl,
  })
  const ep1Prot = ep1Probe.decisionDocument.deltaRisk[0]?.protection
  if (ep1Prot === undefined || ep1Prot._tag !== 'Bracket') throw new Error('Expected Bracket on ep1')
  const ep1EntryLimit = Number(ep1Probe.decisionDocument.deltaRisk[0]!.limitPriceMicros) / 1_000_000
  const ep1StopPrice = Number(ep1Prot.stopPriceMicros) / 1_000_000
  const openMs = Date.parse(interval.startAt)

  const runMultiFillScenario = async (mode: 'losing' | 'profitable') => {
    const entryAsk1 = mode === 'losing' ? ep1EntryLimit - 0.05 : ep1StopPrice - 0.2
    const entryAsk2 = mode === 'losing' ? ep1EntryLimit - 0.04 : ep1StopPrice - 0.2
    const stopBid1 = ep1StopPrice
    const stopBid2 = ep1StopPrice
    const executionTape = equityExecutionTapeFixture(interval, [
      ...symbols.map((symbol) => ({
        kind: 'quote' as const,
        symbol,
        at: new Date(openMs).toISOString(),
        bid: symbol === 'AAPL' ? entryAsk1 - 0.05 : 100,
        ask: symbol === 'AAPL' ? entryAsk1 : 100.01,
        bidSize: 1000,
        askSize: 1000,
      })),
      // Entry fill 1 (partial: 4 shares)
      {
        kind: 'quote' as const,
        symbol: 'AAPL',
        at: '2026-09-04T15:55:02.100Z',
        bid: entryAsk1 - 0.05,
        ask: entryAsk1,
        bidSize: 1000,
        askSize: 4,
      },
      // Entry fill 2 (remaining shares -> activates bracket protection)
      {
        kind: 'quote' as const,
        symbol: 'AAPL',
        at: '2026-09-04T15:55:05.000Z',
        bid: entryAsk2 - 0.05,
        ask: entryAsk2,
        bidSize: 1000,
        askSize: 1000,
      },
      // Stop-zone quote 1 (partial stop bid size = 3 shares -> triggers partial STOP_LIMIT fill 1 + TAF FeeActivity 1)
      {
        kind: 'quote' as const,
        symbol: 'AAPL',
        at: '2026-09-04T15:59:54.900Z',
        bid: stopBid1,
        ask: stopBid1 + 0.05,
        bidSize: 3,
        askSize: 1000,
      },
      {
        kind: 'trade' as const,
        symbol: 'AAPL',
        at: '2026-09-04T15:59:55.000Z',
        price: ep1StopPrice,
      },
      // Stop-zone quote 2 (fills remaining STOP_LIMIT shares + TAF FeeActivity 2)
      {
        kind: 'quote' as const,
        symbol: 'AAPL',
        at: '2026-09-04T15:59:55.500Z',
        bid: stopBid2,
        ask: stopBid2 + 0.05,
        bidSize: 1000,
        askSize: 1000,
      },
    ])
    const tape = await Effect.runPromise(
      readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
        universeId,
        universeSymbolHash,
        symbols,
      }),
    )
    const setup = fixture({ ...executionTape, tape }, '5000000000', '12:00:00.000', true)
    const candConfig = setup.reportConfig(Candidate)
    const candAccountId = candConfig.prepared.identity.accountId
    const candAuthHash = candConfig.authorityGeneration.generationHash
    const candFreshControl = setup.payload.registration.candidateFreshAnchorControl!
    const openingCash = candConfig.backtest.openingCashMicros

    const ep1 = await buildFreshAnchorEpisodeDecision({
      policy: Candidate,
      setup,
      observedAt: ep1At,
      cycleKey: `fresh-anchor-fee-${mode}-ep1`,
      cashMicros: openingCash,
      equityMicros: openingCash,
      dailyTradedNotionalMicros: '0',
      priorFreshAnchorEvidence: {
        schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
        accountId: candAccountId,
        fills: [],
        orders: [],
        protectionCancels: [],
        reconciliations: [],
      },
      freshAnchorControl: candFreshControl,
    })
    const targetIntent = ep1.decisionDocument.targetPlan.intentTargets[0]!
    const deltaRisk = ep1.decisionDocument.deltaRisk[0]!
    const baseIntent = Result.getOrThrow(
      makeExecutionIntentFromDecodedPlan(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...targetIntent,
          notionalLimitMicros: deltaRisk.notionalLimitMicros,
          limitPriceMicros: deltaRisk.limitPriceMicros,
          ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
        },
        candAuthHash,
      ),
    )
    const submitIntent: Intent = {
      ...baseIntent,
      riskDecisionId: deltaRisk.evaluation.decision.decisionId,
      state: IntentState.IoStarted,
    }
    const requestHash = hash(Result.getOrThrow(orderRequestBody(submitIntent)))
    const mutationId = Result.getOrThrow(mutationIdResult(submitIntent.intentId, MutationOperation.Submit))
    const submitMs = Date.parse(ep1.decidedAt) + 50
    const startedAt = new Date(submitMs).toISOString()
    const startedEvent = Result.getOrThrow(
      makeEventResult('begin-submit', {
        mutationId,
        intentId: submitIntent.intentId,
        sequence: 1,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        requestHash,
        consistencyDelayMs: 5_000,
        occurredAt: startedAt,
      }),
    )
    const admissionMaterial = {
      eventId: startedEvent.eventId,
      decisionId: ep1.decisionDocument.contentHash,
      observedAt: startedAt,
    }
    const decisionAdmission = { ...admissionMaterial, sourceHash: hash(admissionMaterial) }

    const brokerRun = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(openMs)
        const broker = yield* makeReplayBroker({
          ...candConfig.brokerConfig,
          quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'Unexpected non-tape quote read' })),
        })
        yield* TestClock.setTime(Date.parse('2026-09-04T15:55:02.100Z'))
        yield* broker.observeEquityExecution(symbols.length)
        yield* TestClock.setTime(submitMs)
        const pending = yield* broker.mutation.submit(submitIntent).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(candConfig.brokerConfig.assumptions.latencyMs)
        const submitReceipt = yield* Fiber.join(pending)
        yield* TestClock.setTime(Date.parse('2026-09-04T15:55:05.000Z'))
        yield* broker.observeEquityExecution(symbols.length + 1)
        yield* TestClock.setTime(Date.parse('2026-09-04T15:59:54.900Z'))
        yield* broker.observeEquityExecution(symbols.length + 2)
        yield* TestClock.setTime(Date.parse('2026-09-04T15:59:55.000Z'))
        yield* broker.observeEquityExecution(symbols.length + 3)
        yield* TestClock.setTime(Date.parse('2026-09-04T15:59:55.500Z'))
        yield* broker.observeEquityExecution(symbols.length + 4)
        for (const window of candConfig.prepared.reportingWindows) {
          yield* TestClock.setTime(Date.parse(window.closeAt))
          yield* broker.valuationAt(window.closeAt)
        }
        return { submitReceipt, checkpoint: yield* broker.checkpoint }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    )

    // Multi-fill proof: 2 partial entry fills + 2 partial stop fills + independent non-zero broker FeeActivities.
    expect(brokerRun.checkpoint.state.ledger.fills).toHaveLength(4)
    expect(brokerRun.checkpoint.state.ledger.positions).toHaveLength(0)
    expect(brokerRun.checkpoint.state.fees.length).toBeGreaterThanOrEqual(1)
    expect(BigInt(brokerRun.checkpoint.state.ledger.executionFeesMicros)).toBeGreaterThan(0n)
    expect(brokerRun.checkpoint.state.fees.reduce((sum, fee) => sum - BigInt(fee.netAmountMicros), 0n)).toBe(
      BigInt(brokerRun.checkpoint.state.ledger.executionFeesMicros),
    )

    const ep1ProtProjected = {
      _tag: 'Bracket' as const,
      stopPriceMicros: ep1Prot.stopPriceMicros,
      stopLimitPriceMicros: ep1Prot.stopLimitPriceMicros,
      profitLimitPriceMicros: ep1Prot.profitLimitPriceMicros,
    }
    const evidenceFills = buildNativeFreshAnchorEvidenceFills({
      checkpoint: brokerRun.checkpoint,
      accountId: candAccountId,
      cycleId: ep1.decisionDocument.bindings.cycleId,
      sessionDate: '2026-09-04',
      submitIntent,
      protection: ep1ProtProjected,
      keyPrefix: `fee-${mode}`,
    })
    const parentOrder = brokerRun.checkpoint.state.orders.find((o) => o.order.parentBrokerOrderId === undefined)!.order
    const stopOrder = brokerRun.checkpoint.state.orders.find((o) => o.order.orderType === 'stop_limit')!.order
    const evidenceOrders = [
      {
        eventId: hash({ feeOrd: mode, leg: 'parent' }),
        accountId: candAccountId,
        brokerOrderId: parentOrder.brokerOrderId,
        clientOrderId: parentOrder.clientOrderId,
        parentBrokerOrderId: null,
        intentId: submitIntent.intentId,
        symbol: parentOrder.symbol,
        side: 'BUY' as const,
        orderType: 'LIMIT' as const,
        timeInForce: 'DAY' as const,
        quantityAtoms: parentOrder.quantityAtoms,
        filledQuantityAtoms: parentOrder.filledQuantityAtoms,
        limitPriceMicros: parentOrder.limitPriceMicros ?? null,
        stopPriceMicros: null,
        occurredAt: parentOrder.observedAt,
        observedAt: parentOrder.observedAt,
      },
      {
        eventId: hash({ feeOrd: mode, leg: 'stop' }),
        accountId: candAccountId,
        brokerOrderId: stopOrder.brokerOrderId,
        clientOrderId: stopOrder.clientOrderId,
        parentBrokerOrderId: parentOrder.brokerOrderId,
        intentId: submitIntent.intentId,
        symbol: stopOrder.symbol,
        side: 'SELL' as const,
        orderType: 'STOP_LIMIT' as const,
        timeInForce: 'DAY' as const,
        quantityAtoms: stopOrder.quantityAtoms,
        filledQuantityAtoms: stopOrder.filledQuantityAtoms,
        limitPriceMicros: stopOrder.limitPriceMicros ?? null,
        stopPriceMicros: stopOrder.stopPriceMicros ?? null,
        occurredAt: stopOrder.observedAt,
        observedAt: stopOrder.observedAt,
      },
    ]
    const lastStopFill = brokerRun.checkpoint.state.ledger.fills[3]!
    const flatRecRow = {
      reconciliationId: hash({ rec: `fee-${mode}-flat`, accountId: candAccountId }),
      accountId: candAccountId,
      expectedHash: hash({ flatState: `fee-${mode}` }),
      observedHash: hash({ flatState: `fee-${mode}` }),
      contentHash: hash({ flatContent: `fee-${mode}` }),
      status: 'EXACT' as const,
      discrepancyCount: 0,
      reconciledAt: '2026-09-04T15:59:56.000Z',
      positionSnapshotId: hash({ posSnap: `fee-${mode}-flat` }),
      positionSnapshotObservedAt: lastStopFill.observedAt,
      positionCount: 0,
      openPositionRowCount: 0,
      positions: [],
    }
    const acceptedEvent = Result.getOrThrow(
      makeEventResult('record-submit', {
        mutationId,
        intentId: submitIntent.intentId,
        sequence: 2,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitAccepted,
        requestHash,
        consistencyDelayMs: 5_000,
        brokerOrderId: brokerRun.submitReceipt.order.brokerOrderId,
        requestId: brokerRun.submitReceipt.evidence.requestId,
        responseStatus: brokerRun.submitReceipt.evidence.status,
        responseContentHash: brokerRun.submitReceipt.evidence.contentHash,
        ...(brokerRun.submitReceipt.evidence.routing === undefined
          ? {}
          : { routing: brokerRun.submitReceipt.evidence.routing }),
        occurredAt: brokerRun.submitReceipt.evidence.observedAt,
      }),
    )
    const tradedAfterEp1 = brokerRun.checkpoint.state.ledger.fills
      .reduce((sum, f) => sum + BigInt(f.notionalMicros), 0n)
      .toString()

    const assessWithFills = async (
      fillsOverride: ReplayFreshAnchorEvidence['fills'],
      ep2CycleKey: string,
      includeEp2 = true,
      checkpointOverride = brokerRun.checkpoint,
    ) => {
      const priorEvidence: ReplayFreshAnchorEvidence = {
        schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
        accountId: candAccountId,
        fills: fillsOverride,
        orders: evidenceOrders,
        protectionCancels: [],
        reconciliations: [ep1.obsReconciliationRow, flatRecRow],
      }
      const ep2 = includeEp2
        ? await buildFreshAnchorEpisodeDecision({
            policy: Candidate,
            setup,
            observedAt: '2026-09-04T16:00:02.000Z',
            cycleKey: ep2CycleKey,
            cashMicros: brokerRun.checkpoint.state.ledger.cashMicros,
            equityMicros: brokerRun.checkpoint.state.ledger.cashMicros,
            dailyTradedNotionalMicros: tradedAfterEp1,
            priorFreshAnchorEvidence: priorEvidence,
            freshAnchorControl: candFreshControl,
          })
        : undefined
      const allCalls = ep2 === undefined ? ep1.inferenceCalls : [...ep1.inferenceCalls, ...ep2.inferenceCalls]
      const report = setup.report(Candidate, checkpointOverride, {
        batches: ep2 === undefined ? [ep1.batch] : [ep1.batch, ep2.batch],
        inferenceCalls: allCalls,
        decisions: ep2 === undefined ? [ep1.decisionDocument] : [ep1.decisionDocument, ep2.decisionDocument],
        mutations: [
          {
            authorityGenerationHash: candAuthHash,
            strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
            event: startedEvent,
          },
          {
            authorityGenerationHash: candAuthHash,
            strategyDecisionHash: ep1.decisionDocument.bindings.strategyDecisionHash,
            event: acceptedEvent,
          },
        ],
        decisionAdmissions: [decisionAdmission],
        freshAnchorEvidence: {
          ...priorEvidence,
          reconciliations:
            ep2 === undefined
              ? priorEvidence.reconciliations
              : [...priorEvidence.reconciliations, ep2.obsReconciliationRow],
        },
      })
      const payload = {
        ...setup.payload,
        evidence: {
          ...setup.payload.evidence,
          [Candidate]: {
            ...setup.payload.evidence[Candidate],
            reportFileHash: setup.retainReport(report),
            costs: { ...setup.payload.evidence[Candidate].costs, inferenceCalls: allCalls },
          },
        },
      }
      return {
        ep2,
        result: await Effect.runPromise(Effect.result(assess(payload, hash(payload.registration), setup.artifacts))),
      }
    }

    return { checkpoint: brokerRun.checkpoint, evidenceFills, assessWithFills }
  }

  // 1) Multi-fill losing stop WITH real non-zero broker FeeActivities:
  //    - Positive control: native fill feeMicros='0' passes with independent broker execution fees intact.
  const losing = await runMultiFillScenario('losing')
  const losingPositive = await losing.assessWithFills(losing.evidenceFills, 'fee-losing-positive')
  expect(losingPositive.ep2?.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
  expect(losingPositive.ep2?.freshAnchorEvaluation.stopWitness?.feeMicros).toBe('0')
  expect(losingPositive.ep2?.freshAnchorEvaluation.stopWitness?.fillEventIds).toHaveLength(2)
  expect(Result.getOrThrow(losingPositive.result).policies.map((r) => [r.policy, r.complete])).toEqual([
    [Candidate, true],
    [Incumbent, true],
    [SizeOnly, true],
  ])

  //    - Fails-before Trigger 2A: Injecting the real broker FeeActivity amount onto both fill.feeMicros & tx.feeMicros
  //      of one partial stop fill distorts witness.feeMicros & witness.netRealizedPnlMicros and MUST fail closed.
  const leakedBrokerFee = (-BigInt(losing.checkpoint.state.fees[0]!.netAmountMicros)).toString()
  const leakedStopFills = losing.evidenceFills.map((fill, index) =>
    index === 3
      ? {
          ...fill,
          feeMicros: leakedBrokerFee,
          accountingTransaction: { ...fill.accountingTransaction, feeMicros: leakedBrokerFee },
        }
      : fill,
  )
  const leakedStopResult = await losing.assessWithFills(leakedStopFills, 'fee-losing-leaked-broker-fee')
  expect(leakedStopResult.ep2?.freshAnchorEvaluation.stopWitness?.feeMicros).toBe(leakedBrokerFee)
  expect(leakedStopResult.result).toMatchObject({
    failure: {
      message: expect.stringContaining('fresh-anchor fill fee differs from native replay fill normalization'),
    },
  })

  //    - Fails-before Trigger 2B: Forged feeMicros on an opening fill (not part of stopEntries) MUST fail closed.
  const forgedOpeningFillFee = losing.evidenceFills.map((fill, index) =>
    index === 0
      ? {
          ...fill,
          feeMicros: '5000',
          accountingTransaction: { ...fill.accountingTransaction, feeMicros: '5000' },
        }
      : fill,
  )
  expect((await losing.assessWithFills(forgedOpeningFillFee, 'fee-opening-forged')).result).toMatchObject({
    failure: {
      message: expect.stringContaining('fresh-anchor fill fee differs from native replay fill normalization'),
    },
  })

  //    - Fails-before Trigger 2C: Forged tx.feeMicros alone (even with fill.feeMicros='0' and no subsequent ep2) MUST fail closed.
  const forgedTxFeeOnly = losing.evidenceFills.map((fill, index) =>
    index === 3
      ? {
          ...fill,
          accountingTransaction: { ...fill.accountingTransaction, feeMicros: '5000' },
        }
      : fill,
  )
  expect((await losing.assessWithFills(forgedTxFeeOnly, 'fee-tx-only-forged', false)).result).toMatchObject({
    failure: { message: expect.stringContaining('fresh-anchor accounting fee fails exact native reproduction') },
  })

  //    - Unaccounted fill with forged fill.feeMicros (accountingTransaction=null) MUST still fail closed.
  const forgedUnaccountedFillFee = losing.evidenceFills.map((fill, index) =>
    index === 3
      ? {
          ...fill,
          feeMicros: '5000',
          accountingTransaction: null,
          accountingReceipt: null,
        }
      : fill,
  )
  expect(
    (await losing.assessWithFills(forgedUnaccountedFillFee, 'fee-unaccounted-fill-forged', false)).result,
  ).toMatchObject({
    failure: {
      message: expect.stringContaining('fresh-anchor fill fee differs from native replay fill normalization'),
    },
  })

  //    - Fails-before Trigger 2D: Phantom fee added to balanced accountingReceipt debitMicros/creditMicros MUST fail closed.
  const forgedReceiptFee = losing.evidenceFills.map((fill, index) =>
    index === 3
      ? {
          ...fill,
          accountingReceipt: {
            ...fill.accountingReceipt,
            debitMicros: (BigInt(fill.accountingReceipt.debitMicros) + 10_000n).toString(),
            creditMicros: (BigInt(fill.accountingReceipt.creditMicros) + 10_000n).toString(),
          },
        }
      : fill,
  )
  expect((await losing.assessWithFills(forgedReceiptFee, 'fee-receipt-forged')).result).toMatchObject({
    failure: { message: expect.stringContaining('fresh-anchor accounting receipt fails exact native reproduction') },
  })

  //    - Independent fee-related evidence control: Tampering with checkpoint.state.fees fails checkpoint reconstruction.
  const tamperedFeeCheckpoint = {
    ...losing.checkpoint,
    state: {
      ...losing.checkpoint.state,
      fees: losing.checkpoint.state.fees.slice(1),
    },
  }
  const { checkpointHash: _oldHash, ...tamperedFeeMaterial } = tamperedFeeCheckpoint
  expect(
    Result.isFailure(
      (
        await losing.assessWithFills(losing.evidenceFills, 'fee-checkpoint-tampered', true, {
          ...tamperedFeeMaterial,
          checkpointHash: hash(tamperedFeeMaterial),
        })
      ).result,
    ),
  ).toBe(true)

  // 2) Multi-fill PROFITABLE stop WITH real non-zero broker FeeActivities (negative control + false-losing flip!):
  //    - Negative control: gross realized PnL across both partial stop fills is strictly positive (> 0) while
  //      checkpoint.state.fees > 0. Under native replay fill normalization (feeMicros='0'), net stop PnL > 0
  //      -> NO losing stop witness -> ep2 is NO_PRIOR_LOSING_STOP!
  const profitable = await runMultiFillScenario('profitable')
  const profitableGrossPnl =
    BigInt(profitable.evidenceFills[2]!.accountingTransaction.realizedPnlMicros) +
    BigInt(profitable.evidenceFills[3]!.accountingTransaction.realizedPnlMicros)
  expect(profitableGrossPnl).toBeGreaterThan(0n)
  const profitableNegativeControl = await profitable.assessWithFills(
    profitable.evidenceFills,
    'fee-profitable-control',
    true,
  )
  expect(profitableNegativeControl.ep2?.freshAnchorEvaluation.outcome).toBe('NO_STOP_WITNESS')
  expect(profitableNegativeControl.ep2?.freshAnchorEvaluation.stopWitness).toBeNull()
  expect(Result.getOrThrow(profitableNegativeControl.result).policies.map((r) => [r.policy, r.complete])).toEqual([
    [Candidate, true],
    [Incumbent, true],
    [SizeOnly, true],
  ])

  //    - Fails-before Trigger 2E: Splitting forged fill fees across BOTH partial stop fills flips the profitable stop
  //      into a FALSE losing stop witness (netRealizedPnlMicros < 0 -> STALE_ANCHOR_SKIPPED) and MUST fail closed!
  const halfPlusLoss = profitableGrossPnl / 2n + 10_000n
  const secondLegFee = profitableGrossPnl - halfPlusLoss + 20_000n
  const flippedProfitableFills = profitable.evidenceFills.map((fill, index) => {
    const forged = index === 2 ? halfPlusLoss.toString() : index === 3 ? secondLegFee.toString() : null
    return forged === null
      ? fill
      : {
          ...fill,
          feeMicros: forged,
          accountingTransaction: { ...fill.accountingTransaction, feeMicros: forged },
        }
  })
  const flippedProfitable = await profitable.assessWithFills(flippedProfitableFills, 'fee-profitable-flipped')
  // Confirm the forged evidence genuinely tricked resolveFreshAnchorStopWitnessFromFacts into emitting STALE_ANCHOR_SKIPPED:
  expect(flippedProfitable.ep2?.freshAnchorEvaluation.outcome).toBe('STALE_ANCHOR_SKIPPED')
  expect(flippedProfitable.ep2?.freshAnchorEvaluation.stopWitness?.grossRealizedPnlMicros).toBe(
    profitableGrossPnl.toString(),
  )
  expect(flippedProfitable.ep2?.freshAnchorEvaluation.stopWitness?.feeMicros).toBe(
    (halfPlusLoss + secondLegFee).toString(),
  )
  expect(flippedProfitable.ep2?.freshAnchorEvaluation.stopWitness?.netRealizedPnlMicros).toBe('-20000')
  expect(flippedProfitable.result).toMatchObject({
    failure: {
      message: expect.stringContaining('fresh-anchor fill fee differs from native replay fill normalization'),
    },
  })
}, 60_000)
