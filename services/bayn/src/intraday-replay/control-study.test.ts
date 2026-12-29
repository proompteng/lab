import { assumptions, compressedControlFixture, frozenControlFixture } from './control-study.test-support'
import { BrokerEnvironment } from '../broker/identity'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { chartProviderFixture } from '../jev/entry-inference.test-support'
import { makeReplayInferenceBudget } from './inference-timing'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'

import { exchangeSessions } from '../market-hours'
import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Clock, Effect, FileSystem, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { OrderSide } from '../execution/contracts'
import { sha256, canonicalHashV1Result } from '../hash'
import { nativeJevFixture, nativeJevInference } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import {
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  makeV8PaperExecutionRiskPolicy,
} from '../execution/risk-policy'
import { candidateJevProtocolV60Document, jevBehaviorHash } from '../jev/protocol'
import { ControlExit, ControlPolicy } from './control-portfolio'
import { EntryTurnoverPolicy } from '../execution/turnover-reserve'
import { residualShockDefinition } from './residual-shock'
import { makeControlJevJournal } from './control-jev-journal'
import { ControlInputCoverage, runControlPreflight } from './control-preflight'
import {
  ControlManagementMode,
  ControlEntryMode,
  ControlStudyInputSchema,
  controlStudyDefinition,
  runControlSession,
  runControlStudy,
  prepareControlStudy,
  type ControlCapital,
  type ControlMarket,
} from './control-study'

const fixture = nativeJevFixture()
const openMs = Date.parse(exchangeSessions(fixture.snapshot.manifest.calendar)[0]?.openAt ?? '')
const closeMs = openMs + 90 * 60_000

