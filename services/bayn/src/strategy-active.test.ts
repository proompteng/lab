import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeRuntimeProvenanceResult, makeStrategyProtocolHashResult } from './contracts'
import { canonicalHashV1Result } from './hash'
import { jevFirstSignalDueMs, makeJevEntryQuery } from './jev/observation-query'
import {
  candidateJevProtocolV56Document,
  candidateJevProtocolV57Identity,
  candidateJevProtocolV58Identity,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  decodeJevProtocol,
  hasShortBidDepthGateProtocol,
  jevDocumentsByVersion,
  jevProtocolExecutionRiskEnvelope,
  matchesQualifyingJevProtocolIdentity,
  xenonTripleRiskSelection,
} from './jev/protocol'
import { shortLiquidityGateForSizingMode } from './jev/short-liquidity-gate'
import {
  adaptiveStopCollarPolicyForProtocol,
  effectiveProtocolExposureWeights,
  executionRiskParityMode,
  flowExhaustionGatePolicyForProtocol,
  hftOfiGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  jevEquityEntryCutoffMs,
  portfolioRiskPolicyForProtocol,
  probabilityCalibrationPolicyForProtocol,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v52TradeAnchoredEntryPolicy,
  v56PortfolioRiskPolicy,
  v57ShortLiquidityGatePolicy,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
  v60PortfolioRiskPolicy,
} from './jev/v47-equity-policy'
import { regularEquitySessions } from './market-hours'
import { streamingFixtureRequest } from './testing/streaming-market-fixture'
import {
  activeStrategyBehaviorHash,
  activeStrategyName,
  loadActiveStrategyProtocol,
  makeJevStrategyRuntime,
  strategyTradingProtocol,
} from './strategy'

