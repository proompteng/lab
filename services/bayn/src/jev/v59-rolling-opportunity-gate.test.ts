import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
  defaultV59RollingOpportunityGatePolicy,
  evaluateV59RollingOpportunityGate,
  retireRollingV59OpportunityGatePolicy,
  retireRollingV59OpportunityGatePolicyHash,
  strongRollingV59OpportunityGatePolicy,
  strongRollingV59OpportunityGatePolicyHash,
  v59RollingOpportunityGatePolicyHash,
} from './v59-rolling-opportunity-gate'

describe('v59RollingOpportunityGate', () => {
  test('uses shadow-only defaults with deterministic canonical policy hash', () => {
    expect(defaultV59RollingOpportunityGatePolicy).toEqual({
      maxP2BasketsPerSession: 1,
      minVolNormalizedSignalRatio: 0.05,
    })
    const hashA = Result.getOrThrow(v59RollingOpportunityGatePolicyHash())
    const hashB = Result.getOrThrow(
      v59RollingOpportunityGatePolicyHash({
        minVolNormalizedSignalRatio: 0.05,
        maxP2BasketsPerSession: 1,
      }),
    )
    expect(hashA).toMatch(/^[0-9a-f]{64}$/)
    expect(hashA).toBe(hashB)
    const hashOther = Result.getOrThrow(
      v59RollingOpportunityGatePolicyHash({
        maxP2BasketsPerSession: 1,
        minVolNormalizedSignalRatio: 0.1,
      }),
    )
    expect(hashOther).not.toBe(hashA)
  })

  test('admits strong first P2 basket symmetrically and at exact threshold boundary', () => {
    const exactLong = evaluateV59RollingOpportunityGate({
      completedP2Baskets: 0,
      rqBps: 10,
      benchmarkAtr10Bps: 200,
    })
    expect(exactLong).toMatchObject({
      schemaVersion: V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
      mode: 'SHADOW_ONLY',
      grantsLiveCapitalAuthority: false,
      admitted: true,
      reason: null,
      requiredAbsRqBps: 10,
    })

    const strongShort = evaluateV59RollingOpportunityGate({
      completedP2Baskets: 0,
      rqBps: -15.5,
      benchmarkAtr10Bps: 200,
    })
    expect(strongShort).toMatchObject({
      admitted: true,
      reason: null,
      requiredAbsRqBps: 10,
    })
  })

  test('fails closed on invalid policy, invalid basket count, session cap, missing inputs, and weak signal', () => {
    for (const badPolicy of [
      { maxP2BasketsPerSession: -1, minVolNormalizedSignalRatio: 0.05 },
      { maxP2BasketsPerSession: 1.5, minVolNormalizedSignalRatio: 0.05 },
      { maxP2BasketsPerSession: 1, minVolNormalizedSignalRatio: -0.01 },
      { maxP2BasketsPerSession: 1, minVolNormalizedSignalRatio: Number.NaN },
      { maxP2BasketsPerSession: 1, minVolNormalizedSignalRatio: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        evaluateV59RollingOpportunityGate({ completedP2Baskets: 0, rqBps: 20, benchmarkAtr10Bps: 200 }, badPolicy),
      ).toMatchObject({ admitted: false, reason: 'INVALID_POLICY', grantsLiveCapitalAuthority: false })
    }

    for (const badCount of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateV59RollingOpportunityGate({
          completedP2Baskets: badCount,
          rqBps: 20,
          benchmarkAtr10Bps: 200,
        }),
      ).toMatchObject({ admitted: false, reason: 'INVALID_COMPLETED_P2_BASKETS' })
    }

    expect(
      evaluateV59RollingOpportunityGate({
        completedP2Baskets: 1,
        rqBps: 50,
        benchmarkAtr10Bps: 200,
      }),
    ).toMatchObject({ admitted: false, reason: 'P2_SESSION_CAP_REACHED' })

    for (const badRq of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(
        evaluateV59RollingOpportunityGate({
          completedP2Baskets: 0,
          rqBps: badRq,
          benchmarkAtr10Bps: 200,
        }),
      ).toMatchObject({ admitted: false, reason: 'MISSING_BENCHMARK_SIGNAL' })
    }

    for (const badAtr of [null, 0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateV59RollingOpportunityGate({
          completedP2Baskets: 0,
          rqBps: 20,
          benchmarkAtr10Bps: badAtr,
        }),
      ).toMatchObject({ admitted: false, reason: 'MISSING_BENCHMARK_ATR10' })
    }

    expect(
      evaluateV59RollingOpportunityGate({
        completedP2Baskets: 0,
        rqBps: 9.99,
        benchmarkAtr10Bps: 200,
      }),
    ).toMatchObject({
      admitted: false,
      reason: 'WEAK_VOL_NORMALIZED_SIGNAL',
      requiredAbsRqBps: 10,
      grantsLiveCapitalAuthority: false,
    })
  })

  test('exports strong-rolling and retire-rolling policies with distinct canonical hashes', () => {
    expect(strongRollingV59OpportunityGatePolicy).toEqual({
      maxP2BasketsPerSession: 1,
      minVolNormalizedSignalRatio: 0.25,
      minAbsRqBps: 30,
      maxSignalMinute: 240,
    })
    expect(retireRollingV59OpportunityGatePolicy).toEqual({
      maxP2BasketsPerSession: 0,
      minVolNormalizedSignalRatio: 0,
    })
    const defaultHash = Result.getOrThrow(v59RollingOpportunityGatePolicyHash())
    expect(strongRollingV59OpportunityGatePolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(retireRollingV59OpportunityGatePolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(strongRollingV59OpportunityGatePolicyHash).not.toBe(defaultHash)
    expect(retireRollingV59OpportunityGatePolicyHash).not.toBe(defaultHash)
    expect(strongRollingV59OpportunityGatePolicyHash).not.toBe(retireRollingV59OpportunityGatePolicyHash)
  })

  test('enforces minAbsRqBps floor, ATR multiple dominance, maxSignalMinute cutoff, and retire-rolling cap', () => {
    // Low ATR (100bp): 0.25 * 100 = 25bp < 30bp floor -> floor of 30bp binds.
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: 29.99, benchmarkAtr10Bps: 100, signalMinute: 180 },
        strongRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: false, reason: 'WEAK_VOL_NORMALIZED_SIGNAL', requiredAbsRqBps: 30 })
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: -30, benchmarkAtr10Bps: 100, signalMinute: 240 },
        strongRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: true, reason: null, requiredAbsRqBps: 30 })

    // High ATR (200bp): 0.25 * 200 = 50bp > 30bp floor -> ATR multiple binds.
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: 49.9, benchmarkAtr10Bps: 200, signalMinute: 180 },
        strongRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: false, reason: 'WEAK_VOL_NORMALIZED_SIGNAL', requiredAbsRqBps: 50 })
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: 50, benchmarkAtr10Bps: 200, signalMinute: 180 },
        strongRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: true, reason: null, requiredAbsRqBps: 50 })

    // Late window (> 240) and missing/invalid signalMinute fail closed.
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: 80, benchmarkAtr10Bps: 100, signalMinute: 241 },
        strongRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: false, reason: 'LATE_ROLLING_WINDOW' })
    for (const badMinute of [undefined, null, -1, 120.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateV59RollingOpportunityGate(
          { completedP2Baskets: 0, rqBps: 80, benchmarkAtr10Bps: 100, signalMinute: badMinute },
          strongRollingV59OpportunityGatePolicy,
        ),
      ).toMatchObject({ admitted: false, reason: 'MISSING_SIGNAL_MINUTE' })
    }

    // Retire-rolling blocks even strong early signals.
    expect(
      evaluateV59RollingOpportunityGate(
        { completedP2Baskets: 0, rqBps: 150, benchmarkAtr10Bps: 100, signalMinute: 120 },
        retireRollingV59OpportunityGatePolicy,
      ),
    ).toMatchObject({ admitted: false, reason: 'P2_SESSION_CAP_REACHED' })

    // Invalid optional policy fields fail closed.
    for (const badPolicy of [
      { ...strongRollingV59OpportunityGatePolicy, minAbsRqBps: -1 },
      { ...strongRollingV59OpportunityGatePolicy, minAbsRqBps: Number.NaN },
      { ...strongRollingV59OpportunityGatePolicy, maxSignalMinute: -1 },
      { ...strongRollingV59OpportunityGatePolicy, maxSignalMinute: 240.5 },
    ]) {
      expect(
        evaluateV59RollingOpportunityGate(
          { completedP2Baskets: 0, rqBps: 80, benchmarkAtr10Bps: 100, signalMinute: 180 },
          badPolicy,
        ),
      ).toMatchObject({ admitted: false, reason: 'INVALID_POLICY' })
    }
  })
})