const simulate = (
  options: {
    missingSnapshot?: boolean
    missingSelection?: boolean
    noSignal?: boolean
    excludedSymbols?: readonly string[]
    sessionDurationMs?: number
    routingLatencyMs?: number
    managedLatencyMs?: number
    nativeEntry?: boolean
    supportsEntry?: boolean
    residualShock?: boolean
    entrySize?: number
    canceledEntries?: boolean
    missingExitQuotes?: boolean
    decisionLatencyMs?: number
    pollIntervalMs?: number
    emptyAssets?: boolean
    tinyExit?: boolean
    dataCostMicros?: string
    openingCapital?: ControlCapital
    maximumLossMicros?: string
    maximumDrawdownMicros?: string
    zeroBidAtMs?: number
    bidPriceAtMs?: (atMs: number, referencePrice: number) => number
  } = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const marketClock = yield* TestClock.make()
      let clock = openMs - 1
      let snapshots = 0
      let providerCalls = 0
      const observations: { atMs: number; rangeEndMs: number }[] = []
      const market: ControlMarket = {
        advanceTo: (atMs) =>
          Effect.gen(function* () {
            expect(atMs).toBeGreaterThanOrEqual(clock)
            clock = atMs
            yield* marketClock.setTime(atMs)
          }),
        quoteAt: (symbol, atMs) =>
          Effect.sync(() => {
            expect(atMs).toBe(clock)
            const original = fixture.snapshot.latestQuotes[symbol]
            if (original === undefined || (options.missingExitQuotes === true && atMs > openMs + 15 * 60_000))
              return undefined
            const at = new Date(atMs).toISOString()
            const bidPrice = options.bidPriceAtMs?.(atMs, original.bidPrice) ?? original.bidPrice
            const value = {
              ...original,
              bidPrice,
              askPrice: original.askPrice + (bidPrice - original.bidPrice),
              eventAt: at,
              ingestedAt: at,
              bidSize: atMs === options.zeroBidAtMs ? 0 : options.tinyExit === true ? 1 : 1000,
              askSize: options.canceledEntries === true ? 0 : (options.entrySize ?? 1000),
            }
            return {
              value,
              sequence: 1,
              availableAtMs: atMs,
              recordHash: Result.getOrThrow(canonicalHashV1Result(value)),
            }
          }),
        snapshot: (query) =>
          Effect.sync(() => {
            snapshots += 1
            if (options.nativeEntry === true)
              return {
                status: 'AVAILABLE' as const,
                snapshot: nativeJevFixture(JevPurpose.Entry, query.observedAt).snapshot,
              }
            expect(Date.parse(query.observedAt)).toBe(clock)
            expect(query.candidateEvidencePolicy).toBe(fixture.protocol.candidateEvidencePolicy)
            observations.push({ atMs: clock, rangeEndMs: Date.parse(query.rangeEndAt) })
            if (options.missingSnapshot === true)
              return { status: 'UNAVAILABLE' as const, cause: { reason: 'fixture-missing-benchmark' } }
            if (options.managedLatencyMs !== undefined)
              return {
                status: 'AVAILABLE' as const,
                snapshot: nativeJevFixture(
                  query.candidateSymbols?.length === 1 ? JevPurpose.Manage : JevPurpose.Entry,
                  query.observedAt,
                ).snapshot,
              }
            const snapshot = {
              ...fixture.snapshot,
              manifest: {
                ...fixture.snapshot.manifest,
                observedAt: query.observedAt,
                ...(options.excludedSymbols === undefined
                  ? {}
                  : {
                      candidateExclusions: options.excludedSymbols.map((symbol) => ({
                        symbol,
                        reason: 'not-ready' as const,
                        message: 'Missing fixture input',
                      })),
                    }),
                ...(options.missingSelection === true
                  ? { streaming: { ...fixture.snapshot.manifest.streaming, features: [] } }
                  : {}),
                ...(options.residualShock === true
                  ? { rangeStartAt: query.rangeStartAt, rangeEndAt: query.rangeEndAt }
                  : {}),
              },
              bars:
                options.residualShock === true
                  ? fixture.snapshot.bars.map((bar) => {
                      const index =
                        (Date.parse(bar.eventAt) - Date.parse(fixture.snapshot.manifest.rangeStartAt)) / 60_000
                      return {
                        ...bar,
                        eventAt: new Date(Date.parse(query.rangeStartAt) + index * 60_000).toISOString(),
                        close: bar.symbol === 'AAPL' ? (index === 29 ? 99 : 100 + (index % 2) * 0.01) : 100,
                      }
                    })
                  : fixture.snapshot.bars,
              latestQuotes: Object.fromEntries(
                Object.entries(fixture.snapshot.latestQuotes).map(([symbol, value]) => [
                  symbol,
                  {
                    ...value,
                    eventAt: query.observedAt,
                    ingestedAt: query.observedAt,
                    ...(options.noSignal === true && symbol !== 'SPY' ? { askSize: 0 } : {}),
                  },
                ]),
              ),
              trades: fixture.snapshot.trades.map((value) => ({
                ...value,
                eventAt: query.observedAt,
                ingestedAt: query.observedAt,
              })),
            }
            return { status: 'AVAILABLE' as const, snapshot }
          }),
      }
      const risk = yield* Effect.fromResult(
        makeExecutionRiskPolicy('control-session-test', equityMarketProfile.universe),
      )
      const providerClock = yield* TestClock.make()
      const fs = yield* FileSystem.FileSystem
      const management =
        options.managedLatencyMs === undefined && options.nativeEntry !== true
          ? null
          : {
              runId: '3'.repeat(64),
              binding: {
                providerClock,
                journal: yield* makeControlJevJournal(
                  `${yield* fs.makeTempDirectoryScoped()}/evidence`,
                  '3'.repeat(64),
                ),
                budget: makeReplayInferenceBudget(1000),
                providers: {
                  jev: entryProviderFixture(
                    {
                      evaluate: (input: Parameters<typeof nativeJevInference>[0]) =>
                        Effect.gen(function* () {
                          providerCalls += 1
                          yield* providerClock.adjust(options.managedLatencyMs ?? 0)
                          return nativeJevInference(
                            input,
                            new Date(yield* providerClock.currentTimeMillis).toISOString(),
                            options.nativeEntry === true && options.supportsEntry !== false,
                          )
                        }),
                    },
                    chartProviderFixture,
                  ),
                },
              },
              costs: replayRateCardFixture({
                jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
                chart: {
                  inputMicrosPerMillionTokens: '100000',
                  outputMicrosPerMillionTokens: '0',
                  cachedInputMicrosPerMillionTokens: '10000',
                  cacheWriteInputMicrosPerMillionTokens: '125000',
                },
              }),
            }
      const report = yield* runControlSession({
        policy:
          options.nativeEntry === true
            ? ControlPolicy.JevEntry
            : options.residualShock === true
              ? ControlPolicy.ResidualShock
              : ControlPolicy.RelativeMomentum,
        protocol: fixture.protocol,
        risk: {
          ...risk,
          maxDailyLossMicros: options.maximumLossMicros ?? risk.maxDailyLossMicros,
          maxDrawdownMicros: options.maximumDrawdownMicros ?? risk.maxDrawdownMicros,
        },
        session: {
          date: fixture.snapshot.manifest.sessionDate,
          openAt: new Date(openMs).toISOString(),
          closeAt: new Date(openMs + (options.sessionDurationMs ?? closeMs - openMs)).toISOString(),
        },
        calendar: fixture.snapshot.manifest.calendar,
        openingCapital: options.openingCapital ?? {
          cashMicros: '100000000000',
          peakBrokerEquityMicros: '100000000000',
          peakNetEquityMicros: '100000000000',
          accruedExternalCostMicros: '0',
        },
        dataCostMicros: options.dataCostMicros ?? '0',
        targetWeight:
          options.nativeEntry === true
            ? Math.floor(
                Math.min(fixture.protocol.maximumGrossWeight, fixture.protocol.maximumSymbolWeight) * 1_000_000,
              ) / 1_000_000
            : 0.1,
        decisionLatencyMs: options.decisionLatencyMs ?? 1000,
        pollIntervalMs: options.pollIntervalMs ?? 30_000,
        assumptions: { ...assumptions, latencyMs: options.routingLatencyMs ?? assumptions.latencyMs },
        eligibleSymbols: new Set(options.emptyAssets === true ? [] : equityMarketProfile.candidateSymbols),
        market,
        management: options.nativeEntry === true ? null : management,
        ...(options.nativeEntry === true && management !== null ? { entry: management } : {}),
      }).pipe(Effect.provideService(Clock.Clock, marketClock))
      return { report, snapshots, observations, providerCalls }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

test('native Jev entry uses measured commitment before execution and mechanical exits on its own portfolio', async () => {
  const { report } = await simulate({
    nativeEntry: true,
    managedLatencyMs: 25,
    sessionDurationMs: 45 * 60_000,
    decisionLatencyMs: 9000,
  })
  expect(report.entryMode).toBe(ControlEntryMode.Jev)
  expect(report.managementMode).toBe(ControlManagementMode.Mechanical)
  expect(report.modelCallCount).toBeGreaterThan(0)
  expect(BigInt(report.knownModelCostMicros)).toBeGreaterThan(0n)
  expect(report.completedEpisodes).toBeGreaterThan(0)
  expect(report.decisions.some((decision) => decision.status.startsWith('MANAGEMENT_'))).toBeFalse()
  const selected = report.decisions.find((decision) => decision.status === 'SELECTED' && 'nativeEntry' in decision)
  if (selected === undefined || !('nativeEntry' in selected) || selected.nativeEntry === undefined)
    throw new Error('Expected committed native entry')
  const committedAtMs = Date.parse(selected.nativeEntry.committedAt)
  expect(committedAtMs).toBeGreaterThan(Date.parse(selected.observedAt))
  expect(committedAtMs - Date.parse(selected.observedAt)).toBeLessThan(9000)
  expect(report.orders[0]?.submittedAt).toBe(selected.nativeEntry.committedAt)
  const accounting = report.simulatedOpportunityAccounting
  if (accounting === undefined) throw new Error('Expected schedule accounting')
  expect(accounting.scheduledPollCount).toBe(90)
  expect(report.ledger.positions).toEqual([])
}, 60_000)

test('the five-minute close cutoff leaves no paid entry work in an eight-minute session', async () => {
  const opening = await simulate({
    nativeEntry: true,
    managedLatencyMs: 10,
    sessionDurationMs: 8 * 60_000,
    pollIntervalMs: 120_000,
  })
  expect(opening.report.decisions.some((decision) => decision.status === 'NO_SIGNAL')).toBe(true)
  expect(opening.providerCalls).toBe(0)
  expect(opening.report.modelCallCount).toBe(0)
  expect(BigInt(opening.report.knownModelCostMicros)).toBe(0n)
  expect(opening.report.orders).toEqual([])
})

test('native entry abstentions retain paid calls without submitting orders', async () => {
  const wait = await simulate({
    nativeEntry: true,
    supportsEntry: false,
    managedLatencyMs: 10,
    sessionDurationMs: 12 * 60_000,
    pollIntervalMs: 120_000,
  })
  expect(wait.report.orders).toEqual([])
  expect(wait.report.decisions.filter((decision) => decision.status === 'NO_SIGNAL').length).toBeGreaterThan(0)
  expect(wait.report.modelCallCount).toBeGreaterThan(0)
  expect(BigInt(wait.report.knownModelCostMicros)).toBeGreaterThan(0n)
}, 30_000)

test('incomplete expired native entry evidence cannot submit orders', async () => {
  const expired = await simulate({
    nativeEntry: true,
    managedLatencyMs: fixture.protocol.inferenceValidityMs,
    sessionDurationMs: 12 * 60_000,
    pollIntervalMs: 120_000,
  })
  expect(expired.providerCalls).toBeGreaterThan(0)
  expect(expired.report.orders).toEqual([])
  expect(expired.report.completion).toBe('INCOMPLETE')
  expect(expired.report.missingDecisions).toBeGreaterThan(0)
}, 30_000)

test.each([
  [0, 30_000, 0],
  [1, 30_000, 1],
  [30_000, 30_000, 1],
  [30_001, 30_000, 2],
  [60_001, 17_000, 4],
] as const)(
  'scheduled accounting covers %d ms at %d ms cadence with %d warmup polls',
  async (sessionDurationMs, pollIntervalMs, count) => {
    const { report } = await simulate({ sessionDurationMs, pollIntervalMs })
    expect(report.simulatedOpportunityAccounting).toEqual({
      schemaVersion: 'bayn.simulated-opportunity-accounting.v1',
      schedule: {
        openAt: new Date(openMs).toISOString(),
        closeAtExclusive: new Date(openMs + sessionDurationMs).toISOString(),
        pollIntervalMs,
      },
      scheduledPollCount: count,
      accountedPollCount: count,
      engineStartedPollCount: count,
      dispositionCounts: {
        WARMUP: count,
        HOLDING: 0,
        EXITING: 0,
        ENTRY_CUTOFF: 0,
        WINDOW_ALREADY_CONSUMED: 0,
        INPUT_UNAVAILABLE: 0,
        SELECTION_UNAVAILABLE: 0,
        NO_SIGNAL: 0,
        SELECTED: 0,
        SKIPPED_WHILE_BUSY: 0,
      },
      entrySnapshotsWithCandidateExclusions: 0,
      excludedCandidateObservationCount: 0,
      capturedControllerStarts: null,
      capturedControllerTerminals: null,
    })
    expect(report.completedEpisodes).toBe(0)
    expect(report.netPnlAfterKnownCostsMicros).toBe('0')
  },
)

test.each([
  [{ noSignal: true }, { INPUT_UNAVAILABLE: 0, WINDOW_ALREADY_CONSUMED: 83, SELECTION_UNAVAILABLE: 0, NO_SIGNAL: 84 }],
  [
    { missingSnapshot: true },
    { INPUT_UNAVAILABLE: 167, WINDOW_ALREADY_CONSUMED: 0, SELECTION_UNAVAILABLE: 0, NO_SIGNAL: 0 },
  ],
  [
    { missingSelection: true },
    { INPUT_UNAVAILABLE: 0, WINDOW_ALREADY_CONSUMED: 83, SELECTION_UNAVAILABLE: 84, NO_SIGNAL: 0 },
  ],
  [
    { excludedSymbols: equityMarketProfile.candidateSymbols },
    { INPUT_UNAVAILABLE: 0, WINDOW_ALREADY_CONSUMED: 83, SELECTION_UNAVAILABLE: 0, NO_SIGNAL: 84 },
  ],
] as const)('scheduled accounting preserves missing, excluded and consumed outcomes %#', async (options, expected) => {
  const { report } = await simulate(options)
  expect(report.simulatedOpportunityAccounting?.dispositionCounts).toEqual({
    WARMUP: 3,
    HOLDING: 0,
    EXITING: 0,
    ENTRY_CUTOFF: 10,
    SELECTED: 0,
    SKIPPED_WHILE_BUSY: 0,
    ...expected,
  })
  expect(report.simulatedOpportunityAccounting?.scheduledPollCount).toBe(180)
  expect(report.simulatedOpportunityAccounting?.engineStartedPollCount).toBe(180)
  expect(report.completedEpisodes).toBe(0)
  if ('excludedSymbols' in options) {
    expect(report.simulatedOpportunityAccounting?.entrySnapshotsWithCandidateExclusions).toBe(84)
    expect(report.simulatedOpportunityAccounting?.excludedCandidateObservationCount).toBe(
      84 * equityMarketProfile.candidateSymbols.length,
    )
    expect(report.decisions[0]?.exclusions).toHaveLength(equityMarketProfile.candidateSymbols.length)
  }
})

test.each([
  [
    30_000,
    30_000,
    { WARMUP: 3, SELECTED: 84, SKIPPED_WHILE_BUSY: 0, WINDOW_ALREADY_CONSUMED: 83, ENTRY_CUTOFF: 10 },
    180,
  ],
  [
    30_000,
    30_001,
    { WARMUP: 3, SELECTED: 84, SKIPPED_WHILE_BUSY: 84, WINDOW_ALREADY_CONSUMED: 0, ENTRY_CUTOFF: 9 },
    96,
  ],
  [
    17_000,
    60_000,
    { WARMUP: 4, SELECTED: 74, SKIPPED_WHILE_BUSY: 222, WINDOW_ALREADY_CONSUMED: 0, ENTRY_CUTOFF: 18 },
    96,
  ],
] as const)(
  'scheduled accounting separates work at %d ms cadence and %d ms duration',
  async (pollIntervalMs, decisionLatencyMs, expected, started) => {
    const { report } = await simulate({
      emptyAssets: true,
      pollIntervalMs,
      decisionLatencyMs,
    })
    expect(report.simulatedOpportunityAccounting?.dispositionCounts).toEqual({
      HOLDING: 0,
      EXITING: 0,
      INPUT_UNAVAILABLE: 0,
      SELECTION_UNAVAILABLE: 0,
      NO_SIGNAL: 0,
      ...expected,
    })
    expect(report.simulatedOpportunityAccounting?.engineStartedPollCount).toBe(started)
    expect(report.simulatedOpportunityAccounting?.scheduledPollCount).toBe(pollIntervalMs === 17_000 ? 318 : 180)
  },
)

test('scheduled accounting observes the exact warmup boundary and covers work ending at close', async () => {
  const { report } = await simulate({
    pollIntervalMs: 17_000,
    decisionLatencyMs: 20 * 60_000,
    sessionDurationMs: 40 * 60_000,
  })
  expect(report.simulatedOpportunityAccounting?.dispositionCounts).toEqual({
    WARMUP: 4,
    HOLDING: 0,
    EXITING: 0,
    ENTRY_CUTOFF: 0,
    WINDOW_ALREADY_CONSUMED: 0,
    INPUT_UNAVAILABLE: 0,
    SELECTION_UNAVAILABLE: 0,
    NO_SIGNAL: 0,
    SELECTED: 2,
    SKIPPED_WHILE_BUSY: 136,
  })
  expect(report.simulatedOpportunityAccounting?.accountedPollCount).toBe(142)
  expect(report.orders).toHaveLength(0)
  expect(report.decisions.at(-1)?.status).toBe('DECISION_EXPIRED')
})

test.each([
  {},
  { missingSnapshot: true },
  { missingExitQuotes: true },
  { tinyExit: true },
  { excludedSymbols: ['AAPL'] },
  { routingLatencyMs: 45_000 },
  { residualShock: true, entrySize: 4, tinyExit: true },
])('scheduled accounting reproduces the same economics and complete poll inventory %#', async (options) => {
  const { simulatedOpportunityAccounting: _accounting, ...baseline } = (await simulate(options)).report
  const { simulatedOpportunityAccounting: accounting, ...observed } = (await simulate(options)).report
  expect(observed).toEqual(baseline)
  expect(accounting?.scheduledPollCount).toBe(180)
  expect(accounting?.accountedPollCount).toBe(180)
  expect(Object.values(accounting?.dispositionCounts ?? {}).reduce((sum, count) => sum + count, 0)).toBe(180)
  expect((accounting?.engineStartedPollCount ?? 0) + (accounting?.dispositionCounts.SKIPPED_WHILE_BUSY ?? 0)).toBe(180)
  if ('missingExitQuotes' in options) expect(observed.netPnlAfterKnownCostsMicros).toBeNull()
  if ('excludedSymbols' in options) {
    expect(accounting?.entrySnapshotsWithCandidateExclusions).toBe(
      observed.decisions.filter((decision) => decision.exclusions?.length === 1).length,
    )
    expect(accounting?.excludedCandidateObservationCount).toBe(accounting?.entrySnapshotsWithCandidateExclusions)
  }
  if ('routingLatencyMs' in options)
    expect(accounting?.dispositionCounts.SKIPPED_WHILE_BUSY).toBe(observed.orders.length)
})

test('property: scheduled accounting covers non-divisible sessions without adding rows', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 30_001, max: 60_000 }),
      fc.integer({ min: 36 * 60_000, max: 48 * 60_000 }),
      fc.integer({ min: 0, max: 60_000 }),
      async (pollIntervalMs, sessionDurationMs, decisionLatencyMs) => {
        const { report } = await simulate({
          emptyAssets: true,
          pollIntervalMs,
          sessionDurationMs,
          decisionLatencyMs,
        })
        const accounting = report.simulatedOpportunityAccounting
        if (accounting === undefined) throw new Error('Expected scheduled accounting')
        const expected = Math.ceil(sessionDurationMs / pollIntervalMs)
        expect(accounting.accountedPollCount).toBe(expected)
        expect(accounting.scheduledPollCount).toBe(expected)
        expect(Object.values(accounting.dispositionCounts).reduce((sum, count) => sum + count, 0)).toBe(expected)
        expect(accounting.engineStartedPollCount + accounting.dispositionCounts.SKIPPED_WHILE_BUSY).toBe(expected)
        expect(JSON.stringify(accounting).length).toBeLessThan(1000)
      },
    ),
    { numRuns: 12, seed: 4096 },
  )
})