describe('active strategy composition', () => {
  test('selects the native Jev definition and protocol at the production boundary', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(protocol))
    const provenance = Result.getOrThrow(
      makeRuntimeProvenanceResult({
        sourceRevision: 'a'.repeat(40),
        image: {
          repository: 'registry.ide-newton.ts.net/lab/bayn',
          digest: `sha256:${'b'.repeat(64)}`,
        },
        strategy: {
          name: activeStrategyName,
          behaviorHash: activeStrategyBehaviorHash,
          parameterHash,
          parameterSchemaVersion: protocol.schemaVersion,
        },
      }),
    )

    const runtime = makeJevStrategyRuntime(protocol, provenance)

    expect(parameterHash).toBe(candidateJevProtocolV60Identity.parameterHash)
    expect(Result.getOrThrow(makeStrategyProtocolHashResult(provenance.strategy))).toBe(
      candidateJevProtocolV60Identity.protocolHash,
    )
    expect(runtime.definition.name).toBe('jev')
    expect(runtime.definition.holdingPeriod).toBe('INTRADAY')
    expect(runtime.definition.parameters).toBe(protocol)
    expect(protocol.model).toBe('jev-1.16.0')
    expect(strategyTradingProtocol(runtime)).toBe(protocol)
    expect(runtime.provenance.strategy).toEqual({
      name: 'jev',
      behaviorHash: activeStrategyBehaviorHash,
      parameterHash,
      parameterSchemaVersion: 'bayn.jev.protocol.v60',
    })
  })

  test('binds the two-phase Xenon 3x policy to the paper protocol and retains v58/v59 immutability', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(protocol).toEqual(candidateJevProtocolV60Document)
    expect(protocol).toEqual(jevDocumentsByVersion['bayn.jev.protocol.v60'])
    // Pin v58 and v59 hashes byte-for-byte immutable.
    expect(candidateJevProtocolV58Identity).toMatchObject({
      equityPolicyHash: '206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c',
      parameterHash: '74284354a2ffdd8275b35be229d029174e0c9734a1b24d07b787b3dc225e389c',
      protocolHash: 'f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40',
    })
    expect(candidateJevProtocolV59Identity).toMatchObject({
      equityPolicyHash: '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89',
      parameterHash: 'e43431d317651d08b12cca7eea5b574910208163f952bc5584f98cb70dfdae72',
      protocolHash: 'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    })
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV60Identity.protocolHash)).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV59Identity.protocolHash)).toBe(false)
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV58Identity.protocolHash)).toBe(false)
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV57Identity.protocolHash)).toBe(false)
    expect(v58SafetyTakeProfitBps).toBe(1500)
    expect(jevProtocolExecutionRiskEnvelope(protocol)).toBe('v8')
    expect(portfolioRiskPolicyForProtocol(protocol)).toEqual(v56PortfolioRiskPolicy)
    expect(portfolioRiskPolicyForProtocol(protocol, xenonTripleRiskSelection)).toEqual(v60PortfolioRiskPolicy)
    expect(effectiveProtocolExposureWeights(protocol)).toEqual({
      maximumGrossWeight: 2.5,
      maximumSymbolWeight: 1.5,
    })
    expect(effectiveProtocolExposureWeights(protocol, xenonTripleRiskSelection)).toEqual({
      maximumGrossWeight: 3.0,
      maximumSymbolWeight: 1.5,
    })
    expect(protocol.entryMaxMinutesFromOpen).toBeUndefined()
    expect(protocol).toMatchObject({
      maximumPositions: 4,
      maximumGrossWeight: 3.0,
      maximumSymbolWeight: 1.5,
      maximumHoldingMinutes: 149,
      flattenBeforeCloseMinutes: 5,
      maximumEntryQuoteDriftBps: 10,
      maximumEntryLimitSlippageBps: 10,
      warmupMinutesAfterOpen: 0,
    })
    expect(hasShortBidDepthGateProtocol(protocol)).toBe(true)
    expect(tradeAnchoredEntryPolicyForProtocol(protocol)).toBe(v59XenonTradeAnchoredEntryPolicy)
    expect(shortLiquidityGatePolicyForProtocol(protocol)).toBe(v57ShortLiquidityGatePolicy)
    expect(shortLiquidityGateForSizingMode(executionRiskParityMode(protocol))).toBe(v57ShortLiquidityGatePolicy)
    expect(Result.isSuccess(decodeJevProtocol(candidateJevProtocolV59Document))).toBe(true)
    // v58 retains legacy trade-anchored and displayed-bid-depth behavior unchanged.
    const v58 = jevDocumentsByVersion['bayn.jev.protocol.v58']
    expect(tradeAnchoredEntryPolicyForProtocol(v58)).toBe(v52TradeAnchoredEntryPolicy)
    expect(shortLiquidityGatePolicyForProtocol(v58)).toBeUndefined()
    expect(shortLiquidityGateForSizingMode(executionRiskParityMode(v58))).toBeUndefined()
    expect(intradayRegimePolicyForProtocol(protocol)).toBeUndefined()
    expect(hftOfiGatePolicyForProtocol(protocol)).toBeUndefined()
    expect(adaptiveStopCollarPolicyForProtocol(protocol)).toBeUndefined()
    expect(flowExhaustionGatePolicyForProtocol(protocol)).toBeUndefined()
    expect(probabilityCalibrationPolicyForProtocol(protocol)).toBeUndefined()

    for (const mutation of [
      { equityPolicyHash: candidateJevProtocolV56Document.equityPolicyHash },
      { schemaVersion: candidateJevProtocolV56Document.schemaVersion },
      { entryMaxMinutesFromOpen: 150 },
      { maximumHoldingMinutes: 385, horizonMinutes: 385 },
      { maximumEntryLimitSlippageBps: 5 },
      { maximumEntryQuoteDriftBps: 5 },
    ]) {
      expect(Result.isFailure(decodeJevProtocol({ ...protocol, ...mutation }))).toBe(true)
    }
  })

  test('admits all Xenon windows with only the completed bars from the regular open', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    const { calendar, sessionDate } = streamingFixtureRequest()
    const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
    const open = Date.parse(session.openAt)
    const cutoff = jevEquityEntryCutoffMs(protocol, session)
    expect(cutoff).toBe(Date.parse(session.closeAt) - 5 * 60_000)
    for (const minute of [2, 30, 46, 181, 301, 346]) {
      const observedAtMs = open + minute * 60_000 + 1000
      expect(observedAtMs).toBeGreaterThanOrEqual(jevFirstSignalDueMs(open, protocol))
      expect(observedAtMs).toBeLessThan(cutoff)
      const request = makeJevEntryQuery({
        protocol,
        calendar,
        sessionDate,
        observedAtMs,
        candidates: protocol.candidateSymbols,
      })
      expect(request.rangeStartAt).toBe(session.openAt)
      expect(Date.parse(request.rangeEndAt)).toBe(observedAtMs - 1000)
    }
  })
})
