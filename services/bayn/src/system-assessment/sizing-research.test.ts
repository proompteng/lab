import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Fiber, Result, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide as AlpacaOrderSide, OrderStatus, TradeActivityType } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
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
import { makeExecutionIntentFromDecodedPlan } from '../execution/intents/domain'
import { legacyAuthorityGenerationV3SchemaVersion } from '../execution/legacy-wire'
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
import { controlBindingFixture } from '../intraday-replay/control-binding.test-support'
import { type EquityExecutionTape, readEquityExecutionTape } from '../intraday-replay/equity-execution-tape'
import { equityExecutionTapeFixture } from '../intraday-replay/equity-execution-tape.test-support'
import { ReplayInferenceCallSchema, type ReplayInferenceCall } from '../intraday-replay/inference-timing'
import { applyReplayFill, createReplayLedger } from '../intraday-replay/ledger'
import { makeReplayResearchMandate } from '../intraday-replay/runtime'
import { JevResearchPolicy } from '../jev/acceptance'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus } from '../jev/batch'
import { makeNativeChartEvidence } from '../jev/chart-evidence'
import { prepareJevRequest } from '../jev/contract'
import { decideJevEntry } from '../jev/decision'
import { makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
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
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type QuoteBoundTargetPlannerInput,
} from '../target-planner/index'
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

const fixture = (
  executionTape?: ReturnType<typeof equityExecutionTapeFixture> & { tape: EquityExecutionTape },
  supportBoundMicros = '5000000',
  effectiveFromLocalTime = '12:00:00.000',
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
    [Candidate]: arm({ ...defaultJevProtocolDocument, horizonMinutes: 14, maximumHoldingMinutes: 14 }),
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
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      outdir: directory,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Native assessment CLI build failed')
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
  const changedRule = arm({ ...defaultJevProtocolDocument, horizonMinutes: 12, maximumHoldingMinutes: 12 })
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
          outcome: { status: 'RECEIVED', inference: handoff.disposition.visual },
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
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      outdir: directory,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Native assessment CLI build failed')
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
      askSize: 40,
    },
    {
      kind: 'quote',
      symbol: 'AAPL',
      at: '2026-09-04T14:30:02.400Z',
      bid: 101.95,
      ask: 101.98,
      bidSize: 1000,
      askSize: 40,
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
  expect(incumbentNative.submitIntent.quantityAtoms).toBe((195n * 1_000_000_000n).toString())
  expect(sizeOnlyNative.submitIntent.quantityAtoms).toBe((164n * 1_000_000_000n).toString())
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
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      outdir: directory,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Native assessment CLI build failed')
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
