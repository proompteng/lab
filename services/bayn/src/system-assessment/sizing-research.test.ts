import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Fiber, Result, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderStatus, TradeActivityType } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { IntentState, OrderSide, OrderType, TimeInForce, type Intent } from '../execution/contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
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
import { applyReplayFill, createReplayLedger } from '../intraday-replay/ledger'
import { JevResearchPolicy } from '../jev/acceptance'
import { makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { jevInstructions } from '../jev/instructions'
import { currentEquityMarketProfile } from '../jev/markets'
import { defaultJevProtocolDocument, type JevProtocol } from '../jev/protocol'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { strictParseOptions } from '../schemas'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { qualificationCalendar } from './calendar'
import { costAttributionRule } from './cost-attribution'
import { validateProspectiveSystemRegistration } from './policy'
import { assessSizingResearch as assess } from './sizing-research'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const assessSizingResearch = (...args: Parameters<typeof assess>) => Effect.runSync(Effect.result(assess(...args)))

const fixture = (executionTape?: ReturnType<typeof equityExecutionTapeFixture> & { tape: EquityExecutionTape }) => {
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
      effectiveFromLocalTime: '12:00:00.000',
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
    const brokerConfig: ReplayBrokerEvidenceConfig = {
      ...Result.getOrThrow(backtestBrokerEvidenceConfig(prepared)),
      ...(executionTape === undefined ? {} : { equityExecutionTape: executionTape.tape }),
    }
    return { selected, backtest, prepared, brokerConfig }
  }
  const report = (policy: (typeof policies)[number], customCheckpoint?: ReplayBrokerCheckpoint) => {
    const { selected, backtest, prepared, brokerConfig } = reportConfig(policy)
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
        sourceAndStrategyVerification: 'configured',
      },
      brokerState: brokerCheckpoint.state,
      brokerCheckpoint,
      jevInstructions: { document: jevInstructions, contentHash: jevInstructionsHash },
      batches: [],
      inference: { definition: prepared.input.inference, calls: [], providerDispatchCount: 0, retainedCallCount: 0 },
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
      inferenceCalls: [],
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
          lowerMicros: '-5000000',
          upperMicros: '5000000',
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
  return { payload, artifacts, report, reportConfig, retainReport, arm }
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

test('size-only qualification enforces equity execution tape fill provenance and causality through the CLI', async () => {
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
  ])
  const tape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
      universeId,
      universeSymbolHash,
      symbols,
    }),
  )
  const { payload, artifacts, report, reportConfig, retainReport } = fixture({ ...executionTape, tape })
  const { prepared, brokerConfig } = reportConfig(SizeOnly)

  const makeIntent = (overrides: Partial<Intent>): Intent => ({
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
  const runTapeRoundTrip = () =>
    Effect.runPromise(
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
        yield* submit(makeIntent({ clientOrderId: 'sizing-buy-1' }))
        yield* TestClock.setTime(openMs + 300)
        yield* submit(
          makeIntent({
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

  const legitimateCheckpoint = await runTapeRoundTrip()
  expect(legitimateCheckpoint.state.ledger.fills).toHaveLength(2)
  expect(legitimateCheckpoint.state.ledger.positions).toEqual([])
  const executionPnlMicros = (
    BigInt(legitimateCheckpoint.state.ledger.cashMicros) - BigInt(brokerConfig.openingCashMicros)
  ).toString()

  const withCheckpoint = (checkpoint: ReplayBrokerCheckpoint) => {
    const reportFileHash = retainReport(report(SizeOnly, checkpoint))
    return {
      ...payload,
      evidence: {
        ...payload.evidence,
        [SizeOnly]: { ...payload.evidence[SizeOnly], reportFileHash },
      },
    }
  }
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
  const assessAsync = (...args: Parameters<typeof assess>) => Effect.runPromise(Effect.result(assess(...args)))

  // Positive control: genuine tape-backed fills pass qualification with intact report shape and economics.
  const positivePayload = withCheckpoint(legitimateCheckpoint)
  const positiveResult = Result.getOrThrow(await assessAsync(positivePayload, registrationHash, artifacts))
  expect(positiveResult).toMatchObject({
    schemaVersion: 'bayn.jev-sizing-research-report.v1',
    scope: 'RESEARCH_ONLY',
    qualification: 'NOT_ASSESSED',
    registrationHash,
  })
  const sizeOnlyRow = positiveResult.policies.find((row) => row.policy === SizeOnly)
  expect(sizeOnlyRow?.complete).toBe(true)
  expect(sizeOnlyRow?.sessions[0]?.executionPnlMicros).toBe(executionPnlMicros)
  expect(positiveResult.confidence).not.toBeNull()

  // Negative 1: fabricated quote source not on the equity execution tape (ledger-consistent & rehashed).
  const forgedSource = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    ledger: {
      ...state.ledger,
      fills: state.ledger.fills.map((fill, index) =>
        index === 0
          ? {
              ...fill,
              priceMicros: '98000000',
              notionalMicros: '490000000',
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
                  ? { ...execution.outcome, fillPriceMicros: '98000000', fillNotionalMicros: '490000000' }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  const forgedPayload = withCheckpoint(forgedSource)
  expect(await assessAsync(forgedPayload, registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('executable equity execution tape quote') } },
    },
  })

  // Negative 2: point-in-time causality violation citing a superseded earlier tape quote at initial arrival.
  const supersededQuote = tape.quoteAt('AAPL', openMs, null)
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
              notionalMicros: '495300000',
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
                  ? { ...execution.outcome, fillPriceMicros: '99060000', fillNotionalMicros: '495300000' }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  expect(await assessAsync(withCheckpoint(supersededFill), registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('point-in-time execution tape quote') } },
    },
  })

  // Negative 3: replay fill-rule violation (price improvement ignoring slippage on the real point-in-time quote).
  const slippageBypass = resignConsistent(legitimateCheckpoint, (state) => ({
    ...state,
    ledger: {
      ...state.ledger,
      fills: state.ledger.fills.map((fill, index) =>
        index === 0 ? { ...fill, priceMicros: '100000000', notionalMicros: '500000000' } : fill,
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
                  ? { ...execution.outcome, fillPriceMicros: '100000000', fillNotionalMicros: '500000000' }
                  : execution.outcome,
            })),
          }
        : entry,
    ),
  }))
  expect(await assessAsync(withCheckpoint(slippageBypass), registrationHash, artifacts)).toMatchObject({
    failure: {
      message: expect.stringContaining('Broker checkpoint validation failed'),
      cause: { cause: { message: expect.stringContaining('replay quote execution rules') } },
    },
  })

  // Negative 4: missing equity execution tape fails qualification whenever fills are present.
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
      const submit = (order: Intent) =>
        Effect.gen(function* () {
          const pending = yield* broker.mutation.submit(order).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(untaped.brokerConfig.assumptions.latencyMs)
          return yield* Fiber.join(pending)
        })
      yield* submit(makeIntent({ accountId: `replay-${untaped.prepared.runId}`, clientOrderId: 'untaped-buy-1' }))
      yield* TestClock.setTime(openMs + 300)
      yield* submit(
        makeIntent({
          accountId: `replay-${untaped.prepared.runId}`,
          clientOrderId: 'untaped-sell-1',
          side: OrderSide.Sell,
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
          createdAt: at(300),
        }),
      )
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

  // End-to-end compiled Node CLI proof: positive control succeeds and forged-source fill is rejected.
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
    const runCli = async (name: string, candidatePayload: typeof payload) => {
      const packetPath = join(directory, `${name}.json`)
      const packet = JSON.stringify({
        payload: candidatePayload,
        artifacts: [...artifacts.keys()].map((sha256) => ({ sha256, path: sha256 })),
      })
      await writeFile(packetPath, packet, { flag: 'wx', mode: 0o600 })
      return Bun.spawnSync(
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
    }
    const cliPositive = await runCli('positive', positivePayload)
    if (cliPositive.exitCode !== 0) throw new Error(cliPositive.stderr.toString())
    expect(JSON.parse(cliPositive.stdout.toString())).toEqual(positiveResult)

    const cliForged = await runCli('forged', forgedPayload)
    expect(cliForged.exitCode).not.toBe(0)
    expect(cliForged.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(cliForged.stderr.toString()).toContain('Broker checkpoint validation failed')
    expect(cliForged.stdout.toString() + cliForged.stderr.toString()).toContain(
      'executable equity execution tape quote',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
