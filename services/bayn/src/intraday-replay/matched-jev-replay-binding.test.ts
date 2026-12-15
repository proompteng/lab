import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Deferred, Effect, Fiber, FileSystem, Layer, Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { loadPureEtfPolicy, loadSharedJevProtocol } from '../strategy'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '../system-assessment/strategy-binding'
import { replayEntrySizingControlSchemaVersion } from '../target-planner/entry-sizing-control'
import {
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  replayFreshAnchorControlSchemaVersion,
} from '../target-planner/fresh-anchor-control'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { backtestComparisonInput, prepareBacktest, reproduceRegisteredJevBacktest } from './backtest'
import { bindControlStudyInput, controlStudyBindingClaims } from './control-binding'
import { controlBindingFixture } from './control-binding.test-support'
import {
  MatchedJevReplayArm,
  MatchedJevReplayManifestSchema,
  bindMatchedJevReplayInputs,
  matchedJevReplayArms,
  writeMatchedJevReplayInputs,
} from './matched-jev-replay-binding'
import { validateBacktestSourceReceipt } from './source'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const rehashOpening = (opening: ReturnType<typeof controlBindingFixture>['opening']) => {
  const state = opening.inputs.portfolio.brokerState
  const digest = Result.getOrThrow(reconciledStateHash(state))
  state.reconciliation = { ...state.reconciliation, expectedHash: digest, observedHash: digest }
  opening.inputs.reconciliation = state.reconciliation
}

