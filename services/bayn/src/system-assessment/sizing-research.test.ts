import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { canonicalHashV1Result, sha256 } from '../hash'
import { BacktestInputV13Schema, backtestComparisonInput } from '../intraday-replay/backtest'
import { makeReplayBrokerCheckpoint } from '../intraday-replay/broker-checkpoint'
import { controlBindingFixture } from '../intraday-replay/control-binding.test-support'
import { createReplayLedger } from '../intraday-replay/ledger'
import { JevResearchPolicy } from '../jev/acceptance'
import { makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { jevInstructions } from '../jev/instructions'
import { currentEquityMarketProfile } from '../jev/markets'
import { defaultJevProtocolDocument, type JevProtocol } from '../jev/protocol'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { strictParseOptions } from '../schemas'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { qualificationCalendar } from './calendar'
import { costAttributionRule } from './cost-attribution'
import { validateProspectiveSystemRegistration } from './policy'
import { assessSizingResearch } from './sizing-research'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const fixture = () => {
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
  const arms = {
    [Candidate]: arm({ ...defaultJevProtocolDocument, horizonMinutes: 14, maximumHoldingMinutes: 14 }),
    [Incumbent]: arm(defaultJevProtocolDocument),
    [SizeOnly]: arm({ ...defaultJevProtocolDocument, maximumGrossWeight: 0.15, maximumSymbolWeight: 0.15 }),
  }
  const physical = { ...original.opening, build: arms[Incumbent].build }
  const openingFileHash = retain(JSON.stringify(physical))
  const rawCalendar = Schema.decodeUnknownSync(BacktestInputV13Schema.fields.calendar)(template.calendar)
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(rawCalendar.slice(0, 2), { start: '2026-09-04', end: '2026-09-08' }),
  )
  const { sessions } = Result.getOrThrow(qualificationCalendar(calendar))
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
  const report = (policy: (typeof policies)[number]) => {
    const selected = arms[policy]
    const backtest = Schema.decodeUnknownSync(
      BacktestInputV13Schema,
      strictParseOptions,
    )({
      ...template,
      source: original.source,
      schemaVersion: 'bayn.backtest.v13',
      alphaBaselinePreparations: [],
      policy: policy === Incumbent ? Incumbent : Candidate,
      build: selected.build,
      strategyBinding: selected.strategyBinding,
      inference: { ...template.inference, costs: inferenceRateCard },
      openingCashMicros: retainedOpeningRisk.dayStartEquityMicros,
      retainedOpeningRisk,
    })
    const comparisonInput = backtestComparisonInput(backtest)
    const runId = hash({ syntheticRun: comparisonInput })
    const brokerCheckpoint = Result.getOrThrow(
      makeReplayBrokerCheckpoint(
        {
          runId,
          sourceManifestHash: hash(original.source),
          openingCashMicros: backtest.openingCashMicros,
          protocol: { ...defaultJevProtocolDocument, ...currentEquityMarketProfile },
          assumptions,
          fractionalTrading,
          assets: [],
          calendar: rawCalendar,
        },
        {
          schemaVersion: 'bayn.simulated-broker-state.v7',
          createdAt: interval.startAt,
          runId,
          accountId: 'replay-' + runId,
          ledger: Result.getOrThrow(createReplayLedger(backtest.openingCashMicros)),
          orders: [],
          fills: [],
          fees: [],
          sessionCloses: sessions.map(({ sessionDate }) => ({
            sessionDate,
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
      runId,
      brokerCheckpoint,
      jevInstructions: { document: jevInstructions, contentHash: jevInstructionsHash },
      inference: { calls: [] },
      sessions: sessions.map(({ sessionDate }) => ({ sessionDate, completion: 'COMPLETE', issues: [] })),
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
      scenario: {
        marketSources: original.source.marketSources,
        usesEquityExecutionTape: false,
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
  return { payload, artifacts, report, retainReport, arm }
}

test('the compiled native CLI assesses three registered Jev identities with full costs and one confidence family', async () => {
  const { payload, artifacts } = fixture()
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
    const invoke = () => Bun.spawnSync(command, { env: { PATH: process.env['PATH'], HOME: directory } })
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
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test('size-only is not an entry ablation, a changed decision rule or a reused Jev identity', () => {
  const { payload, artifacts, arm } = fixture()
  const reject = (replacement: ReturnType<typeof arm>, message: string) => {
    const registration = {
      ...payload.registration,
      policies: { ...payload.registration.policies, [SizeOnly]: replacement },
    }
    expect(assessSizingResearch({ ...payload, registration }, hash(registration), artifacts)).toMatchObject({
      failure: { message: expect.stringContaining(message) },
    })
  }
  const size = payload.registration.policies[SizeOnly]
  reject(
    {
      ...size,
      strategyBinding: Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.EntryAblation,
          parameters: makeEntryAblationPolicy(defaultJevProtocolDocument),
        }),
      ),
    },
    'change only sizing weights',
  )
  reject(
    arm({ ...defaultJevProtocolDocument, horizonMinutes: 12, maximumHoldingMinutes: 12 }),
    'change only sizing weights',
  )
  const incumbent = payload.registration.policies[Incumbent]
  reject(
    {
      ...incumbent,
      build: { ...incumbent.build, imageDigest: size.build.imageDigest },
      accountBindingHash: size.accountBindingHash,
    },
    'distinct policy, build and cost identities',
  )
  reject(
    { ...size, build: { ...size.build, imageDigest: incumbent.build.imageDigest } },
    'distinct policy, build and cost identities',
  )
  expect(Result.isFailure(validateProspectiveSystemRegistration(payload.registration))).toBe(true)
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
