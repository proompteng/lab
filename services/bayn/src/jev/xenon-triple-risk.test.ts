import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState, RiskOutcome } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  BaynFeatureFlagsStatic,
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
  formatRecordedEntryFeatureFlags,
  readBaynFeatureFlagsSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from '../feature-flags'
import { strictParseOptions } from '../schemas'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { defaultXenonIntradayCorePolicy, xenonIntradayCoreIdentity } from '../strategy/xenon-intraday-core/policy'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { provenance } from '../testing/runtime-fixtures'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { makeJevEvaluationReceipt, JevOutcome } from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { ownJevObservation } from './observation'
import { makeJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
} from './protocol'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { isXenonSessionReentryGateProtocol } from './session-reentry-policy'
import { isV60PaperXenonDescriptor, isV60PaperXenonProtocol } from './xenon-rolling-flags'
import {
  effectiveXenonRiskMultiplier,
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
} from './xenon-signals'
import { Schema } from 'effect'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000' // $93,005.28
const PAPER_ACCOUNT_BP_MICROS = '372021120000' // 4x DTBP (~$372k)
const TRIPLE_RISK_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

const makeScaleFixture = (options?: {
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly barVolume?: number
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly heldPositions?: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketPriceMicros: string
    readonly stopPriceMicros: string
    readonly stopLimitPriceMicros: string
    readonly profitLimitPriceMicros: string
  }[]
  readonly filledSymbol?: string
}) => {
  const minute = options?.minute ?? 1
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const shortAllowed = options?.shortAllowed ?? true
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS

  const held = options?.heldPositions ?? []
  const positions = held.map((p) => {
    const qty = BigInt(p.quantityAtoms)
    const price = BigInt(p.marketPriceMicros)
    const mv = (qty * price) / quantityScale
    return {
      schemaVersion: 'bayn.position.v2' as const,
      accountId,
      symbol: p.symbol,
      quantityAtoms: p.quantityAtoms,
      averageEntryPriceMicros: p.marketPriceMicros,
      costBasisMicros: mv.toString(),
      marketPriceMicros: p.marketPriceMicros,
      marketValueMicros: mv.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    }
  })
  const normalizedHeld =
    held.length === 0
      ? undefined
      : (() => {
          const seed = normalizationFixture(held.length)
          const bindings = seed.bindings.map((binding, idx) => {
            const p = held[idx]!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            return {
              ...binding,
              symbol: p.symbol,
              quantityAtoms: absQty,
              protection: {
                _tag: qty > 0n ? ('Bracket' as const) : ('EquityShortBracket' as const),
                stopPriceMicros: p.stopPriceMicros,
                stopLimitPriceMicros: p.stopLimitPriceMicros,
                profitLimitPriceMicros: p.profitLimitPriceMicros,
              },
            }
          })
          const rows = seed.snapshot.history.orders.rows.map((observed, idx) => {
            const p = held[idx]!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            const entrySide = qty > 0n ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
            const exitSide = qty > 0n ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
            const children = (observed.value.legs ?? []).map((child, j) => ({
              ...child,
              accountId,
              symbol: p.symbol,
              side: exitSide,
              quantityAtoms: absQty,
              status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
              limitPriceMicros: j === 0 ? p.stopLimitPriceMicros : p.profitLimitPriceMicros,
              ...(j === 0 ? { stopPriceMicros: p.stopPriceMicros } : {}),
              createdAt: observedAt,
              updatedAt: observedAt,
              submittedAt: observedAt,
              observedAt,
            }))
            return {
              ...observed,
              evidence: { ...observed.evidence, observedAt },
              value: {
                ...observed.value,
                accountId,
                symbol: p.symbol,
                side: entrySide,
                status: BrokerOrderStatus.Filled,
                quantityAtoms: absQty,
                filledQuantityAtoms: absQty,
                legs: children,
                createdAt: observedAt,
                updatedAt: observedAt,
                submittedAt: observedAt,
                filledAt: observedAt,
                observedAt,
              },
            }
          })
          return Result.getOrThrow(
            normalizeSnapshot(
              {
                ...seed.snapshot,
                account: { ...seed.snapshot.account, value: { ...seed.snapshot.account.value, id: accountId } },
                history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
              },
              bindings,
            ),
          )
        })()
  const orders =
    normalizedHeld !== undefined
      ? normalizedHeld.orderEvents
          .map((event) => ({
            ...event.order,
            schemaVersion: 'bayn.order.v3' as const,
          }))
          .toSorted((left, right) =>
            left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
          )
      : []
  const protectionGroups = normalizedHeld?.protectionGroups
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders,
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      concurrentDisjointPositions: true,
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => ({
    ...bar,
    close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
    volume: options?.barVolume ?? 50_000,
  }))
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: rawBars,
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: 100.18,
        askPrice: 100.22,
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const print = (offset: number, relativeMs: number, price: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
      }
      return [print(1, -2_000, 100.2), print(2, 100, 100.2)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    snapshot,
    makePricingSnapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    calendar,
    sessionDate,
    protectionGroups,
  }
}

