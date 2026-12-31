import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { BrokerEnvironment } from '../broker/identity'
import { RiskOutcome } from '../execution/contracts'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  BaynFeatureFlagsStatic,
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
  formatRecordedEntryFeatureFlags,
  readBaynFeatureFlagsSnapshot,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags'
import { strictParseOptions } from '../schemas'
import { canonicalHashV1Result } from '../hash'
import { quantityScale } from '../quantity'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { defaultXenonIntradayCorePolicy, xenonIntradayCoreIdentity } from '../strategy/xenon-intraday-core/policy'
import { provenance } from '../testing/runtime-fixtures'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { nativeJevMarketInputs } from './native.test-support'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
} from './protocol'
import { compileJevEntry } from './runtime'
import { isXenonSessionReentryGateProtocol } from './session-reentry-policy'
import { isV60PaperXenonDescriptor, isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { effectiveXenonRiskMultiplier, evaluateXenonPlanWithFullBasket } from './xenon-signals'
import { Schema } from 'effect'
import {
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  makeScaleFixture,
  buildBatchResultForFixture,
  buildAndDecodeExecutionDoc,
} from './xenon-risk.test-support'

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
    const strategy = makeJevStrategyRuntime(fixture.protocol, provenance)
    const decideWithLayer = (evidence: typeof evidence1x, layer: ReturnType<typeof BaynFeatureFlagsStatic>) =>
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

    const offTarget = await decideWithLayer(evidence1x, BaynFeatureFlagsStatic({ xenonTripleRisk: false }))
    const onTarget = await decideWithLayer(evidence3x, BaynFeatureFlagsStatic({ xenonTripleRisk: true }))
    await expect(decideWithLayer(evidence3x, BaynFeatureFlagsStatic({ xenonTripleRisk: false }))).rejects.toThrow()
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
      initialHalfSpreadUsd: 0.01,
      xenonFilledSymbols: [hedge3x.symbol],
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

    // When 2 other directional legs are vetoed, a 1080n SHORT hedge reverses the single surviving 1076n LONG leg and is rejected.
    const otherTwoDirs = new Set(
      dirs3x
        .filter((o) => o.symbol !== leg2Sym)
        .slice(0, 2)
        .map((o) => o.symbol),
    )
    const batch2Reversed = await buildBatchResultForFixture(fixture2, TRIPLE_RISK_FLAGS, otherTwoDirs)
    const target2Reversed = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture2.observation.payload,
          batchPlan: batch2Reversed.plan,
          batchResult: batch2Reversed.batchResult,
          decidedAt: batch2Reversed.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(target2Reversed.selectedSymbols).toEqual([])

    // With a non-reversing proportional held hedge (360n SHORT ≈ 33.5% of the surviving 1076n LONG), the leg fits unclipped at 1076n shares.
    const fixture2Proportional = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      initialHalfSpreadUsd: 0.01,
      xenonFilledSymbols: [hedge3x.symbol],
      heldPositions: [
        {
          symbol: hedge3x.symbol,
          quantityAtoms: `-${(360n * quantityScale).toString()}`,
          marketPriceMicros: '100200000',
          stopPriceMicros: '101710000',
          stopLimitPriceMicros: '101920000',
          profitLimitPriceMicros: '85170000',
        },
      ],
    })
    const batch2Affordable = await buildBatchResultForFixture(fixture2Proportional, TRIPLE_RISK_FLAGS, otherTwoDirs)
    const target2Affordable = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture2Proportional.observation.payload,
          batchPlan: batch2Affordable.plan,
          batchResult: batch2Affordable.batchResult,
          decidedAt: batch2Affordable.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const affordableSym = target2Affordable.selectedSymbols[0]!
    const pricing2Affordable = fixture2Proportional.makePricingSnapshot(
      target2Affordable.selectedSymbols,
      new Date(Date.parse(batch2Affordable.decidedAt) + 10).toISOString(),
    )
    const compiled2Affordable = Result.getOrThrow(
      compileJevEntry(target2Affordable, fixture2Proportional.snapshot, pricing2Affordable, {
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    const affordableShares = BigInt(compiled2Affordable.maximumBuyQuantityAtoms[affordableSym]!) / quantityScale
    expect(affordableShares).toBe(1076n)

    // A higher prior peak leaves only $2,000 of drawdown room, including the hedge, clipping the unclipped 1076n leg.
    const constrainedPeak = (
      BigInt(fixture2Proportional.portfolio.brokerState.account.equityMicros) + 14_867_370_000n
    ).toString()
    const limited = await buildAndDecodeExecutionDoc(fixture2Proportional, compiled2Affordable, constrainedPeak)
    expect(limited.dispatchable).toBe(true)
    const limitedShares = BigInt(limited.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    expect(limitedShares).toBeGreaterThan(0n)
    expect(limitedShares).toBeLessThan(affordableShares)

    // Independently stress the 1,125 bp aggregate limit with a wider held stop.
    const fixtureTight = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      initialHalfSpreadUsd: 0.01,
      xenonFilledSymbols: [hedge3x.symbol],
      heldPositions: [
        {
          symbol: hedge3x.symbol,
          quantityAtoms: `-${(360n * quantityScale).toString()}`,
          marketPriceMicros: '100200000',
          stopPriceMicros: '107800000',
          stopLimitPriceMicros: '108000000',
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