test('chronological controls reuse flat cash, respect full decision and route latency, and mark open through close', async () => {
  const { report, snapshots } = await simulate({ dataCostMicros: '1000000' })
  expect(report.completion).toBe('COMPLETE')
  expect(report.allCostNetPnlMicros).not.toBeNull()
  expect(report.allCostNetPnlMicros).toBe(report.netPnlAfterKnownCostsMicros)
  expect(report.completedEpisodes).toBeGreaterThanOrEqual(2)
  expect(report.ledger.positions).toHaveLength(0)
  expect(snapshots).toBe(report.orders.filter((order) => order.side === OrderSide.Buy).length)
  for (const [index, episode] of report.episodes.entries()) {
    const prior = report.episodes[index - 1]
    if (prior !== undefined) expect(episode.enteredAtMs).toBeGreaterThan(prior.exitedAtMs)
    expect(episode.exitedAtMs).toBeLessThan(closeMs)
  }
  const firstDecision = report.decisions.find((decision) => decision.status === 'SELECTED')
  const firstOrder = report.orders[0]
  if (firstDecision === undefined || firstOrder === undefined) throw new Error('Expected first decision and order')
  expect(Date.parse(firstOrder.submittedAt) - Date.parse(firstDecision.observedAt)).toBe(1000)
  expect(Date.parse(firstOrder.arrivedAt) - Date.parse(firstOrder.submittedAt)).toBe(100)
  expect(report.marks.filter((mark) => (Date.parse(mark.observedAt) - openMs) % 60_000 === 0)).toHaveLength(91)
  expect(report.marks[0]?.brokerEquityMicros).toBe('100000000000')
  expect(report.marks[0]?.netEquityAfterKnownCostsMicros).toBe('99999000000')
  expect(report.marks.at(-1)?.observedAt).toBe(new Date(closeMs).toISOString())
  expect(report.marks.at(-1)?.brokerEquityMicros).toBe(report.ledger.cashMicros)
  expect(report.marks.at(-1)?.netEquityAfterKnownCostsMicros).toBe(
    String(BigInt(report.ledger.cashMicros) - 1_000_000n),
  )
  expect(BigInt(report.netPnlAfterKnownCostsMicros ?? '0')).toBe(
    BigInt(report.ledger.netRealizedPnlAfterCostsMicros ?? '0') - 1_000_000n,
  )
  expect(report.episodes.reduce((sum, episode) => sum + BigInt(episode.netExecutionPnlMicros), 0n)).toBe(
    BigInt(report.ledger.netRealizedPnlAfterCostsMicros ?? '0'),
  )
})