const matchedFixture = (options?: {
  readonly pureEtfPolicy?: boolean
  readonly allocatedDataCostPerSessionMicros?: string | null
  readonly costObjective?: 'ALL_COSTS' | 'KNOWN_COST_DIAGNOSTIC'
  readonly usesEquityExecutionTape?: boolean
  readonly inferenceMode?: 'measured-providers' | 'retained-responses'
  readonly singleDec10Session?: boolean
  readonly equityShortAccount?: boolean
  readonly replicates?: {
    readonly JEV: string
    readonly INCUMBENT_JEV: string
    readonly SIZE_ONLY_JEV: string
  }
}) => {
  const base = controlBindingFixture()
  const pureEtf = options?.pureEtfPolicy ?? true
  const policy = Result.getOrThrow(
    makeExecutionRiskPolicy(
      base.plan.candidate.broker.accountId,
      defaultJevProtocolDocument.universe,
      BrokerEnvironment.Sandbox,
      pureEtf,
    ),
  )

  const plan = JSON.parse(JSON.stringify(base.plan))
  const opening = JSON.parse(JSON.stringify(base.opening))
  const exported = JSON.parse(JSON.stringify(base.exported))
  const source = JSON.parse(JSON.stringify(base.source))
  let receiptText = base.receiptText

  plan.candidate.riskPolicy = policy
  opening.inputs.policy = policy
  plan.controlTemplate.costObjective = options?.costObjective ?? 'KNOWN_COST_DIAGNOSTIC'
  plan.controlTemplate.backtest.allocatedDataCostPerSessionMicros =
    options?.allocatedDataCostPerSessionMicros === undefined ? null : options.allocatedDataCostPerSessionMicros

  const sessionDates = options?.singleDec10Session ? (['2026-12-10'] as const) : (['2026-09-04', '2026-09-08'] as const)
  if (options?.singleDec10Session) {
    const startAt = '2026-12-10T14:30:00.000Z'
    const endAt = '2026-12-10T21:00:00.000Z'
    const observedAt = '2026-12-10T14:29:59.000Z'
    const dec10RateCard = {
      schemaVersion: 'bayn.inference-rate-card.v1' as const,
      rates: [
        {
          provider: 'typesafe' as const,
          model: 'jev-1.14.0' as const,
          currency: 'USD' as const,
          source: 'https://docs.typesafe.ai/models (bayn.jev-migration-acceptance.v2 floor)',
          effectiveFrom: '2026-12-10T00:00:00.000Z',
          effectiveUntil: '2027-02-01T00:00:00.000Z',
          inputMicrosPerMillionTokens: '42000',
          outputMicrosPerMillionTokens: '0',
        },
      ],
    }
    plan.controlTemplate.backtest.interval = { startAt, endAt }
    plan.controlTemplate.backtest.calendar = [
      { session_open: '0400', session_close: '2000', date: '2026-12-10', open: '09:30', close: '16:00' },
      { session_open: '0400', session_close: '2000', date: '2026-12-11', open: '09:30', close: '16:00' },
    ]
    plan.controlTemplate.backtest.assetObservationAt = '2026-12-10T14:29:00.000Z'
    plan.controlTemplate.backtest.inference = {
      ...plan.controlTemplate.backtest.inference,
      costs: dec10RateCard,
      maximumCalls: 10_000,
    }
    opening.inputs.tradingDate = '2026-12-10'
    opening.inputs.observedAt = observedAt
    opening.inputs.authorityObservedAt = observedAt
    opening.inputs.authority.updatedAt = observedAt
    opening.inputs.portfolio.brokerState.account.observedAt = observedAt
    opening.inputs.portfolio.brokerState.positionsObservedAt = observedAt
    opening.inputs.portfolio.brokerState.ordersObservedAt = observedAt
    opening.inputs.portfolio.brokerState.reconciliation.reconciledAt = observedAt
    rehashOpening(opening)

    source.coverageStartMs = Date.parse('2026-12-10T14:00:00.000Z')
    source.coverageEndMs = Date.parse('2026-12-10T21:05:00.000Z')
    source.firstAvailableAtMs = source.coverageStartMs
    source.lastAvailableAtMs = source.coverageEndMs
    receiptText = JSON.stringify({
      schemaVersion: 'bayn.original-capture-replay-receipt.v2',
      recordedAt: '2026-12-10T21:06:00.000Z',
      origin: source.origin,
      coverageStartMs: source.coverageStartMs,
      coverageEndMs: source.coverageEndMs,
      marketSources: source.marketSources,
      positions: source.positions,
      nativeVisiblePartitions: source.nativeVisiblePartitions,
      deliveryModel: source.deliveryModel,
      sourceDataSha256: source.dataSha256,
    })
  }

  if (options?.equityShortAccount) {
    plan.controlTemplate.backtest.equityShortAccount = {
      shortingEnabled: true,
      noShorting: false,
      observedAt: plan.controlTemplate.backtest.assetObservationAt,
      sourceHash: sha256('retained short account'),
      policy: 'retained-as-of-session',
    }
  }

  const receipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
  const planText = `${JSON.stringify(plan, null, 2)}\n`
  const openingText = `${JSON.stringify(opening, null, 2)}\n`
  const boundInput = Result.getOrThrow(bindControlStudyInput(plan, openingText, exported, source, receipt))
  const boundInputText = `${JSON.stringify(boundInput, null, 2)}\n`
  const binding = {
    schemaVersion: 'bayn.control-study-binding.v1' as const,
    planSha256: sha256(planText),
    openingSha256: sha256(openingText),
    sourceReceiptSha256: receipt.contentHash,
    inputSha256: sha256(boundInputText),
    claims: controlStudyBindingClaims,
  }
  const bindingText = `${JSON.stringify(binding, null, 2)}\n`

  const protocol = Result.getOrThrow(loadSharedJevProtocol())
  const strategyBinding = Result.getOrThrow(
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
  )
  const inferenceRateCard = options?.singleDec10Session
    ? plan.controlTemplate.backtest.inference.costs
    : replayRateCardFixture({
        jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
        chart: null,
      })

  const usesEquityExecutionTape = options?.usesEquityExecutionTape ?? true
  const inferenceMode = options?.inferenceMode ?? 'measured-providers'
  const spec = {
    schemaVersion: 'bayn.matched-jev-replay-spec.v1' as const,
    strategyBinding,
    build: boundInput.backtest.build,
    inferenceRateCard,
    scenario: {
      marketSources: boundInput.backtest.source.marketSources,
      usesEquityExecutionTape,
      assumptions: boundInput.backtest.assumptions,
      cadence: boundInput.backtest.cadence,
      fractionalTrading: boundInput.backtest.fractionalTrading,
      inferenceMode,
      maximumCalls: boundInput.backtest.inference.maximumCalls,
      jevInstructionsHash: boundInput.backtest.jevInstructionsHash,
    },
    entrySizingControl: {
      schemaVersion: replayEntrySizingControlSchemaVersion,
      timeZone: 'America/New_York',
      sessions: sessionDates.map((sessionDate) => ({
        sessionDate,
        effectiveFromLocalTime: '12:00:00.000',
        scalePpm: 845_829,
      })),
    },
    freshAnchorControl: {
      schemaVersion: replayFreshAnchorControlSchemaVersion,
      definitionSha256: frozenFreshAnchorDefinitionSha256,
      timeZone: frozenFreshAnchorTimeZone,
      effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
      sessions: [...sessionDates],
    },
    ...(options?.replicates === undefined ? {} : { replicates: options.replicates }),
  }
  const specText = `${JSON.stringify(spec, null, 2)}\n`

  const equityExecutionTape = usesEquityExecutionTape
    ? {
        sha256: sha256('pinned sip tape bytes'),
        startAt: boundInput.backtest.interval.startAt,
        endAt: boundInput.backtest.interval.endAt,
      }
    : undefined

  const recording =
    inferenceMode === 'retained-responses'
      ? {
          schemaVersion: 'bayn.replay-inference-recording.v1' as const,
          sourceManifestHash: hash(boundInput.backtest.source),
          sourceRevision: boundInput.backtest.build.sourceRevision,
          strategyBehaviorHash: boundInput.backtest.build.strategyBehaviorHash,
          strategyParameterHash: boundInput.backtest.build.strategyParameterHash,
          jevInstructionsHash: boundInput.backtest.jevInstructionsHash,
          calls: [],
        }
      : undefined
  const recordingText = recording === undefined ? undefined : `${JSON.stringify(recording, null, 2)}\n`

  const pins = {
    bindingSha256: sha256(bindingText),
    boundInputSha256: binding.inputSha256,
    planSha256: binding.planSha256,
    openingSha256: binding.openingSha256,
    sourceReceiptSha256: binding.sourceReceiptSha256,
    specSha256: sha256(specText),
  }

  return {
    plan,
    opening,
    exported,
    source,
    receipt,
    receiptText,
    boundInput,
    binding,
    spec,
    pins,
    equityExecutionTape,
    inferenceRecording:
      recording !== undefined && recordingText !== undefined
        ? { raw: recording, fileSha256: sha256(recordingText) }
        : undefined,
    strategyBinding,
  }
}

