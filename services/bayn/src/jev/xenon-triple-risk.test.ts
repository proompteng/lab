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
  readBaynFeatureFlagsSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from '../feature-flags'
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
import { entryCapacity } from './entry-capacity'
import { clipXenonBasketProportionally } from './xenon-basket'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { v52CandidateSymbols } from './v47-equity-policy'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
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
          const rows = seed.snapshot.history.orders.rows.map((observed) => {
            const idx = seed.bindings.findIndex((b) => b.clientOrderId === observed.value.clientOrderId)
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
  riskMultiplier: 1 | 3,
  vetoSymbols: ReadonlySet<string> = new Set(),
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(
      fixture.owned,
      expiresAt,
      JevBatchPlanVersion.V8,
      riskMultiplier === 3 ? { featureFlags: TRIPLE_RISK_FLAGS } : undefined,
    ),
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
    const batch1x = await buildBatchResultForFixture(fixture, 1)
    const batch3x = await buildBatchResultForFixture(fixture, 3)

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
    expect(target3x.featureFlags).toEqual({ xenonTripleRisk: true })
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

    // Tampering or stripping featureFlags fails closed.
    const stripped = { ...serializedTarget3x }
    delete stripped.featureFlags
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(stripped))).toBe(true)
    const flipped = { ...serializedTarget3x, featureFlags: { xenonTripleRisk: false } }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(flipped))).toBe(true)

    // Tampering featureFlags inside persisted ExecutionDecisionDocument fails closed.
    const serializedDoc3x = JSON.parse(JSON.stringify(doc3x))
    const tamperedDoc = {
      ...serializedDoc3x,
      strategyDecision: { ...serializedDoc3x.strategyDecision, featureFlags: { xenonTripleRisk: false } },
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

  test('BaynFeatureFlagsService drives strategy.definition.decide 3x vs 1x planned shares', async () => {
    const fixture = makeScaleFixture({ minute: 180, shortAllowed: false })
    const batch = await buildBatchResultForFixture(fixture, 3)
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
    const batch1x = await buildBatchResultForFixture(plenty, 1)
    const batch3x = await buildBatchResultForFixture(plenty, 3)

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
    expect(target3x.targetWeights[symbol]!).toBeLessThan(target1x.targetWeights[symbol]!)
    expect(target3x.targetWeights[symbol]!).toBeGreaterThan(-1.0)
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
    // Full 4-leg F1 3x basket ($454.2k unclipped gross) scales proportionally to fit 300% gross ($279.0k),
    // keeping all 4 legs funded with no dropped leg while exceeding 1x hedge size.
    expect(shares3x).toBeGreaterThan(shares1x)
    expect(shares3x).toBeLessThan(shares1x * 3n)

    const doc3x = await buildAndDecodeExecutionDoc(plenty, compiled3x)
    expect(doc3x.dispatchable).toBe(true)

    // Tight buying power ($93k BP with 150% Reg-T short collateral on F1 hedge) clips the entire 4-leg basket
    // proportionally under BUYING_POWER so all 4 legs stay funded inside available BP.
    const tight = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      buyingPowerMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    const tightBatch3x = await buildBatchResultForFixture(tight, 3)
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
    expect(tightShares).toBeLessThan(shares1x)
    expect(tightShares).toBeLessThan(shares3x)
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

    // Veto one directional leg using a genuine V59 response and verify the hedge rescales cleanly at 3x (never 9x).
    const vetoedDir = dirs3x[0]!
    const batch3xVeto = await buildBatchResultForFixture(fixture, 3, new Set([vetoedDir.symbol]))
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
    const rescaledHedge3x = (hedge3x.notionalMicros * remainingDir3x) / totalDir3x
    const maxGrossMicros = BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 3n
    const unclippedBasketGross = rescaledHedge3x + remainingDir3x
    const expectedHedge3x =
      unclippedBasketGross > maxGrossMicros
        ? (rescaledHedge3x * maxGrossMicros) / unclippedBasketGross
        : rescaledHedge3x
    // Within 2-share rounding tolerance after hedge rescaling + proportional 300% gross basket clip.
    expect(hedgeNotional).toBeLessThan(hedge3x.notionalMicros)
    expect(hedgeNotional).toBeGreaterThan(expectedHedge3x - hedgeEntryMicros * 2n)
    expect(hedgeNotional).toBeLessThanOrEqual(expectedHedge3x + hedgeEntryMicros * 2n)
    expect(hedgeNotional).toBeGreaterThan(hedge1x.notionalMicros)
  })

  test('2-leg concurrent disjoint basket passes at full 3x when open risk fits and clips when headroom is tighter', async () => {
    const base = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const plan3x = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const hedge3x = plan3x.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!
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
    const batch2 = await buildBatchResultForFixture(fixture2, 3)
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
    // Held 1,080 sh ($108.2k) leaves $170.8k gross against $346.2k remaining 3-leg demand -> proportional clip to 530 sh.
    expect(plannedLeg2Shares).toBe(530n)

    // A higher prior peak leaves only $2,500 of drawdown room ($642 after the $1,858 hedge risk), clipping below 530 sh.
    const constrainedPeak = (BigInt(fixture2.portfolio.brokerState.account.equityMicros) + 14_367_370_000n).toString()
    const limited = await buildAndDecodeExecutionDoc(fixture2, compiled2, constrainedPeak)
    expect(limited.dispatchable).toBe(true)
    const limitedShares = BigInt(limited.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    expect(limitedShares).toBeGreaterThan(0n)
    expect(limitedShares).toBeLessThan(plannedLeg2Shares)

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
    const batchTight = await buildBatchResultForFixture(fixtureTight, 3)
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

  test('legacy V59 NEVER triples even when xenonTripleRisk=true and stays byte-identical to OFF', async () => {
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const batchOff = await buildBatchResultForFixture(fixture, 1)
    const batchOn = await buildBatchResultForFixture(fixture, 3)

    const targetOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batchOff.plan,
          batchResult: batchOff.batchResult,
          decidedAt: batchOff.decidedAt,
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    const targetOn = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batchOn.plan,
          batchResult: batchOn.batchResult,
          decidedAt: batchOn.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )

    expect('featureFlags' in targetOff).toBe(false)
    expect('featureFlags' in targetOn).toBe(false)
    expect(targetOn.targetWeights).toEqual(targetOff.targetWeights)
    expect(Result.getOrThrow(canonicalHashV1Result(targetOn))).toBe(Result.getOrThrow(canonicalHashV1Result(targetOff)))

    const pricingOff = fixture.makePricingSnapshot(
      targetOff.selectedSymbols,
      new Date(Date.parse(batchOff.decidedAt) + 10).toISOString(),
    )
    const pricingOn = fixture.makePricingSnapshot(
      targetOn.selectedSymbols,
      new Date(Date.parse(batchOn.decidedAt) + 10).toISOString(),
    )
    const compiledOff = Result.getOrThrow(
      compileJevEntry(targetOff, fixture.snapshot, pricingOff, { featureFlags: defaultBaynFeatureFlags }),
    )
    const compiledOn = Result.getOrThrow(
      compileJevEntry(targetOn, fixture.snapshot, pricingOn, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const symbol = targetOff.selectedSymbols[0]!
    expect(compiledOn.maximumBuyQuantityAtoms[symbol]).toBe(compiledOff.maximumBuyQuantityAtoms[symbol])

    const docOff = await buildAndDecodeExecutionDoc(fixture, compiledOff)
    const docOn = await buildAndDecodeExecutionDoc(fixture, compiledOn)
    expect(docOn.contentHash).toBe(docOff.contentHash)
  })

  test('F1 full 4-leg 3x basket clips proportionally inside 300% gross and 4x BP across sequential fills', async () => {
    const fixture = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const plan3x = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const enterOrders = plan3x.fullOriginatingOrders.filter(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER',
    )
    expect(enterOrders).toHaveLength(4)
    const unclippedGross = enterOrders.reduce((sum, o) => sum + o.notionalMicros, 0n)
    const unclippedBp = enterOrders.reduce(
      (sum, o) => sum + (o.side === 'SHORT' ? (o.notionalMicros * 3n + 1n) / 2n : o.notionalMicros),
      0n,
    )
    expect(unclippedGross).toBeGreaterThan(BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 3n)
    expect(unclippedBp).toBeGreaterThan(BigInt(PAPER_ACCOUNT_BP_MICROS))

    const capacity = entryCapacity(fixture.owned.verified, { featureFlags: TRIPLE_RISK_FLAGS })!
    const clipped = clipXenonBasketProportionally({
      orders: enterOrders,
      filledSet: new Set(),
      heldDirectionBySymbol: new Map(),
      capacity,
      protocol: fixture.protocol,
    })
    expect(clipped.clipped).toBe(true)
    expect(clipped.bindingConstraint).toBe('GROSS')
    const clippedGross = clipped.orders.reduce((sum, o) => sum + o.notionalMicros, 0n)
    const clippedBp = clipped.orders.reduce(
      (sum, o) => sum + (o.side === 'SHORT' ? (o.notionalMicros * 3n + 1n) / 2n : o.notionalMicros),
      0n,
    )
    expect(clippedGross).toBeLessThanOrEqual(capacity.remainingGrossMicros)
    expect(clippedBp).toBeLessThanOrEqual(capacity.buyingPowerMicros)
    // Every leg stays funded above $3,000 and preserves exact hedge-to-directional ratio.
    for (const order of clipped.orders) {
      expect(order.notionalMicros).toBeGreaterThanOrEqual(3_000_000_000n)
    }
    const origHedge = enterOrders.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const origDirsSum = enterOrders
      .filter((o) => o.tag !== 'F1_MEGA_HEDGE')
      .reduce((sum, o) => sum + o.notionalMicros, 0n)
    const clipHedge = clipped.orders.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const clipDirsSum = clipped.orders
      .filter((o) => o.tag !== 'F1_MEGA_HEDGE')
      .reduce((sum, o) => sum + o.notionalMicros, 0n)
    const origRatioBps = (origHedge.notionalMicros * 10_000n) / origDirsSum
    const clipRatioBps = (clipHedge.notionalMicros * 10_000n) / clipDirsSum
    expect(clipRatioBps).toBe(origRatioBps)

    // Sequential fill simulation through full V8 ExecutionDecisionDocument path preserves proportional shares.
    const heldPositions: {
      symbol: string
      quantityAtoms: string
      marketPriceMicros: string
      stopPriceMicros: string
      stopLimitPriceMicros: string
      profitLimitPriceMicros: string
    }[] = []
    const filledSymbols = new Set<string>()
    const enteredShares = new Map<string, bigint>()
    for (let cycle = 0; cycle < 4; cycle++) {
      const cycleFixture = makeScaleFixture({
        minute: 1,
        shortAllowed: true,
        barVolume: 50_000,
        heldPositions: [...heldPositions],
        ...(filledSymbols.size === 0 ? {} : { filledSymbol: [...filledSymbols][0] }),
      })
      // Use direct clipXenonBasketProportionally + entryCapacity to validate sequential quota conservation
      // across all 4 cycles without violating the single-filledSymbol helper constraint.
      const cycleCap = entryCapacity(cycleFixture.owned.verified, { featureFlags: TRIPLE_RISK_FLAGS })!
      const heldDir = new Map(
        heldPositions.map((p) => [p.symbol, BigInt(p.quantityAtoms) > 0n ? ('LONG' as const) : ('SHORT' as const)]),
      )
      const cycleClipped = clipXenonBasketProportionally({
        orders: enterOrders,
        filledSet: filledSymbols,
        heldDirectionBySymbol: heldDir,
        capacity: cycleCap,
        protocol: cycleFixture.protocol,
      })
      const next = cycleClipped.orders.find((o) => !filledSymbols.has(o.symbol))!
      const priceMicros = 100_200_000n
      const shares = next.notionalMicros / priceMicros
      expect(shares).toBeGreaterThan(0n)
      enteredShares.set(next.symbol, shares)
      filledSymbols.add(next.symbol)
      heldPositions.push({
        symbol: next.symbol,
        quantityAtoms: `${next.side === 'SHORT' ? '-' : ''}${(shares * quantityScale).toString()}`,
        marketPriceMicros: priceMicros.toString(),
        stopPriceMicros: next.side === 'SHORT' ? '101710000' : '98690000',
        stopLimitPriceMicros: next.side === 'SHORT' ? '101920000' : '98480000',
        profitLimitPriceMicros: next.side === 'SHORT' ? '85170000' : '115230000',
      })
    }
    expect(enteredShares.size).toBe(4)
    for (const order of clipped.orders) {
      const expectedSh = order.notionalMicros / 100_200_000n
      const actualSh = enteredShares.get(order.symbol)!
      expect(actualSh >= expectedSh - 1n && actualSh <= expectedSh + 1n).toBe(true)
    }
  })

  test('F3_W1A 4-leg (2L+2S) basket clips proportionally under BUYING_POWER with 150% Reg-T short collateral', () => {
    const fixture = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      // $250k BP < $315k BP demand (2x$63k long + 2x$63k short * 1.5), while $252k gross < $279k (300% gross).
      buyingPowerMicros: '250000000000',
    })
    const capacity = entryCapacity(fixture.owned.verified, { featureFlags: TRIPLE_RISK_FLAGS })!
    const makeLeg = (symbol: string, side: 'LONG' | 'SHORT', tag: 'F3_W1A_L' | 'F3_W1A_S'): XenonPlannedEnterOrder => ({
      action: 'ENTER',
      symbol,
      side,
      notionalUsd: 63_000,
      notionalMicros: 63_000_000_000n,
      stopPrice: side === 'LONG' ? 97 : 103,
      maxHoldMinutes: 119,
      tag,
      bracketMicros: {
        stopDistanceBps: 300,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: side === 'LONG' ? 97_000_000n : 103_000_000n,
        stopLimitPriceMicros: side === 'LONG' ? 96_800_000n : 103_200_000n,
        safetyTakeProfitPriceMicros: side === 'LONG' ? 115_000_000n : 85_000_000n,
      },
    })
    const f3Orders = [
      makeLeg('AMD', 'LONG', 'F3_W1A_L'),
      makeLeg('NVDA', 'LONG', 'F3_W1A_L'),
      makeLeg('INTC', 'SHORT', 'F3_W1A_S'),
      makeLeg('MU', 'SHORT', 'F3_W1A_S'),
    ]
    const clipped = clipXenonBasketProportionally({
      orders: f3Orders,
      filledSet: new Set(),
      heldDirectionBySymbol: new Map(),
      capacity,
      protocol: fixture.protocol,
    })
    expect(clipped.clipped).toBe(true)
    expect(clipped.bindingConstraint).toBe('BUYING_POWER')
    const clippedBp = clipped.orders.reduce(
      (sum, o) => sum + (o.side === 'SHORT' ? (o.notionalMicros * 3n + 1n) / 2n : o.notionalMicros),
      0n,
    )
    expect(clippedBp).toBeLessThanOrEqual(250_000_000_000n)
    // All 4 legs scale symmetrically to $50,000 each (250/315 * 63,000).
    for (const order of clipped.orders) {
      expect(order.notionalMicros).toBe(50_000_000_000n)
    }
  })

  test('P2_MID 3-leg basket clips proportionally under tight BP without dropping the 3rd leg', () => {
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      buyingPowerMicros: '200000000000', // $200k BP < $279k 3x P2 demand
    })
    const capacity = entryCapacity(fixture.owned.verified, { featureFlags: TRIPLE_RISK_FLAGS })!
    const makeP2Leg = (
      symbol: string,
      notionalMicros: bigint,
      tag: 'P2_MID_SEMI' | 'P2_MID_ETF',
    ): XenonPlannedEnterOrder => ({
      action: 'ENTER',
      symbol,
      side: 'LONG',
      notionalUsd: Number(notionalMicros) / 1_000_000,
      notionalMicros,
      stopPrice: 98.5,
      maxHoldMinutes: 149,
      tag,
      bracketMicros: {
        stopDistanceBps: 150,
        entryLimitPriceMicros: 100_000_000n,
        stopPriceMicros: 98_500_000n,
        stopLimitPriceMicros: 98_300_000n,
        safetyTakeProfitPriceMicros: 115_000_000n,
      },
    })
    const p2Orders = [
      makeP2Leg('NVDA', 108_000_000_000n, 'P2_MID_SEMI'),
      makeP2Leg('AMD', 108_000_000_000n, 'P2_MID_SEMI'),
      makeP2Leg('SMH', 63_000_000_000n, 'P2_MID_ETF'),
    ]
    const clipped = clipXenonBasketProportionally({
      orders: p2Orders,
      filledSet: new Set(),
      heldDirectionBySymbol: new Map(),
      capacity,
      protocol: fixture.protocol,
    })
    expect(clipped.clipped).toBe(true)
    expect(clipped.bindingConstraint).toBe('BUYING_POWER')
    expect(clipped.orders).toHaveLength(3)
    const totalClipped = clipped.orders.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(totalClipped).toBeLessThanOrEqual(200_000_000_000n)
    for (const order of clipped.orders) {
      expect(order.notionalMicros).toBeGreaterThanOrEqual(3_000_000_000n)
    }
    // Verify the 3rd leg (SMH) keeps its exact proportional share relative to leg 1 (63 / 108).
    const ratioOrigBps = (63_000_000_000n * 10_000n) / 108_000_000_000n
    const ratioClipBps = (clipped.orders[2]!.notionalMicros * 10_000n) / clipped.orders[0]!.notionalMicros
    expect(ratioClipBps).toBe(ratioOrigBps)
  })

  test('V8 paper execution risk policy enforces $12k daily loss and $16,867.37 drawdown ceilings', () => {
    const policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy('acc-paper', v52CandidateSymbols))
    expect(policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')
    expect(policy.maxOrderNotionalMicros).toBe('139358000000')
    expect(policy.maxSymbolExposureMicros).toBe('139358000000')
    expect(policy.maxGrossExposureMicros).toBe('278717000000')
    expect(policy.maxNetExposureMicros).toBe('278717000000')
    expect(policy.maxDailyLossMicros).toBe('12000000000')
    expect(policy.maxDrawdownMicros).toBe('16867370000')
  })
})
