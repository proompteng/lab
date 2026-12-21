import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeRuntimeProvenanceResult, makeStrategyProtocolHashResult } from './contracts'
import { canonicalHashV1Result } from './hash'
import { jevFirstSignalDueMs, makeJevEntryQuery } from './jev/observation-query'
import {
  candidateJevProtocolV56Document,
  candidateJevProtocolV57Identity,
  candidateJevProtocolV58Identity,
  decodeJevProtocol,
  hasShortBidDepthGateProtocol,
  jevDocumentsByVersion,
  matchesQualifyingJevProtocolIdentity,
} from './jev/protocol'
import { shortLiquidityGateForSizingMode } from './jev/short-liquidity-gate'
import {
  adaptiveStopCollarPolicyForProtocol,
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
  v58SafetyTakeProfitBps,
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

    expect(parameterHash).toBe(candidateJevProtocolV58Identity.parameterHash)
    expect(Result.getOrThrow(makeStrategyProtocolHashResult(provenance.strategy))).toBe(
      candidateJevProtocolV58Identity.protocolHash,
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
      parameterSchemaVersion: 'bayn.jev.protocol.v58',
    })
  })

  test('binds the two-phase Xenon policy to the paper protocol and retains portfolio limits', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(protocol).toEqual(jevDocumentsByVersion['bayn.jev.protocol.v58'])
    expect(candidateJevProtocolV58Identity).toMatchObject({
      equityPolicyHash: '206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c',
      parameterHash: '74284354a2ffdd8275b35be229d029174e0c9734a1b24d07b787b3dc225e389c',
      protocolHash: 'f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40',
    })
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV58Identity.protocolHash)).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(protocol, candidateJevProtocolV57Identity.protocolHash)).toBe(false)
    expect(v58SafetyTakeProfitBps).toBe(1500)
    expect(portfolioRiskPolicyForProtocol(protocol)).toEqual(v56PortfolioRiskPolicy)
    expect(protocol).toMatchObject({
      entryMaxMinutesFromOpen: 186,
      maximumHoldingMinutes: 149,
      flattenBeforeCloseMinutes: 5,
      maximumEntryQuoteDriftBps: 5,
      maximumEntryLimitSlippageBps: 5,
      warmupMinutesAfterOpen: 0,
    })
    expect(hasShortBidDepthGateProtocol(protocol)).toBe(true)
    expect(tradeAnchoredEntryPolicyForProtocol(protocol)).toBe(v52TradeAnchoredEntryPolicy)
    expect(shortLiquidityGatePolicyForProtocol(protocol)).toBeUndefined()
    expect(shortLiquidityGateForSizingMode(executionRiskParityMode(protocol))).toBeUndefined()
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
      { maximumEntryLimitSlippageBps: 10 },
      { maximumEntryQuoteDriftBps: 10 },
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
    expect(cutoff).toBe(open + 186 * 60_000)
    for (const minute of [2, 30, 181]) {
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