test('materializes all three v13 Jev arms from genuine control:bind output with unknown operating expenses retained as null', () => {
  const x = matchedFixture({ pureEtfPolicy: true, allocatedDataCostPerSessionMicros: null, equityShortAccount: true })
  const result = Result.getOrThrow(
    bindMatchedJevReplayInputs({
      rawBinding: x.binding,
      rawBoundInput: x.boundInput,
      rawPlan: x.plan,
      rawOpening: x.opening,
      rawSpec: x.spec,
      sourceReceipt: x.receipt,
      pins: x.pins,
      ...(x.equityExecutionTape === undefined ? {} : { equityExecutionTape: x.equityExecutionTape }),
    }),
  )

  expect(result.allocatedDataCostPerSessionMicros).toBeNull()
  expect(result.costObjective).toBe('KNOWN_COST_DIAGNOSTIC')
  expect(result.retainedOpeningRisk).toEqual({
    accountId: x.opening.broker.accountId,
    policyHash: hash(x.opening.inputs.policy),
    evidenceSha256: x.pins.openingSha256,
    observedAt: x.opening.inputs.observedAt,
    dayStartEquityMicros: x.opening.inputs.dayStartEquityMicros,
    peakEquityMicros: x.opening.inputs.peakEquityMicros,
    dailyTradedNotionalMicros: '0',
  })

  const runIds = new Set<string>()
  const accounts = new Set<string>()
  const comparisonHashes = new Set<string>()
  const commonCuts = new Set<string>()
  for (const arm of matchedJevReplayArms) {
    const entry = result.arms[arm]
    expect(entry.input.schemaVersion).toBe('bayn.backtest.v13')
    expect(entry.input.latencyStress).toBeNull()
    expect(entry.input.alphaBaselinePreparations).toEqual([])
    expect(entry.input.regularSessionReporting).toBe(true)
    expect(entry.input.allocatedDataCostPerSessionMicros).toBeNull()
    expect(entry.input.openingCashMicros).toBe(x.opening.inputs.portfolio.brokerState.account.cashMicros)
    expect(entry.input.retainedOpeningRisk).toEqual(result.retainedOpeningRisk)
    expect(entry.input.equityExecutionTape).toEqual(x.equityExecutionTape)
    expect(entry.input.equityShortAccount).toEqual(x.boundInput.backtest.equityShortAccount)
    expect(entry.input.assumptions).toEqual(x.boundInput.backtest.assumptions)
    expect(entry.input.cadence).toEqual(x.boundInput.backtest.cadence)
    expect(entry.input.interval).toEqual(x.boundInput.backtest.interval)
    expect(entry.input.source).toEqual(x.boundInput.backtest.source)
    expect(entry.input.build).toEqual(x.opening.build)
    expect(entry.input.strategyBinding).toEqual(x.strategyBinding)

    if (arm === MatchedJevReplayArm.Candidate) {
      expect(entry.policy).toBe(JevResearchPolicy.Candidate)
      expect(entry.input.policy).toBe(JevResearchPolicy.Candidate)
      expect(entry.input.freshAnchorControl).toEqual(x.spec.freshAnchorControl)
      expect(entry.input.entrySizingControl).toBeUndefined()
    } else if (arm === MatchedJevReplayArm.Incumbent) {
      expect(entry.policy).toBe(JevResearchPolicy.Incumbent)
      expect(entry.input.policy).toBe(JevResearchPolicy.Incumbent)
      expect(entry.input.freshAnchorControl).toBeUndefined()
      expect(entry.input.entrySizingControl).toBeUndefined()
    } else {
      expect(entry.policy).toBe(JevResearchPolicy.Incumbent)
      expect(entry.input.policy).toBe(JevResearchPolicy.Incumbent)
      expect(entry.input.entrySizingControl).toEqual(x.spec.entrySizingControl)
      expect(entry.input.freshAnchorControl).toBeUndefined()
    }

    const prepared = Result.getOrThrow(prepareBacktest(entry.input, x.receipt))
    if (x.strategyBinding.engine !== ResearchStrategyEngine.Jev) throw new Error('Expected Jev binding')
    const reproduced = Result.getOrThrow(
      reproduceRegisteredJevBacktest(entry.input, x.receipt, x.strategyBinding.parameters),
    )
    expect(prepared.runId).toBe(entry.runId)
    expect(reproduced.runId).toBe(entry.runId)
    expect(canonicalJsonEqualV1(prepared.input, reproduced.input)).toBeTrue()
    expect(prepared.openingRisk?.peakEquityMicros).toBe(x.opening.inputs.peakEquityMicros)

    const comparison = backtestComparisonInput(entry.input)
    if (comparison.schemaVersion !== 'bayn.backtest.v13') throw new Error('Expected v13 comparison input')
    const {
      build: _b,
      policy: _p,
      strategyBinding: _s,
      inference: _i,
      entrySizingControl: _e,
      freshAnchorControl: _f,
      ...cut
    } = comparison
    runIds.add(entry.runId)
    accounts.add(entry.simulatedAccountId)
    comparisonHashes.add(entry.comparisonInputHash)
    commonCuts.add(hash(cut))
  }

  expect(runIds.size).toBe(3)
  expect(accounts.size).toBe(3)
  expect(comparisonHashes.size).toBe(3)
  expect(commonCuts.size).toBe(1)
  expect([...commonCuts][0]).toBe(result.commonCutHash)
})