const buildBatchResultForFixture = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  featureFlags: BaynFeatureFlags,
  vetoSymbols: ReadonlySet<string> = new Set(),
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags }),
  )
  const { plan } = prepared
  const startedMs = Date.parse(fixture.observedAt)
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedMs)
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const { buildV59XenonJevRequestFromEntryInput } = yield* Effect.promise(
          () => import('./v59-xenon-candidate-request'),
        )
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = makeV59Response(v59Req, vetoSymbols.has(candidate.symbol) ? { brokenTape: 0.95 } : undefined)
        const startedAt = new Date(startedMs + 10).toISOString()
        const completedAt = new Date(startedMs + 150).toISOString()
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
          disposition: {
            status: 'READY' as const,
            jevRequest: v59Req,
            jevRequestHash: built.jevRequestHash,
          },
        }
        const handoff = {
          ...handoffMaterial,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
        }
        const jev = {
          status: 'RECEIVED' as const,
          inference: {
            requestHash: built.jevRequestHash,
            responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
            startedAt: new Date(startedMs + 30).toISOString(),
            completedAt: new Date(startedMs + 130).toISOString(),
            response,
          },
        }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
            outcome: {
              status: JevOutcome.Completed,
              completion: { handoff, completedAt: new Date(startedMs + 140).toISOString(), jev },
            },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(TestClock.layer())),
  )
  const completedAt = new Date(startedMs + 200).toISOString()
  const decidedAt = new Date(startedMs + 210).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt,
      candidates,
    }),
  )
  return { prepared, plan, batchResult, decidedAt }
}

const buildAndDecodeExecutionDoc = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  compiled: Result.Result.Success<ReturnType<typeof compileJevEntry>>,
  peakEquityMicros = fixture.portfolio.brokerState.account.equityMicros,
) => {
  const { draft, portfolio, protocol, calendar, sessionDate } = fixture
  const { brokerState } = portfolio
  const { account } = brokerState
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(account.accountId, strategy, BrokerEnvironment.Sandbox))
  const evaluatedAt = new Date(Date.parse(compiled.decision.decidedAt) + 50).toISOString()
  const authority = {
    schemaVersion: legacyAuthorityStateSchemaVersion,
    generationHash: compiled.decision.evidence.observation.authorityGenerationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: evaluatedAt,
  }
  const reconciliation: ReconciliationPassResult = {
    brokerState,
    ...(fixture.protectionGroups === undefined ? {} : { protectionGroups: fixture.protectionGroups }),
    report: {
      reconciliation: brokerState.reconciliation,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
        discrepancyCount: 0,
      },
    },
    riskContext: {
      tradingDate: sessionDate,
      authority,
      authorityObservedAt: evaluatedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: account.equityMicros,
      peakEquityMicros,
    },
  }
  const decision = await Effect.runPromise(
    buildCompiledCycleDecision(
      {
        authorityGenerationHash: authority.generationHash,
        cycle: { ...makeInitialCycle(draft, account.observedAt), state: CycleState.Active },
        executionModel: protocol.executionModel,
        policy,
        reconcile: Effect.succeed(reconciliation),
        strategy,
      },
      { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
      { ...compiled, signalDate: sessionDate },
      { schemaVersion: 'bayn.observe-decision-facts.v2', calendar: { value: calendar }, reconciliation, evaluatedAt },
    ).pipe(
      Effect.provideService(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    ),
  )
  return Result.getOrThrow(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(decision))))
}