test('external data costs change net performance without changing broker fills, sizing or risk decisions', async () => {
  const limits = { maximumLossMicros: '1000000', maximumDrawdownMicros: '1000000' }
  const baseline = (await simulate(limits)).report
  const charged = (await simulate({ ...limits, dataCostMicros: '2000000000' })).report
  expect(baseline.completedEpisodes).toBeGreaterThan(0)
  expect(charged.orders).toEqual(baseline.orders)
  expect(charged.ledger).toEqual(baseline.ledger)
  expect(charged.decisions).toEqual(baseline.decisions)
  expect(BigInt(charged.netPnlAfterKnownCostsMicros ?? '0')).toBe(
    BigInt(baseline.netPnlAfterKnownCostsMicros ?? '0') - 2_000_000_000n,
  )
})

test('external expenses may exceed broker cash without preventing an otherwise valid control session', async () => {
  const { report } = await simulate({ emptyAssets: true, dataCostMicros: '100000000001' })
  expect(report.completion).toBe('COMPLETE')
  expect(report.ledger.cashMicros).toBe('100000000000')
  expect(report.netPnlAfterKnownCostsMicros).toBe('-100000000001')
  expect(report.marks.at(-1)?.netEquityAfterKnownCostsMicros).toBe('-1')
})

test('successive sessions carry broker cash and cumulative net expenses separately without double charging', async () => {
  const first = (await simulate({ dataCostMicros: '2000000' })).report
  const second = (await simulate({ openingCapital: first.closingCapital, dataCostMicros: '3000000' })).report
  expect(second.closingCapital.accruedExternalCostMicros).toBe('5000000')
  expect(second.marks[0]?.brokerEquityMicros).toBe(first.ledger.cashMicros)
  expect(second.marks[0]?.netEquityAfterKnownCostsMicros).toBe(String(BigInt(first.ledger.cashMicros) - 5_000_000n))
  expect(BigInt(second.netPnlAfterKnownCostsMicros ?? '0')).toBe(
    BigInt(second.ledger.netRealizedPnlAfterCostsMicros ?? '0') - 3_000_000n,
  )
  expect(BigInt(first.netPnlAfterKnownCostsMicros ?? '0') + BigInt(second.netPnlAfterKnownCostsMicros ?? '0')).toBe(
    BigInt(second.ledger.cashMicros) - 100_000_000_000n - 5_000_000n,
  )
})