test('materializes the Dec 10 single-session pilot shape with frozen controls, explicit replicates, and retained-responses mode', () => {
  const replicates = {
    JEV: 'pilot-2026-12-10-jev',
    INCUMBENT_JEV: 'pilot-2026-12-10-incumbent',
    SIZE_ONLY_JEV: 'pilot-2026-12-10-size-only',
  }
  const x = matchedFixture({
    singleDec10Session: true,
    pureEtfPolicy: true,
    allocatedDataCostPerSessionMicros: null,
    usesEquityExecutionTape: true,
    inferenceMode: 'retained-responses',
    replicates,
  })
  const bound = Result.getOrThrow(
    bindMatchedJevReplayInputs({
      rawBinding: x.binding,
      rawBoundInput: x.boundInput,
      rawPlan: x.plan,
      rawOpening: x.opening,
      rawSpec: x.spec,
      sourceReceipt: x.receipt,
      pins: x.pins,
      ...(x.equityExecutionTape === undefined ? {} : { equityExecutionTape: x.equityExecutionTape }),
      ...(x.inferenceRecording === undefined ? {} : { inferenceRecording: x.inferenceRecording }),
    }),
  )

  expect(bound.reportingWindows).toEqual([
    { date: '2026-12-10', openAt: '2026-12-10T14:30:00.000Z', closeAt: '2026-12-10T21:00:00.000Z' },
  ])
  expect(bound.arms[MatchedJevReplayArm.Candidate].input.replicate).toBe(replicates.JEV)
  expect(bound.arms[MatchedJevReplayArm.Incumbent].input.replicate).toBe(replicates.INCUMBENT_JEV)
  expect(bound.arms[MatchedJevReplayArm.SizeOnly].input.replicate).toBe(replicates.SIZE_ONLY_JEV)
  expect(bound.arms[MatchedJevReplayArm.Candidate].input.inference.mode).toBe('retained-responses')
  expect(bound.upstream.inferenceRecordingFileSha256).toBe(x.inferenceRecording?.fileSha256 ?? null)
})