describe('Xenon v60 3x sizing and risk scale', () => {
  test('effectiveXenonRiskMultiplier enables 3x strictly on v60 Sandbox when xenonTripleRisk=true', () => {
    expect(effectiveXenonRiskMultiplier(candidateJevProtocolV60Document, defaultBaynFeatureFlags)).toBe(1)
    expect(effectiveXenonRiskMultiplier(candidateJevProtocolV60Document, undefined)).toBe(1)
    expect(effectiveXenonRiskMultiplier(candidateJevProtocolV60Document, TRIPLE_RISK_FLAGS)).toBe(3)
    expect(
      effectiveXenonRiskMultiplier(candidateJevProtocolV60Document, TRIPLE_RISK_FLAGS, BrokerEnvironment.Sandbox),
    ).toBe(3)
    expect(
      effectiveXenonRiskMultiplier(candidateJevProtocolV60Document, TRIPLE_RISK_FLAGS, BrokerEnvironment.Live),
    ).toBe(1)
    expect(effectiveXenonRiskMultiplier(candidateJevProtocolV58Document, TRIPLE_RISK_FLAGS)).toBe(1)
    expect(effectiveXenonRiskMultiplier(undefined, TRIPLE_RISK_FLAGS)).toBe(1)
    expect(
      effectiveXenonRiskMultiplier(candidateJevProtocolV59Document, TRIPLE_RISK_FLAGS, BrokerEnvironment.Sandbox),
    ).toBe(1)
    expect(
      effectiveXenonRiskMultiplier(
        { ...candidateJevProtocolV60Document, equityPolicyHash: v59EquityPolicyHash },
        TRIPLE_RISK_FLAGS,
      ),
    ).toBe(1)
    // Historical policy hashes remain unchanged.
    expect(v58EquityPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v59EquityPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(Result.getOrThrow(xenonIntradayCoreIdentity(defaultXenonIntradayCorePolicy)).parameterHash).toMatch(
      /^[0-9a-f]{64}$/,
    )
  })

  test('1-leg LONG at 3x produces ~3x planned shares (weight > 1.0) through full V8 production path and replay', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false })
    const batch1x = await buildBatchResultForFixture(fixture, defaultBaynFeatureFlags)
    const batch3x = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)

    const evidence1x = {
      observation: fixture.observation.payload,
      batchPlan: batch1x.plan,
      batchResult: batch1x.batchResult,
      decidedAt: batch1x.decidedAt,
    }
    const evidence3x = {
      observation: fixture.observation.payload,
      batchPlan: batch3x.plan,
      batchResult: batch3x.batchResult,
      decidedAt: batch3x.decidedAt,
    }

    const target1x = Result.getOrThrow(decideJevEntry(evidence1x))
    const target1xExplicitOff = Result.getOrThrow(decideJevEntry(evidence1x, { featureFlags: defaultBaynFeatureFlags }))
    const target3x = Result.getOrThrow(decideJevEntry(evidence3x, { featureFlags: TRIPLE_RISK_FLAGS }))

    expect('featureFlags' in target1x).toBe(false)
    expect('featureFlags' in target1xExplicitOff).toBe(false)
    expect(Result.getOrThrow(canonicalHashV1Result(target1xExplicitOff))).toBe(
      Result.getOrThrow(canonicalHashV1Result(target1x)),
    )
    expect(target3x.featureFlags).toEqual({
      schemaVersion: entryFeatureFlagsVersion,
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    })
    expect(Object.keys(target3x.featureFlags!).sort()).toEqual([
      'schemaVersion',
      'xenonObservedRanking',
      'xenonTripleRisk',
    ])
    expect(Result.getOrThrow(canonicalHashV1Result(target3x))).not.toBe(
      Result.getOrThrow(canonicalHashV1Result(target1x)),
    )

    expect(target1x.selectedSymbols).toHaveLength(1)
    expect(target3x.selectedSymbols).toEqual(target1x.selectedSymbols)
    const symbol = target3x.selectedSymbols[0]!
    expect(target3x.targetWeights[symbol]!).toBeGreaterThan(1.0)
    expect(target3x.targetWeights[symbol]!).toBeLessThanOrEqual(1.5)

    const pricing1x = fixture.makePricingSnapshot(
      target1x.selectedSymbols,
      new Date(Date.parse(batch1x.decidedAt) + 10).toISOString(),
    )
    const pricing3x = fixture.makePricingSnapshot(
      target3x.selectedSymbols,
      new Date(Date.parse(batch3x.decidedAt) + 10).toISOString(),
    )
    const compiled1x = Result.getOrThrow(compileJevEntry(target1x, fixture.snapshot, pricing1x))
    const compiled3x = Result.getOrThrow(
      compileJevEntry(target3x, fixture.snapshot, pricing3x, { featureFlags: TRIPLE_RISK_FLAGS }),
    )

    const shares1x = BigInt(compiled1x.maximumBuyQuantityAtoms[symbol]!) / quantityScale
    const shares3x = BigInt(compiled3x.maximumBuyQuantityAtoms[symbol]!) / quantityScale
    expect(shares1x).toBeGreaterThan(0n)
    expect(shares3x).toBeGreaterThan(shares1x * 2n)
    expect(shares3x).toBeLessThanOrEqual(shares1x * 3n + 2n)

    const doc3x = await buildAndDecodeExecutionDoc(fixture, compiled3x)
    expect(doc3x.dispatchable).toBe(true)
    expect(doc3x.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    const plannedShares3x = BigInt(doc3x.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    expect(plannedShares3x).toBe(shares3x)

    // Cold-process replay succeeds strictly from persisted target.featureFlags even with no Flipt service.
    const serializedTarget3x = JSON.parse(JSON.stringify(target3x))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema)(serializedTarget3x))).toBe(true)
    const v2TripleOn = {
      schemaVersion: 'bayn.jev-entry-feature-flags.v2',
      xenonTripleRisk: true,
      xenonTightQuoteUnclampedEntry: false,
      xenonP2SingleLegPerWindow: false,
      xenonStrongRollingGate: false,
      xenonRetireRollingEntries: false,
      xenonRollingConvictionMode: false,
      jevEntryEvidenceDriftGuard: false,
      xenonSessionReentryGate: false,
      xenonWinnerHoldExtension: false,
      xenonMatureGivebackExit: false,
    }
    const v3TripleOn = formatRecordedEntryFeatureFlags(TRIPLE_RISK_FLAGS)
    for (const flags of [
      { xenonTripleRisk: true },
      TRIPLE_RISK_FLAGS,
      { ...TRIPLE_RISK_FLAGS, schemaVersion: 'bayn.jev-entry-feature-flags.v1' },
      { ...TRIPLE_RISK_FLAGS, schemaVersion: 'bayn.jev-entry-feature-flags.v4' },
      { ...TRIPLE_RISK_FLAGS, schemaVersion: 'bayn.jev-entry-feature-flags.v2' },
      v2TripleOn,
      { ...v2TripleOn, xenonObservedRanking: false },
      { ...v2TripleOn, xenonRollingConvictionMode: true },
      { ...v3TripleOn, xenonRollingConvictionMode: false },
      { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true },
      { schemaVersion: entryFeatureFlagsVersion, xenonObservedRanking: false },
      { ...v3TripleOn, xenonObservedRanking: 'true' },
    ]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            JevEntryTargetSchema,
            strictParseOptions,
          )({
            ...serializedTarget3x,
            featureFlags: flags,
          }),
        ),
      ).toBe(true)
    }

    // Tampering or stripping featureFlags fails closed.
    const stripped = { ...serializedTarget3x }
    delete stripped.featureFlags
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(stripped))).toBe(true)
    const flipped = { ...serializedTarget3x, featureFlags: defaultBaynFeatureFlags }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(flipped))).toBe(true)

    // Tampering featureFlags inside persisted ExecutionDecisionDocument fails closed.
    const serializedDoc3x = JSON.parse(JSON.stringify(doc3x))
    const tamperedDoc = {
      ...serializedDoc3x,
      strategyDecision: { ...serializedDoc3x.strategyDecision, featureFlags: defaultBaynFeatureFlags },
    }
    expect(Result.isFailure(decodeExecutionDecisionDocument(tamperedDoc))).toBe(true)

    // Stale replay across flag states in compileJevEntry fails closed.
    expect(
      Result.isFailure(
        compileJevEntry(target3x, fixture.snapshot, pricing3x, { featureFlags: defaultBaynFeatureFlags }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(compileJevEntry(target1x, fixture.snapshot, pricing1x, { featureFlags: TRIPLE_RISK_FLAGS })),
    ).toBe(true)
  })

  test('explicit v2 featureFlags receipts are rejected across target and execution document decoders', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false })
    const batch3x = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
    const evidence3x = {
      observation: fixture.observation.payload,
      batchPlan: batch3x.plan,
      batchResult: batch3x.batchResult,
      decidedAt: batch3x.decidedAt,
    }
    const targetV3 = Result.getOrThrow(decideJevEntry(evidence3x, { featureFlags: TRIPLE_RISK_FLAGS }))
    const pricing = fixture.makePricingSnapshot(
      targetV3.selectedSymbols,
      new Date(Date.parse(batch3x.decidedAt) + 10).toISOString(),
    )
    const compiledV3 = Result.getOrThrow(
      compileJevEntry(targetV3, fixture.snapshot, pricing, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const docV3 = await buildAndDecodeExecutionDoc(fixture, compiledV3)

    const v2TenField = {
      schemaVersion: 'bayn.jev-entry-feature-flags.v2',
      xenonTripleRisk: true,
      xenonTightQuoteUnclampedEntry: false,
      xenonP2SingleLegPerWindow: false,
      xenonStrongRollingGate: false,
      xenonRetireRollingEntries: false,
      xenonRollingConvictionMode: false,
      jevEntryEvidenceDriftGuard: false,
      xenonSessionReentryGate: false,
      xenonWinnerHoldExtension: false,
      xenonMatureGivebackExit: false,
    }
    const v2TwoField = {
      schemaVersion: 'bayn.jev-entry-feature-flags.v2',
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    }
    const rawTargetV3 = JSON.parse(JSON.stringify(targetV3))
    const rawDocV3 = JSON.parse(JSON.stringify(docV3))
    for (const v2Flags of [v2TenField, v2TwoField]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(
            JevEntryTargetSchema,
            strictParseOptions,
          )({
            ...rawTargetV3,
            featureFlags: v2Flags,
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          decodeExecutionDecisionDocument({
            ...rawDocV3,
            strategyDecision: { ...rawDocV3.strategyDecision, featureFlags: v2Flags },
          }),
        ),
      ).toBe(true)
    }
  })

  test('V60 featureFlags and reentry scope match exact bayn.jev.protocol.v60 only (not v59 or hypothetical v61)', () => {
    expect(isV60PaperXenonProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV59Document)).toBe(false)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV58Document)).toBe(false)
    expect(isXenonSessionReentryGateProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(isXenonSessionReentryGateProtocol(candidateJevProtocolV59Document)).toBe(false)
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v61',
        sandboxOnly: true,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(false)
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v60',
        sandboxOnly: false,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(false)
    expect(
      isV60PaperXenonDescriptor({
        schemaVersion: 'bayn.jev.protocol.v60',
        sandboxOnly: true,
        capabilities: { xenon: true, xenonJevSystemOneFilter: true },
      }),
    ).toBe(true)
  })

  test('xenonObservedRanking emits minimal 2-field v3 and enforces strict replay and compile binding', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false })
    const batch = await buildBatchResultForFixture(fixture, defaultBaynFeatureFlags)
    const evidence = {
      observation: fixture.observation.payload,
      batchPlan: batch.plan,
      batchResult: batch.batchResult,
      decidedAt: batch.decidedAt,
    }
    const rankingOnly = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const targetAbsent = Result.getOrThrow(decideJevEntry(evidence))
    const targetFalse = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: defaultBaynFeatureFlags }))
    expect(Result.isFailure(decideJevEntry(evidence, { featureFlags: rankingOnly }))).toBe(true)
    const ranked = await buildBatchResultForFixture(fixture, rankingOnly)
    const rankedEvidence = {
      observation: fixture.observation.payload,
      batchPlan: ranked.plan,
      batchResult: ranked.batchResult,
      decidedAt: ranked.decidedAt,
    }
    expect(Result.isFailure(decideJevEntry(rankedEvidence))).toBe(true)
    const targetOn = Result.getOrThrow(decideJevEntry(rankedEvidence, { featureFlags: rankingOnly }))

    expect('featureFlags' in targetAbsent).toBe(false)
    expect('featureFlags' in targetFalse).toBe(false)
    expect(Result.getOrThrow(canonicalHashV1Result(targetFalse))).toBe(
      Result.getOrThrow(canonicalHashV1Result(targetAbsent)),
    )
    expect(targetOn.featureFlags).toEqual({
      schemaVersion: entryFeatureFlagsVersion,
      xenonTripleRisk: false,
      xenonObservedRanking: true,
    })
    expect(Object.keys(targetOn.featureFlags!).sort()).toEqual([
      'schemaVersion',
      'xenonObservedRanking',
      'xenonTripleRisk',
    ])
    expect(Result.getOrThrow(canonicalHashV1Result(targetOn))).not.toBe(
      Result.getOrThrow(canonicalHashV1Result(targetAbsent)),
    )

    const coldOn = JSON.parse(JSON.stringify(targetOn))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldOn))).toBe(true)

    const pricing = fixture.makePricingSnapshot(
      targetOn.selectedSymbols,
      new Date(Date.parse(ranked.decidedAt) + 10).toISOString(),
    )
    expect(Result.isSuccess(compileJevEntry(targetOn, fixture.snapshot, pricing))).toBe(true)
    expect(Result.isSuccess(compileJevEntry(targetOn, fixture.snapshot, pricing, { featureFlags: rankingOnly }))).toBe(
      true,
    )
    expect(
      Result.isFailure(compileJevEntry(targetOn, fixture.snapshot, pricing, { featureFlags: defaultBaynFeatureFlags })),
    ).toBe(true)
    expect(
      Result.isFailure(compileJevEntry(targetAbsent, fixture.snapshot, pricing, { featureFlags: rankingOnly })),
    ).toBe(true)
  })

  test('BaynFeatureFlagsService drives strategy.definition.decide 3x vs 1x planned shares', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false })
    const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
    const evidence = {
      observation: fixture.observation.payload,
      batchPlan: batch.plan,
      batchResult: batch.batchResult,
      decidedAt: batch.decidedAt,
    }
    const strategy = makeJevStrategyRuntime(fixture.protocol, provenance)
    const decideWithLayer = (layer: ReturnType<typeof BaynFeatureFlagsStatic>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const featureFlags = yield* readBaynFeatureFlagsSnapshot
          return Result.getOrThrow(
            strategy.definition.decide({
              market: {
                ...evidence,
                observation: {
                  ...evidence.observation,
                  manifest: { ...evidence.observation.manifest },
                },
              },
              featureFlags,
            }),
          )
        }).pipe(Effect.provide(layer)),
      )

    const offTarget = await decideWithLayer(BaynFeatureFlagsStatic({ xenonTripleRisk: false }))
    const onTarget = await decideWithLayer(BaynFeatureFlagsStatic({ xenonTripleRisk: true }))
    const symbol = onTarget.selectedSymbols[0]!
    expect(offTarget.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(onTarget.schemaVersion).toBe('bayn.jev-entry-target.v7')
    expect(onTarget.targetWeights[symbol]!).toBeGreaterThan(offTarget.targetWeights[symbol]! * 2)
    expect(offTarget.schemaVersion === 'bayn.jev-entry-target.v7' && 'featureFlags' in offTarget).toBe(false)
    expect(onTarget.schemaVersion === 'bayn.jev-entry-target.v7' && onTarget.featureFlags?.xenonTripleRisk).toBe(true)
  })

  test('1-leg SHORT at 3x scales shares ~3x when buying power suffices and clips cleanly under tight collateral', async () => {
    const plenty = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const plan3x = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(plenty.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const dirs3x = plan3x.fullOriginatingOrders.filter(
      (o) => o.action === 'ENTER' && o.tag.startsWith('F1_') && o.tag !== 'F1_MEGA_HEDGE',
    )
    // Affordable 2-leg F1 basket (veto 2 directional legs) stays unclipped at exact 3x.
    const vetoTwoDirs = new Set(dirs3x.slice(0, 2).map((o) => o.symbol))
    const batch1x = await buildBatchResultForFixture(plenty, defaultBaynFeatureFlags, vetoTwoDirs)
    const batch3x = await buildBatchResultForFixture(plenty, TRIPLE_RISK_FLAGS, vetoTwoDirs)

    const target1x = Result.getOrThrow(
      decideJevEntry({
        observation: plenty.observation.payload,
        batchPlan: batch1x.plan,
        batchResult: batch1x.batchResult,
        decidedAt: batch1x.decidedAt,
      }),
    )
    const target3x = Result.getOrThrow(
      decideJevEntry(
        {
          observation: plenty.observation.payload,
          batchPlan: batch3x.plan,
          batchResult: batch3x.batchResult,
          decidedAt: batch3x.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const symbol = target3x.selectedSymbols[0]!
    expect(target3x.targetWeights[symbol]!).toBeLessThan(target1x.targetWeights[symbol]! * 2.5)
    const pricing1x = plenty.makePricingSnapshot(
      target1x.selectedSymbols,
      new Date(Date.parse(batch1x.decidedAt) + 10).toISOString(),
    )
    const pricing3x = plenty.makePricingSnapshot(
      target3x.selectedSymbols,
      new Date(Date.parse(batch3x.decidedAt) + 10).toISOString(),
    )
    const compiled1x = Result.getOrThrow(compileJevEntry(target1x, plenty.snapshot, pricing1x))
    const compiled3x = Result.getOrThrow(
      compileJevEntry(target3x, plenty.snapshot, pricing3x, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const shares1x = BigInt(compiled1x.maximumSellQuantityAtoms[symbol]!) / quantityScale
    const shares3x = BigInt(compiled3x.maximumSellQuantityAtoms[symbol]!) / quantityScale
    expect(shares3x).toBe(shares1x * 3n)

    const doc3x = await buildAndDecodeExecutionDoc(plenty, compiled3x)
    expect(doc3x.dispatchable).toBe(true)

    // Full 4-leg F1 basket proportionally clips Leg 1 below raw 3x to fit $278,717 / $372k BP.
    const fullBatch3x = await buildBatchResultForFixture(plenty, TRIPLE_RISK_FLAGS)
    const fullTarget3x = Result.getOrThrow(
      decideJevEntry(
        {
          observation: plenty.observation.payload,
          batchPlan: fullBatch3x.plan,
          batchResult: fullBatch3x.batchResult,
          decidedAt: fullBatch3x.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const fullPricing3x = plenty.makePricingSnapshot(
      fullTarget3x.selectedSymbols,
      new Date(Date.parse(fullBatch3x.decidedAt) + 10).toISOString(),
    )
    const fullCompiled3x = Result.getOrThrow(
      compileJevEntry(fullTarget3x, plenty.snapshot, fullPricing3x, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const fullF1Shares = BigInt(fullCompiled3x.maximumSellQuantityAtoms[symbol]!) / quantityScale
    const rawHedge3x = plan3x.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!
    const rawHedgeShares3x = rawHedge3x.action === 'ENTER' ? rawHedge3x.notionalMicros / 99_980_000n : 0n
    expect(fullF1Shares).toBeGreaterThan(0n)
    expect(fullF1Shares).toBeLessThan(rawHedgeShares3x)

    // Tight buying power ($93k BP -> max $62k short notional at 150% Reg-T collateral) clips 4-leg F1 further.
    const tight = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      buyingPowerMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    const tightBatch3x = await buildBatchResultForFixture(tight, TRIPLE_RISK_FLAGS)
    const tightTarget3x = Result.getOrThrow(
      decideJevEntry(
        {
          observation: tight.observation.payload,
          batchPlan: tightBatch3x.plan,
          batchResult: tightBatch3x.batchResult,
          decidedAt: tightBatch3x.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const tightPricing3x = tight.makePricingSnapshot(
      tightTarget3x.selectedSymbols,
      new Date(Date.parse(tightBatch3x.decidedAt) + 10).toISOString(),
    )
    const tightCompiled3x = Result.getOrThrow(
      compileJevEntry(tightTarget3x, tight.snapshot, tightPricing3x, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const tightShares = BigInt(tightCompiled3x.maximumSellQuantityAtoms[symbol]!) / quantityScale
    expect(tightShares).toBeGreaterThan(0n)
    expect(tightShares).toBeLessThan(fullF1Shares)
  })

  test('F1 hedge rescales proportionally once at 3x when a directional leg is vetoed', async () => {
    const fixture = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const plan1x = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2 }))
    const plan3x = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const dirs3x = plan3x.fullOriginatingOrders.filter(
      (o) => o.action === 'ENTER' && o.tag.startsWith('F1_') && o.tag !== 'F1_MEGA_HEDGE',
    )
    const hedge1x = plan1x.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    const hedge3x = plan3x.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    expect(hedge3x.notionalUsd).toBeCloseTo(hedge1x.notionalUsd * 3, 1)
    expect(dirs3x.length).toBeGreaterThanOrEqual(2)

    // Veto one directional leg (3 surviving legs > $278,717): hedge rescales post-veto AND clips proportionally to fit $278,717.
    const vetoedDir = dirs3x[0]!
    const batch3xVeto = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS, new Set([vetoedDir.symbol]))
    const target3xVeto = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batch3xVeto.plan,
          batchResult: batch3xVeto.batchResult,
          decidedAt: batch3xVeto.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(target3xVeto.selectedSymbols).toEqual([hedge3x.symbol])
    const hedgePlan = target3xVeto.exitPolicy.plans[hedge3x.symbol]!
    const hedgeEntryMicros = BigInt(
      'minimumEntryPriceMicros' in hedgePlan.levels
        ? hedgePlan.levels.minimumEntryPriceMicros
        : hedgePlan.levels.maximumEntryPriceMicros,
    )
    const hedgeNotional = (BigInt(hedgePlan.maximumQuantityAtoms) / quantityScale) * hedgeEntryMicros
    const totalDir3x = dirs3x.reduce((s, o) => s + (o.action === 'ENTER' ? o.notionalMicros : 0n), 0n)
    const remainingDir3x = totalDir3x - (vetoedDir.action === 'ENTER' ? vetoedDir.notionalMicros : 0n)
    const expectedHedge3x = (hedge3x.notionalMicros * remainingDir3x) / totalDir3x
    const expectedClippedHedge3x = (expectedHedge3x * 278_717_000_000n) / (expectedHedge3x + remainingDir3x)
    expect(hedgeNotional).toBeLessThan(expectedHedge3x)
    expect(hedgeNotional).toBeGreaterThan(expectedClippedHedge3x - hedgeEntryMicros * 2n)
    expect(hedgeNotional).toBeLessThanOrEqual(expectedClippedHedge3x + hedgeEntryMicros * 2n)
    expect(hedgeNotional).toBeGreaterThan(hedge1x.notionalMicros)

    // Veto two directional legs (2 surviving legs <= $278,717): hedge rescales cleanly with zero extra clipping.
    const vetoTwo = new Set(dirs3x.slice(0, 2).map((o) => o.symbol))
    const batch3xTwoVeto = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS, vetoTwo)
    const target3xTwoVeto = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batch3xTwoVeto.plan,
          batchResult: batch3xTwoVeto.batchResult,
          decidedAt: batch3xTwoVeto.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(target3xTwoVeto.selectedSymbols).toEqual([hedge3x.symbol])
    const hedge2Plan = target3xTwoVeto.exitPolicy.plans[hedge3x.symbol]!
    const hedge2Notional = (BigInt(hedge2Plan.maximumQuantityAtoms) / quantityScale) * hedgeEntryMicros
    const remainingDir2 = dirs3x.slice(2).reduce((s, o) => s + (o.action === 'ENTER' ? o.notionalMicros : 0n), 0n)
    const expectedHedge2 = (hedge3x.notionalMicros * remainingDir2) / totalDir3x
    expect(hedge2Notional).toBeGreaterThan(expectedHedge2 - hedgeEntryMicros * 2n)
    expect(hedge2Notional).toBeLessThanOrEqual(expectedHedge2 + hedgeEntryMicros * 2n)
  })

  test('2-leg concurrent disjoint basket passes at full 3x when open risk fits and clips when headroom is tighter', async () => {
    const base = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const plan3x = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const hedge3x = plan3x.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!
    const dirs3x = plan3x.fullOriginatingOrders.filter(
      (o) => o.action === 'ENTER' && o.tag.startsWith('F1_') && o.tag !== 'F1_MEGA_HEDGE',
    )
    expect(hedge3x.action).toBe('ENTER')
    // A funded short hedge no longer consumes the V7 aggregate budget.
    const leg1QtyAtoms = (1080n * quantityScale).toString()
    const fixture2 = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      filledSymbol: hedge3x.symbol,
      heldPositions: [
        {
          symbol: hedge3x.symbol,
          quantityAtoms: `-${leg1QtyAtoms}`,
          marketPriceMicros: '100200000',
          stopPriceMicros: '101710000',
          stopLimitPriceMicros: '101920000',
          profitLimitPriceMicros: '85170000',
        },
      ],
    })
    const batch2 = await buildBatchResultForFixture(fixture2, TRIPLE_RISK_FLAGS)
    const target2 = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture2.observation.payload,
          batchPlan: batch2.plan,
          batchResult: batch2.batchResult,
          decidedAt: batch2.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(target2.selectedSymbols).toHaveLength(1)
    const leg2Sym = target2.selectedSymbols[0]!
    expect(leg2Sym).not.toBe(hedge3x.symbol)
    const pricing2 = fixture2.makePricingSnapshot(
      target2.selectedSymbols,
      new Date(Date.parse(batch2.decidedAt) + 10).toISOString(),
    )
    const compiled2 = Result.getOrThrow(
      compileJevEntry(target2, fixture2.snapshot, pricing2, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const leg2Shares = BigInt(compiled2.maximumBuyQuantityAtoms[leg2Sym]!) / quantityScale
    expect(leg2Shares).toBeGreaterThan(0n)
    const doc2 = await buildAndDecodeExecutionDoc(fixture2, compiled2)
    expect(doc2.dispatchable).toBe(true)
    expect(doc2.deltaRisk.length).toBeGreaterThan(0)
    expect(doc2.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    const plannedLeg2Shares = BigInt(doc2.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    expect(plannedLeg2Shares).toBe(leg2Shares)
    // All 3 remaining directional legs share $170.5k remaining gross proportionally.
    expect(plannedLeg2Shares).toBe(529n)

    // When 2 other directional legs are vetoed, the single remaining directional leg fits unclipped at 1076n shares.
    const otherTwoDirs = new Set(
      dirs3x
        .filter((o) => o.symbol !== leg2Sym)
        .slice(0, 2)
        .map((o) => o.symbol),
    )
    const batch2Affordable = await buildBatchResultForFixture(fixture2, TRIPLE_RISK_FLAGS, otherTwoDirs)
    const target2Affordable = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture2.observation.payload,
          batchPlan: batch2Affordable.plan,
          batchResult: batch2Affordable.batchResult,
          decidedAt: batch2Affordable.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const affordableSym = target2Affordable.selectedSymbols[0]!
    const pricing2Affordable = fixture2.makePricingSnapshot(
      target2Affordable.selectedSymbols,
      new Date(Date.parse(batch2Affordable.decidedAt) + 10).toISOString(),
    )
    const compiled2Affordable = Result.getOrThrow(
      compileJevEntry(target2Affordable, fixture2.snapshot, pricing2Affordable, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const affordableShares = BigInt(compiled2Affordable.maximumBuyQuantityAtoms[affordableSym]!) / quantityScale
    expect(affordableShares).toBe(1076n)

    // A higher prior peak leaves only $3,000 of drawdown room, including the hedge, clipping the unclipped 1076n leg.
    const constrainedPeak = (BigInt(fixture2.portfolio.brokerState.account.equityMicros) + 13_867_370_000n).toString()
    const limited = await buildAndDecodeExecutionDoc(fixture2, compiled2Affordable, constrainedPeak)
    expect(limited.dispatchable).toBe(true)
    const limitedShares = BigInt(limited.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    expect(limitedShares).toBeGreaterThan(0n)
    expect(limitedShares).toBeLessThan(affordableShares)

    // Independently stress the 1,125 bp aggregate limit with a wider held stop.
    const fixtureTight = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      filledSymbol: hedge3x.symbol,
      heldPositions: [
        {
          symbol: hedge3x.symbol,
          quantityAtoms: `-${leg1QtyAtoms}`,
          marketPriceMicros: '100200000',
          stopPriceMicros: '108950000',
          stopLimitPriceMicros: '109160000',
          profitLimitPriceMicros: '85170000',
        },
      ],
    })
    const batchTight = await buildBatchResultForFixture(fixtureTight, TRIPLE_RISK_FLAGS)
    const targetTight = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixtureTight.observation.payload,
          batchPlan: batchTight.plan,
          batchResult: batchTight.batchResult,
          decidedAt: batchTight.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const tightSym = targetTight.selectedSymbols[0]!
    const pricingTight = fixtureTight.makePricingSnapshot(
      targetTight.selectedSymbols,
      new Date(Date.parse(batchTight.decidedAt) + 10).toISOString(),
    )
    const compiledTight = Result.getOrThrow(
      compileJevEntry(targetTight, fixtureTight.snapshot, pricingTight, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const tightShares = BigInt(compiledTight.maximumBuyQuantityAtoms[tightSym]!) / quantityScale
    expect(tightShares).toBeGreaterThan(0n)
    expect(tightShares).toBeLessThan(leg2Shares)
    const docTight = await buildAndDecodeExecutionDoc(fixtureTight, compiledTight)
    expect(docTight.dispatchable).toBe(true)
  })

  test('v58 and Live environment refuse 3x scaling', () => {
    const strategy = makeJevStrategyRuntime(
      nativeJevMarketInputs(JevPurpose.Entry, '2026-12-29T14:32:01.000Z', candidateJevProtocolV60Document).protocol,
      provenance,
    )
    expect(Result.isFailure(strategyExecutionRiskPolicy('acc-1', strategy, BrokerEnvironment.Live))).toBe(true)
    expect(effectiveXenonRiskMultiplier(candidateJevProtocolV58Document, TRIPLE_RISK_FLAGS)).toBe(1)
  })
})