test('a pre-open cash debit uses the first daily loss budget only once', async () => {
  const openingCapital: ControlCapital = {
    cashMicros: '99998860000',
    peakBrokerEquityMicros: '100000000000',
    peakNetEquityMicros: '100000000000',
    accruedExternalCostMicros: '0',
    dayStartEquityMicros: '100000000000',
  }
  const { report } = await simulate({ openingCapital, maximumLossMicros: '1139999' })
  expect(report.orders).toHaveLength(0)
  expect(report.decisions.some((d) => d.status === 'RISK_OR_CAPITAL_BLOCKED')).toBeTrue()
  expect(report.maximumMarkedSessionLossMicros).toBe('1140000')
  expect(report.ledger.openingCashMicros).toBe(openingCapital.cashMicros)
  expect(report.closingCapital.cashMicros).toBe(openingCapital.cashMicros)
  expect(report.ledger.netRealizedPnlAfterCostsMicros).toBe('0')
  expect(report.closingCapital).not.toHaveProperty('dayStartEquityMicros')
  const { report: second } = await simulate({ openingCapital: report.closingCapital, maximumLossMicros: '1139999' })
  expect(second.orders.length).toBeGreaterThan(0)
})

test('carried broker drawdown blocks entries independently of the net peak and prior external costs', async () => {
  const openingCapital: ControlCapital = {
    cashMicros: '99998000000',
    peakBrokerEquityMicros: '100000000000',
    peakNetEquityMicros: '90000000000',
    accruedExternalCostMicros: '10000000000',
  }
  const { report } = await simulate({ openingCapital, maximumDrawdownMicros: '1000000' })
  expect(report.orders).toHaveLength(0)
  expect(report.decisions.some((decision) => decision.status === 'RISK_OR_CAPITAL_BLOCKED')).toBeTrue()
  expect(report.closingCapital).toEqual(openingCapital)
})

test('reported drawdown and session loss include external expenses', async () => {
  const { report } = await simulate({ emptyAssets: true, dataCostMicros: '2000000' })
  expect(report.maximumMarkedDrawdownMicros).toBe('2000000')
  expect(report.maximumMarkedSessionLossMicros).toBe('2000000')
  expect(report.closingCapital.peakBrokerEquityMicros).toBe('100000000000')
  expect(report.closingCapital.peakNetEquityMicros).toBe('100000000000')
})

test('decision latency does not accumulate into skipped signal windows while flat', async () => {
  const { report, observations } = await simulate({ emptyAssets: true, pollIntervalMs: 60_000 })
  expect(report.orders).toHaveLength(0)
  expect(observations.map(({ rangeEndMs }) => rangeEndMs)).toEqual(
    Array.from({ length: 83 }, (_, index) => openMs + (1 + index) * 60_000),
  )
  expect(observations.every(({ atMs }) => (atMs - openMs) % 60_000 === 0)).toBeTrue()
})

test('a decision longer than the poll interval resumes at the first available scheduled poll', async () => {
  const pollIntervalMs = 17_000
  const decisionLatencyMs = 60_000
  const { report, observations } = await simulate({ emptyAssets: true, pollIntervalMs, decisionLatencyMs })
  expect(report.orders).toHaveLength(0)
  expect(observations.length).toBeGreaterThan(40)
  for (const [index, observation] of observations.entries()) {
    expect((observation.atMs - openMs) % pollIntervalMs).toBe(0)
    const previous = observations[index - 1]
    if (previous !== undefined) {
      expect(observation.atMs).toBeGreaterThanOrEqual(previous.atMs + decisionLatencyMs)
      expect(observation.atMs).toBeLessThan(previous.atMs + decisionLatencyMs + pollIntervalMs)
    }
  }
})

test('an equity peak between minute marks blocks re-entry after the drawdown limit is exceeded', async () => {
  const peakStartMs = openMs + 11 * 60_000 + 20_000
  const peakEndMs = openMs + 11 * 60_000 + 45_000
  const { report } = await simulate({
    maximumDrawdownMicros: '40000000',
    bidPriceAtMs: (atMs, referencePrice) => referencePrice * (atMs >= peakStartMs && atMs < peakEndMs ? 1.006 : 1),
  })
  expect(report.completion).toBe('COMPLETE')
  expect(BigInt(report.closingCapital.peakNetEquityMicros)).toBeGreaterThan(100_040_000_000n)
  expect(BigInt(report.maximumMarkedDrawdownMicros)).toBeGreaterThan(40_000_000n)
  expect(report.completedEpisodes).toBe(1)
  expect(report.orders.filter((order) => order.side === OrderSide.Buy)).toHaveLength(1)
  expect(report.decisions.some((decision) => decision.status === 'RISK_OR_CAPITAL_BLOCKED')).toBeTrue()
})

test('missing observations retain zero-trade sessions as incomplete instead of inventing entries', async () => {
  const { report, snapshots } = await simulate({ missingSnapshot: true })
  expect(snapshots).toBeGreaterThan(50)
  expect(report.completion).toBe('INCOMPLETE')
  expect(report.issues).toEqual(['MISSING_DECISION_DATA'])
  expect(report.netPnlAfterKnownCostsMicros).not.toBeNull()
  expect(report.allCostNetPnlMicros).toBeNull()
  expect(report.missingDecisions).toBe(snapshots)
  expect(report.orders).toHaveLength(0)
  expect(report.completedEpisodes).toBe(0)
  expect(Result.getOrThrow(canonicalHashV1Result(report))).toHaveLength(64)
})