test('supports ALL_COSTS priced allocation and tape-free scenarios when declared explicitly', () => {
  const x = matchedFixture({
    costObjective: 'ALL_COSTS',
    allocatedDataCostPerSessionMicros: '1000000',
    usesEquityExecutionTape: false,
  })
  const bound = Result.getOrThrow(
    bindMatchedJevReplayInputs({
      rawBinding: x.binding,
      rawBoundInput: x.boundInput,
      rawPlan: x.plan,
      rawOpening: x.opening,
      rawSpec: x.spec,
      sourceReceipt: x.receipt,
      pins: x.pins,
    }),
  )
  expect(bound.allocatedDataCostPerSessionMicros).toBe('1000000')
  expect(bound.upstream.equityExecutionTape).toBeNull()
  expect(bound.arms[MatchedJevReplayArm.Incumbent].input.equityExecutionTape).toBeUndefined()
  expect(bound.arms[MatchedJevReplayArm.Incumbent].input.allocatedDataCostPerSessionMicros).toBe('1000000')
})

test.each([
  'binding plan pin mismatch',
  'binding opening pin mismatch',
  'binding source receipt pin mismatch',
  'binding input pin mismatch',
  'non-original capture receipt',
  'tampered bound opening cash',
  'tampered bound data cost',
  'non-flat opening position',
  'non-Jev strategy binding',
  'mismatched spec assumptions',
  'mismatched spec tariff',
  'missing required equity tape',
  'unexpected equity tape',
  'tape interval too short',
  'out-of-session entry sizing control',
  'boundary cutoff entry sizing control',
  'tampered fresh-anchor definition hash',
  'missing session in fresh-anchor control',
  'duplicate arm replicates',
  'retained-responses without recording',
  'measured-providers with recording',
] as const)('rejects %s fail-closed', (fault) => {
  const x = matchedFixture({
    usesEquityExecutionTape: fault !== 'unexpected equity tape',
    inferenceMode: fault === 'retained-responses without recording' ? 'retained-responses' : 'measured-providers',
  })
  const req = {
    rawBinding: JSON.parse(JSON.stringify(x.binding)),
    rawBoundInput: JSON.parse(JSON.stringify(x.boundInput)),
    rawPlan: JSON.parse(JSON.stringify(x.plan)),
    rawOpening: JSON.parse(JSON.stringify(x.opening)),
    rawSpec: JSON.parse(JSON.stringify(x.spec)),
    sourceReceipt: x.receipt,
    pins: { ...x.pins },
    equityExecutionTape: x.equityExecutionTape === undefined ? undefined : { ...x.equityExecutionTape },
    inferenceRecording: x.inferenceRecording,
  }

  switch (fault) {
    case 'binding plan pin mismatch':
      req.pins.planSha256 = sha256('wrong plan')
      break
    case 'binding opening pin mismatch':
      req.pins.openingSha256 = sha256('wrong opening')
      break
    case 'binding source receipt pin mismatch':
      req.pins.sourceReceiptSha256 = sha256('wrong receipt')
      break
    case 'binding input pin mismatch':
      req.pins.boundInputSha256 = sha256('wrong input')
      break
    case 'non-original capture receipt': {
      const text = JSON.stringify({
        schemaVersion: 'bayn.replay-source-capture.v2',
        capturedAt: new Date(x.source.coverageEndMs + 1).toISOString(),
        origin: x.source.origin,
        coverageStartMs: x.source.coverageStartMs,
        coverageEndMs: x.source.coverageEndMs,
        marketSources: x.source.marketSources,
        positions: x.source.positions,
      })
      const digest = sha256(text)
      req.sourceReceipt = Result.getOrThrow(validateBacktestSourceReceipt(text, digest))
      req.rawBinding.sourceReceiptSha256 = digest
      req.pins.sourceReceiptSha256 = digest
      break
    }
    case 'tampered bound opening cash':
      req.rawBoundInput.backtest.openingCashMicros = '1'
      break
    case 'tampered bound data cost':
      req.rawBoundInput.backtest.allocatedDataCostPerSessionMicros = '0'
      break
    case 'non-flat opening position':
      req.rawOpening.inputs.portfolio.brokerState.positions = [
        {
          symbol: 'AAPL',
          assetClass: 'us_equity',
          quantityAtoms: '1000000',
          averageEntryPriceMicros: '100000000',
          marketValueMicros: '100000000',
          unrealizedPnlMicros: '0',
          observedAt: req.rawOpening.inputs.observedAt,
        },
      ]
      rehashOpening(req.rawOpening)
      break
    case 'non-Jev strategy binding': {
      const pureEtfBinding = Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.PureEtf,
          parameters: Result.getOrThrow(loadPureEtfPolicy()),
        }),
      )
      ;(req.rawSpec as Record<string, unknown>)['strategyBinding'] = pureEtfBinding
      break
    }
    case 'mismatched spec assumptions':
      req.rawSpec.scenario.assumptions.latencyMs += 1
      break
    case 'mismatched spec tariff':
      req.rawSpec.inferenceRateCard.rates[0].inputMicrosPerMillionTokens = '42001'
      break
    case 'missing required equity tape':
      req.equityExecutionTape = undefined
      break
    case 'unexpected equity tape':
      req.equityExecutionTape = {
        sha256: sha256('unexpected tape'),
        startAt: x.boundInput.backtest.interval.startAt,
        endAt: x.boundInput.backtest.interval.endAt,
      }
      break
    case 'tape interval too short':
      if (req.equityExecutionTape !== undefined) req.equityExecutionTape.startAt = '2026-09-04T13:30:01.000Z'
      break
    case 'out-of-session entry sizing control':
      req.rawSpec.entrySizingControl.sessions = [
        { sessionDate: '2026-12-10', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
      ]
      break
    case 'boundary cutoff entry sizing control':
      req.rawSpec.entrySizingControl.sessions[0] = {
        sessionDate: '2026-09-04',
        effectiveFromLocalTime: '09:30:00.000',
        scalePpm: 845_829,
      }
      break
    case 'tampered fresh-anchor definition hash':
      ;(req.rawSpec.freshAnchorControl as Record<string, unknown>)['definitionSha256'] = '0'.repeat(64)
      break
    case 'missing session in fresh-anchor control':
      req.rawSpec.freshAnchorControl.sessions = ['2026-09-04']
      break
    case 'duplicate arm replicates':
      req.rawSpec.replicates = { JEV: 'same', INCUMBENT_JEV: 'same', SIZE_ONLY_JEV: 'other' }
      break
    case 'retained-responses without recording':
      req.inferenceRecording = undefined
      break
    case 'measured-providers with recording':
      req.inferenceRecording = {
        raw: {
          schemaVersion: 'bayn.replay-inference-recording.v1',
          sourceManifestHash: hash(x.boundInput.backtest.source),
          sourceRevision: x.boundInput.backtest.build.sourceRevision,
          strategyBehaviorHash: x.boundInput.backtest.build.strategyBehaviorHash,
          strategyParameterHash: x.boundInput.backtest.build.strategyParameterHash,
          jevInstructionsHash: x.boundInput.backtest.jevInstructionsHash,
          calls: [],
        },
        fileSha256: sha256('unexpected recording'),
      }
      break
  }

  const outcome = bindMatchedJevReplayInputs({
    rawBinding: req.rawBinding,
    rawBoundInput: req.rawBoundInput,
    rawPlan: req.rawPlan,
    rawOpening: req.rawOpening,
    rawSpec: req.rawSpec,
    sourceReceipt: req.sourceReceipt,
    pins: req.pins,
    ...(req.equityExecutionTape === undefined ? {} : { equityExecutionTape: req.equityExecutionTape }),
    ...(req.inferenceRecording === undefined ? {} : { inferenceRecording: req.inferenceRecording }),
  })
  expect(Result.isFailure(outcome)).toBeTrue()
})