test('missing exit prices retain the position and missing marks through close', async () => {
  const { report } = await simulate({ missingExitQuotes: true })
  expect(report.completion).toBe('INCOMPLETE')
  expect(report.issues).toContain('UNCLOSED_POSITION')
  expect(report.issues).toContain('MISSING_EXECUTION_QUOTES')
  expect(report.issues).toContain('MISSING_VALUATION')
  expect(report.completedEpisodes).toBe(0)
  expect(report.netPnlAfterKnownCostsMicros).toBeNull()
  expect(report.ledger.positions).toHaveLength(1)
})

test('a zero-size bid leaves a missing valuation even when the position later closes', async () => {
  const zeroBidAtMs = openMs + 40 * 60_000
  const { report } = await simulate({ zeroBidAtMs })
  expect(report.ledger.positions).toHaveLength(0)
  expect(report.completedEpisodes).toBeGreaterThan(0)
  expect(report.completion).toBe('INCOMPLETE')
  expect(report.issues).toContain('MISSING_VALUATION')
  expect(report.marks.find((mark) => Date.parse(mark.observedAt) === zeroBidAtMs)).toMatchObject({
    brokerEquityMicros: null,
    netEquityAfterKnownCostsMicros: null,
    cause: 'no-displayed-bid-liquidity',
  })
  expect(report.netPnlAfterKnownCostsMicros).not.toBeNull()
  expect(report.allCostNetPnlMicros).toBeNull()
})

test('small exit liquidity retries the same inventory and counts only completed episodes', async () => {
  const { report } = await simulate({ tinyExit: true })
  const sells = report.ledger.fills.filter((fill) => fill.side === 'sell')
  expect(sells.length).toBeGreaterThan(report.completedEpisodes)
  expect(sells.every((fill) => fill.quantityAtoms === '1000000000')).toBeTrue()
  expect(report.ledger.fills.filter((fill) => fill.side === 'buy').length).toBe(
    report.completedEpisodes + report.ledger.positions.length,
  )
})

test('expired decisions and ineligible assets cannot submit entries', async () => {
  const expired = (await simulate({ decisionLatencyMs: fixture.protocol.inferenceValidityMs + 1000 })).report
  expect(expired.orders).toHaveLength(0)
  expect(expired.decisions.some((decision) => decision.status === 'DECISION_EXPIRED')).toBeTrue()
  const ineligible = (await simulate({ emptyAssets: true })).report
  expect(ineligible.orders).toHaveLength(0)
  expect(ineligible.decisions.some((decision) => decision.status === 'RISK_OR_CAPITAL_BLOCKED')).toBeTrue()
})

test.each([
  [fixture.protocol.inferenceValidityMs - 1, true],
  [fixture.protocol.inferenceValidityMs, false],
  [fixture.protocol.inferenceValidityMs + 1, false],
] as const)('control decision latency %d ms obeys the native half-open deadline', async (decisionLatencyMs, usable) => {
  const { report } = await simulate({ decisionLatencyMs })
  expect(report.orders.some((order) => order.side === OrderSide.Buy)).toBe(usable)
  expect(report.decisions.some((decision) => decision.status === 'DECISION_EXPIRED')).toBe(!usable)
})

test.each(['maximumLossMicros', 'maximumDrawdownMicros'] as const)(
  'entries at the native %s boundary are allowed, and a one-micro excess is blocked',
  async (limit) => {
    const baseline = (await simulate()).report
    const firstEpisode = baseline.episodes[0]
    if (firstEpisode === undefined) throw new Error('Expected first completed episode')
    const firstLoss = -BigInt(firstEpisode.netExecutionPnlMicros)
    expect(firstLoss).toBeGreaterThan(0n)
    const atBoundary = (await simulate({ dataCostMicros: '1000000', [limit]: String(firstLoss) })).report
    expect(atBoundary.orders.filter((order) => order.side === OrderSide.Buy)).toHaveLength(2)
    const exceeded = (await simulate({ dataCostMicros: '1000000', [limit]: String(firstLoss - 1n) })).report
    expect(exceeded.orders.filter((order) => order.side === OrderSide.Buy)).toHaveLength(1)
  },
)

test('residual shock uses poll-rounded first-fill target and retains partial-exit retries', async () => {
  const { report } = await simulate({ residualShock: true, entrySize: 4, tinyExit: true })
  const first = report.episodes[0]
  if (first === undefined) throw new Error('Expected residual shock episode')
  expect(first.reason).toBe(ControlExit.SignalHorizon)
  const exits = report.orders.filter(
    (order) => order.side === OrderSide.Sell && Date.parse(order.arrivedAt) <= first.exitedAtMs,
  )
  expect(exits).toHaveLength(4)
  const target = first.enteredAtMs + residualShockDefinition.targetHoldingMs
  const submitted = Date.parse(exits[0]?.submittedAt ?? '')
  expect(submitted).toBeGreaterThanOrEqual(target)
  expect(submitted).toBeLessThan(target + 30_000)
  expect((submitted - openMs) % 30_000).toBe(0)
  expect(first.exitedAtMs - first.enteredAtMs).toBeGreaterThan(60_000)
  expect(report.managementMode).toBe(ControlManagementMode.Mechanical)
  expect(report.modelCallCount).toBe(0)
  expect(report.decisions.some((decision) => 'signal' in decision)).toBeTrue()
})

test('a canceled residual-shock entry consumes the minute and unknown exit quotes stay incomplete', async () => {
  const canceled = await simulate({ residualShock: true, canceledEntries: true })
  expect(canceled.report.orders.length).toBeGreaterThan(0)
  expect(canceled.report.episodes).toHaveLength(0)
  expect(new Set(canceled.observations.map((entry) => entry.rangeEndMs)).size).toBe(canceled.observations.length)
  const missing = await simulate({ residualShock: true, missingExitQuotes: true })
  expect(missing.report.completion).toBe('INCOMPLETE')
  expect(missing.report.missingExecutionQuotes).toBeGreaterThan(0)
})

test('net control comparisons require a priced data allocation', () => {
  const { input, receipt } = frozenControlFixture()
  expect(
    Result.isFailure(
      prepareControlStudy(
        {
          ...input,
          backtest: { ...input.backtest, allocatedDataCostPerSessionMicros: null },
        },
        receipt,
      ),
    ),
  ).toBe(true)
})

test('mechanical control studies reject an execution tape they cannot consume', () => {
  const { input, receipt } = frozenControlFixture()
  const withTape = {
    ...input,
    backtest: {
      ...input.backtest,
      equityExecutionTape: { sha256: 'a'.repeat(64), ...input.backtest.interval },
    },
  }

  expect(Result.isFailure(prepareControlStudy(withTape, receipt))).toBe(true)
  const decodeCommandInput = Schema.decodeUnknownResult(Schema.fromJsonString(ControlStudyInputSchema))
  expect(Result.isFailure(decodeCommandInput(JSON.stringify(withTape)))).toBe(true)
})

test('a frozen control input cannot silently inherit the live risk default', () => {
  const { input, receipt } = frozenControlFixture()
  const { riskEnvironment: _riskEnvironment, ...missing } = input
  expect(Result.isFailure(prepareControlStudy(missing, receipt))).toBe(true)
  expect(Result.isFailure(prepareControlStudy({ ...input, openingPeakEquityMicros: '99999999999' }, receipt))).toBe(
    true,
  )
  expect(
    Result.isFailure(prepareControlStudy({ ...input, schemaVersion: 'bayn.control-study-input.v9' }, receipt)),
  ).toBe(true)
})

test('an explicit known-cost diagnostic retains unknown data allocation without admitting all-cost profit', () => {
  const { input, receipt } = frozenControlFixture()
  const prepared = Result.getOrThrow(
    prepareControlStudy(
      {
        ...input,
        costObjective: 'KNOWN_COST_DIAGNOSTIC',
        backtest: { ...input.backtest, allocatedDataCostPerSessionMicros: null },
      },
      receipt,
    ),
  )
  expect(prepared.dataCostMicros).toBeNull()
  expect(prepared.input.costObjective).toBe('KNOWN_COST_DIAGNOSTIC')
})

test('control preparation rejects an interval without a complete regular session', () => {
  const { input, receipt } = frozenControlFixture()
  const prepared = prepareControlStudy(
    {
      ...input,
      backtest: {
        ...input.backtest,
        interval: { startAt: '2026-09-04T14:00:00.000Z', endAt: '2026-09-04T15:00:00.000Z' },
      },
    },
    receipt,
  )
  expect(Result.isFailure(prepared)).toBe(true)
  if (Result.isFailure(prepared)) {
    expect(prepared.failure._tag).toBe('ControlStudyFailure')
    if (prepared.failure._tag === 'ControlStudyFailure')
      expect(prepared.failure.message).toBe('Control interval must contain a complete regular broker session')
  }
})

test('active-build frozen-source control runner produces reproducible hashed incomplete zero-trade sessions', async () => {
  const { retained, source, input, receipt } = frozenControlFixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const arrivals = `${directory}/arrivals.ndjson.gz`
      yield* fs.writeFile(arrivals, compressedControlFixture(retained.body))
      const inputText = JSON.stringify(input)
      const receiptText = JSON.stringify({
        schemaVersion: 'bayn.replay-source-capture.v2',
        capturedAt: new Date(source.coverageEndMs + 1).toISOString(),
        origin: 'Independently frozen deterministic capture fixture',
        coverageStartMs: source.coverageStartMs,
        coverageEndMs: source.coverageEndMs,
        marketSources: source.marketSources,
        positions: source.positions,
      })
      yield* fs.writeFileString(`${directory}/input.json`, inputText)
      yield* fs.writeFileString(`${directory}/receipt.json`, receiptText)
      const args = [
        'bun',
        new URL('../control-study-command.ts', import.meta.url).pathname,
        '--input',
        `${directory}/input.json`,
        '--input-sha256',
        sha256(inputText),
        '--arrivals',
        arrivals,
        '--source-receipt',
        `${directory}/receipt.json`,
        '--source-receipt-sha256',
        sha256(receiptText),
        '--output',
        `${directory}/report.json`,
      ]
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' })),
        (process) =>
          Effect.sync(() => {
            process.kill()
          }).pipe(Effect.andThen(Effect.promise(() => process.exited))),
      )
      const cliPromise = Promise.all([
        child.exited,
        new Response(child.stderr).text(),
        new Response(child.stdout).text(),
      ])
      const report = yield* runControlStudy(input, arrivals, receipt, { mode: ControlManagementMode.Mechanical })
      expect(report.risk.maxDailyTradedNotionalMicros).toBe('200000000000')
      expect(report.risk.maxDrawdownMicros).toBe('5000000000')
      const sandbox = yield* runControlStudy(
        { ...input, riskEnvironment: BrokerEnvironment.Sandbox, openingPeakEquityMicros: '120000000000' },
        arrivals,
        receipt,
        {
          mode: ControlManagementMode.Mechanical,
        },
      )
      expect(sandbox.risk.maxDailyTradedNotionalMicros).toBeNull()
      expect(sandbox.risk.maxDrawdownMicros).toBe('10000000000')
      expect(
        sandbox.sessions.every((session) => session.closingCapital.peakBrokerEquityMicros === '120000000000'),
      ).toBe(true)
      expect(sandbox.reportHash).not.toBe(report.reportHash)
      expect(report.schemaVersion).toBe('bayn.control-study-report.v7')
      expect(report.sessions).toHaveLength(6)
      expect(report.definition).toMatchObject({
        ...controlStudyDefinition,
        schemaVersion: 'bayn.control-study-definition.v13',
      })
      expect(
        report.sessions.every((session) => session.completion === 'INCOMPLETE' && session.modelCallCount === 0),
      ).toBeTrue()
      for (const session of report.sessions) {
        expect(session.completedEpisodes).toBe(0)
        expect(session.simulatedOpportunityAccounting?.scheduledPollCount).toBe(780)
        expect(session.ledger.cashMicros).toBe(input.backtest.openingCashMicros)
      }
      const { reportHash, ...material } = report
      expect(Result.getOrThrow(canonicalHashV1Result(material))).toBe(reportHash)
      const falsificationInput = {
        ...input,
        repeatedTargetWeightPpm: residualShockDefinition.targetWeightPpm,
        turnoverPolicy: EntryTurnoverPolicy.EntryAndExpectedExit,
        falsificationCandidate: residualShockDefinition.id,
      }
      const falsification = yield* runControlStudy(falsificationInput, arrivals, receipt, {
        mode: ControlManagementMode.Mechanical,
      })
      expect(falsification.sessions).toHaveLength(8)
      expect(falsification.definition).toMatchObject({ falsificationCandidate: residualShockDefinition })
      expect(falsification.runId).not.toBe(report.runId)
      for (const invalid of [
        { ...input, schemaVersion: 'bayn.control-study-input.v2' },
        { ...falsificationInput, management: 'JEV' },
        { ...falsificationInput, repeatedTargetWeightPpm: 100000 },
        { ...falsificationInput, falsificationCandidate: 'UNREGISTERED' },
        {
          ...falsificationInput,
          backtest: { ...input.backtest, cadence: { ...input.backtest.cadence, pollIntervalMs: 1000 } },
        },
      ])
        expect(
          Result.isFailure(
            yield* Effect.result(
              runControlStudy(invalid, arrivals, receipt, { mode: ControlManagementMode.Mechanical }),
            ),
          ),
        ).toBeTrue()
      expect(
        Result.isFailure(
          yield* Effect.result(
            runControlStudy({ ...input, management: 'JEV' }, arrivals, receipt, {
              mode: ControlManagementMode.Mechanical,
            }),
          ),
        ),
      ).toBeTrue()
      const [status, error] = yield* Effect.promise(() => cliPromise)
      expect({ status, error }).toEqual({ status: 0, error: '' })
      const written = yield* fs.readFileString(`${directory}/report.json`)
      expect(written).toBe(`${JSON.stringify(report, null, 2)}\n`)
      yield* fs.writeFile(arrivals, compressedControlFixture(`${retained.body} `))
      const corrupt = yield* Effect.result(
        runControlStudy(input, arrivals, receipt, { mode: ControlManagementMode.Mechanical }),
      )
      expect(Result.isFailure(corrupt)).toBeTrue()
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer())),
      Effect.timeout('150 seconds'),
    ),
  )
}, 160_000)