test('writeMatchedJevReplayInputs publishes private synced files atomically and refuses overwrite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-matched-jev-write-'))
  try {
    const x = matchedFixture({ singleDec10Session: true, allocatedDataCostPerSessionMicros: null })
    const bound = Result.getOrThrow(
      bindMatchedJevReplayInputs({
        rawBinding: x.binding,
        rawBoundInput: x.boundInput,
        rawPlan: x.plan,
        rawOpening: x.opening,
        rawSpec: x.spec,
        sourceReceipt: x.receipt,
        pins: x.pins,
        ...(x.equityExecutionTape === undefined ? {} : { equityExecutionTape: x.equityExecutionTape }),
      }),
    )
    const output = join(root, 'arms')
    const published = await Effect.runPromise(
      writeMatchedJevReplayInputs(output, bound).pipe(Effect.provide(NodeServices.layer)),
    )
    expect(statSync(output).mode & 0o777).toBe(0o700)
    expect(existsSync(join(output, 'manifest.json.tmp'))).toBeFalse()
    const manifestText = readFileSync(join(output, 'manifest.json'), 'utf8')
    expect(sha256(manifestText)).toBe(published.manifestSha256)
    const manifest = Schema.decodeUnknownSync(MatchedJevReplayManifestSchema)(JSON.parse(manifestText))
    expect(manifest.scope).toBe('OFFLINE_REPLAY_INPUT_MATERIALIZATION_ONLY')
    expect(manifest.qualification).toBe('NOT_ASSESSED')
    expect(manifest.promotionAuthority).toBe('NONE')
    expect(manifest.allocatedDataCostPerSessionMicros).toBeNull()
    expect(manifest.operatingExpensesStatus).toBe('UNKNOWN')
    for (const file of ['jev.json', 'incumbent-jev.json', 'size-only-jev.json', 'manifest.json']) {
      expect(statSync(join(output, file)).mode & 0o777).toBe(0o600)
    }
    for (const arm of matchedJevReplayArms) {
      const armMeta = manifest.arms[arm]
      const text = readFileSync(join(output, armMeta.file), 'utf8')
      expect(sha256(text)).toBe(armMeta.fileSha256)
    }

    const repeat = await Effect.runPromiseExit(
      writeMatchedJevReplayInputs(output, bound).pipe(Effect.provide(NodeServices.layer)),
    )
    expect(repeat._tag).toBe('Failure')
    expect(readFileSync(join(output, 'manifest.json'), 'utf8')).toBe(manifestText)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('writeMatchedJevReplayInputs propagates defects and never publishes manifest.json on write failure or interruption', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-matched-jev-write-fault-'))
  try {
    const x = matchedFixture({ singleDec10Session: true, allocatedDataCostPerSessionMicros: null })
    const bound = Result.getOrThrow(
      bindMatchedJevReplayInputs({
        rawBinding: x.binding,
        rawBoundInput: x.boundInput,
        rawPlan: x.plan,
        rawOpening: x.opening,
        rawSpec: x.spec,
        sourceReceipt: x.receipt,
        pins: x.pins,
        ...(x.equityExecutionTape === undefined ? {} : { equityExecutionTape: x.equityExecutionTape }),
      }),
    )

    // Missing parent directory fails cleanly with ControlStudyFailure and publishes nothing.
    const missingParentOutput = join(root, 'does-not-exist', 'arms')
    const missingParent = await Effect.runPromise(
      Effect.result(writeMatchedJevReplayInputs(missingParentOutput, bound).pipe(Effect.provide(NodeServices.layer))),
    )
    expect(Result.isFailure(missingParent)).toBeTrue()
    expect(existsSync(missingParentOutput)).toBeFalse()

    // Defect during rename propagates as a defect without publishing manifest.json.
    const defectOutput = join(root, 'defect-arms')
    const defectFs = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const real = yield* FileSystem.FileSystem
        return FileSystem.make({
          ...real,
          rename: () => Effect.die(new Error('injected rename defect')),
        })
      }),
    ).pipe(Layer.provide(NodeServices.layer))
    const defectExit = await Effect.runPromiseExit(
      writeMatchedJevReplayInputs(defectOutput, bound).pipe(Effect.provide(Layer.merge(NodeServices.layer, defectFs))),
    )
    expect(defectExit._tag).toBe('Failure')
    expect(existsSync(join(defectOutput, 'manifest.json'))).toBeFalse()

    // Interruption during write leaves no manifest.json and finalizes open file scopes.
    const interruptOutput = join(root, 'interrupt-arms')
    let released = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const real = yield* FileSystem.FileSystem
        const started = yield* Deferred.make<void>()
        const stallingFs = FileSystem.make({
          ...real,
          open: (filePath, options) =>
            filePath.endsWith('manifest.json.tmp')
              ? Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
                  Effect.sync(() => {
                    released++
                  }),
                ).pipe(Effect.andThen(Effect.never))
              : real.open(filePath, options),
        })
        const fiber = yield* writeMatchedJevReplayInputs(interruptOutput, bound).pipe(
          Effect.provideService(FileSystem.FileSystem, stallingFs),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
        expect((yield* Fiber.await(fiber))._tag).toBe('Failure')
      }).pipe(Effect.provide(NodeServices.layer)),
    )
    expect(released).toBe(1)
    expect(existsSync(join(interruptOutput, 'manifest.json'))).toBeFalse()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