test.each([ControlManagementMode.Mechanical])(
  'offline %s preflight verifies source coverage and writes a diagnostic without provider configuration',
  async (management) => {
    const { retained, source, input: base, receipt } = frozenControlFixture()
    const input = { ...base, management }
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const arrivals = `${directory}/arrivals.ndjson.gz`
        yield* fs.writeFile(arrivals, compressedControlFixture(retained.body))
        const preflight = yield* runControlPreflight(input, arrivals, receipt)
        expect(preflight.classification).toBe('INPUT_COMPATIBILITY_ONLY')
        expect(preflight.coverage).toBe(ControlInputCoverage.Incomplete)
        expect(preflight.sourceReceipt).toEqual(receipt.value)
        expect(preflight.sessions).toHaveLength(2)
        expect(preflight.sessions.every((session) => session.scheduledPollCount === 780)).toBeTrue()
        expect(
          preflight.sessions.every(
            (session) =>
              session.scheduledPollCount ===
              session.warmupPollCount + session.entryCutoffPollCount + session.eligiblePollCount,
          ),
        ).toBeTrue()
        expect(preflight).not.toHaveProperty('orders')
        expect(preflight.reportHash).toBe((yield* runControlPreflight(input, arrivals, receipt)).reportHash)
        const inputText = JSON.stringify(input)
        const receiptText = JSON.stringify({
          schemaVersion: 'bayn.replay-source-capture.v2',
          capturedAt: new Date(source.coverageEndMs + 1).toISOString(),
          origin: 'Independently frozen deterministic capture fixture',
          coverageStartMs: source.coverageStartMs,
          coverageEndMs: source.coverageEndMs,
          marketSources: source.marketSources,
          positions: source.positions,
        })
        yield* fs.writeFileString(`${directory}/input.json`, inputText)
        yield* fs.writeFileString(`${directory}/receipt.json`, receiptText)
        const preflightArgs = [
          'bun',
          new URL('../control-study-command.ts', import.meta.url).pathname,
          '--input',
          `${directory}/input.json`,
          '--input-sha256',
          sha256(inputText),
          '--arrivals',
          arrivals,
          '--source-receipt',
          `${directory}/receipt.json`,
          '--source-receipt-sha256',
          sha256(receiptText),
          '--output',
          `${directory}/preflight.json`,
          '--mode',
          'preflight',
        ]
        const preflightChild = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn(preflightArgs, { stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env['PATH'] } }),
          ),
          (process) => Effect.sync(() => process.kill()).pipe(Effect.andThen(Effect.promise(() => process.exited))),
        )
        const preflightStatus = yield* Effect.promise(() => preflightChild.exited)
        const preflightError = yield* Effect.promise(() => new Response(preflightChild.stderr).text())
        expect(preflightStatus).toBe(1)
        expect(preflightError).toContain('Preflight input coverage is INCOMPLETE')
        expect(yield* fs.readFileString(`${directory}/preflight.json`)).toBe(`${JSON.stringify(preflight, null, 2)}\n`)
        yield* fs.writeFile(arrivals, compressedControlFixture(`${retained.body} `))
        expect(Result.isFailure(yield* Effect.result(runControlPreflight(input, arrivals, receipt)))).toBeTrue()
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout('25 seconds')),
    )
  },
  30_000,
)

test('prepareControlStudy binds v60 strictly to V8 Sandbox and rejects V7, Live, and V8 on legacy v50', () => {
  const base = frozenControlFixture()
  const accountId = 'control-study-v60-test'
  const universe = candidateJevProtocolV60Document.universe
  const v8 = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, universe))
  const v7 = Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, universe))
  const v60Build = {
    ...base.input.backtest.build,
    strategyBehaviorHash: jevBehaviorHash,
    strategyParameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60Document)),
  }
  const v60Input = {
    ...base.input,
    riskEnvironment: BrokerEnvironment.Sandbox,
    backtest: { ...base.input.backtest, build: v60Build },
  }

  // Omitted riskPolicy on v60 Sandbox resolves V8.
  const preparedDefault = Result.getOrThrow(prepareControlStudy(v60Input, base.receipt))
  expect(preparedDefault.risk).toEqual({ ...v8, accountId: preparedDefault.prepared.identity.accountId })

  // Explicit V8 riskPolicy on v60 Sandbox resolves V8.
  const preparedExplicit = Result.getOrThrow(prepareControlStudy({ ...v60Input, riskPolicy: v8 }, base.receipt))
  expect(preparedExplicit.risk).toEqual({ ...v8, accountId: preparedExplicit.prepared.identity.accountId })

  // Negatives: v60 rejects V7 and Live; legacy v50 rejects V8.
  expect(Result.isFailure(prepareControlStudy({ ...v60Input, riskPolicy: v7 }, base.receipt))).toBe(true)
  expect(
    Result.isFailure(
      prepareControlStudy({ ...v60Input, riskEnvironment: BrokerEnvironment.Live }, base.receipt),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      prepareControlStudy({ ...v60Input, riskEnvironment: BrokerEnvironment.Live, riskPolicy: v8 }, base.receipt),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      prepareControlStudy(
        { ...base.input, riskEnvironment: BrokerEnvironment.Sandbox, riskPolicy: v8 },
        base.receipt,
      ),
    ),
  ).toBe(true)
})
