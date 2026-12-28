import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  defaultOvidA2ShadowPolicy,
  evaluateOvidOpportunityShadow,
  OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION,
  ovidA1ShadowPolicy,
  ovidOpportunityShadowPolicyHash,
  type OvidSymbolObservation,
} from './ovid-opportunity-shadow'
import { v52CandidateSymbols } from './v47-equity-policy'

const REFERENCE_EQUITY_USD = 93_005.28

const buildParityObservations = (): OvidSymbolObservation[] =>
  v52CandidateSymbols.map((symbol) => {
    const prevClose = 100 + (['AAPL', 'AMD', 'NVDA', 'SMH'].includes(symbol) ? 2.0 : -1.5)
    const atr14Ratio = symbol === 'TSLA' ? 0.04 : 0.025
    let open0 = 100.0
    let signalClose = 100.0
    if (symbol === 'NVDA') {
      open0 = 105.0
      signalClose = 106.0
    } else if (symbol === 'AMD') {
      open0 = 104.5
      signalClose = 105.5
    } else if (symbol === 'TSLA') {
      open0 = 92.0
      signalClose = 91.5
    } else if (symbol === 'MSFT') {
      open0 = 94.0
      signalClose = 93.5
    } else if (symbol === 'SMH') {
      open0 = 104.0
      signalClose = 104.8
    } else if (symbol === 'META') {
      open0 = 110.0
      signalClose = 111.0
    } else if (symbol === 'GOOGL') {
      open0 = 95.0
      signalClose = 94.2
    }
    return {
      symbol,
      prevOpen: 100.0,
      prevClose,
      open0,
      signalClose,
      priorBarVolume: 800_000,
      atr14Ratio,
    }
  })

describe('ovid-opportunity-shadow', () => {
  test('matches Python A2_OVID_CAND17_C0_Z125_STP250 parity fixture bit-for-bit', () => {
    const res = evaluateOvidOpportunityShadow(
      {
        sessionDate: '2025-06-02',
        totalSessionMinutes: 390,
        equityUsd: REFERENCE_EQUITY_USD,
        observations: buildParityObservations(),
      },
      defaultOvidA2ShadowPolicy,
    )
    expect(res.schemaVersion).toBe(OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION)
    expect(res.mode).toBe('SHADOW_ONLY')
    expect(res.grantsLiveCapitalAuthority).toBe(false)
    expect(res.rejectionReason).toBeNull()
    expect(res.entries.length).toBe(3)

    expect(res.entries[0]!.symbol).toBe('META')
    expect(res.entries[0]!.side).toBe(1)
    expect(res.entries[0]!.score).toBeCloseTo(5.67614213, 7)
    expect(res.entries[0]!.stopBps).toBe(250)
    expect(res.entries[0]!.stopPrice).toBe(108.22)
    expect(res.entries[0]!.shares).toBe(559)
    expect(res.entries[0]!.notionalUsd).toBe(62_049)

    expect(res.entries[1]!.symbol).toBe('AAPL')
    expect(res.entries[1]!.side).toBe(-1)
    expect(res.entries[1]!.score).toBeCloseTo(-1.58431373, 7)
    expect(res.entries[1]!.stopPrice).toBe(102.5)
    expect(res.entries[1]!.shares).toBe(621)
    expect(res.entries[1]!.notionalUsd).toBe(62_100)

    expect(res.entries[2]!.symbol).toBe('MSFT')
    expect(res.entries[2]!.side).toBe(-1)
    expect(res.entries[2]!.score).toBeCloseTo(-1.43045685, 7)
    expect(res.entries[2]!.stopPrice).toBe(95.84)
    expect(res.entries[2]!.shares).toBe(164)
    expect(res.entries[2]!.notionalUsd).toBe(15_334)
  })

  test('matches Python A1_OVID_CAND17_Z150_ATR15 parity fixture bit-for-bit', () => {
    const res = evaluateOvidOpportunityShadow(
      {
        sessionDate: '2025-06-02',
        totalSessionMinutes: 390,
        equityUsd: REFERENCE_EQUITY_USD,
        observations: buildParityObservations(),
      },
      ovidA1ShadowPolicy,
    )
    expect(res.entries.length).toBe(2)
    expect(res.entries[0]!.symbol).toBe('META')
    expect(res.entries[0]!.score).toBeCloseTo(5.27005076, 7)
    expect(res.entries[0]!.stopBps).toBeCloseTo(375, 10)
    expect(res.entries[0]!.stopPrice).toBe(106.83)
    expect(res.entries[0]!.shares).toBe(373)
    expect(res.entries[0]!.notionalUsd).toBe(41_403)

    expect(res.entries[1]!.symbol).toBe('AAPL')
    expect(res.entries[1]!.score).toBeCloseTo(-1.58431373, 7)
    expect(res.entries[1]!.stopBps).toBeCloseTo(375, 10)
    expect(res.entries[1]!.stopPrice).toBe(103.76)
    expect(res.entries[1]!.shares).toBe(414)
    expect(res.entries[1]!.notionalUsd).toBe(41_400)
  })

  test('masks META strictly prior to 2022-06-09 and ignores non-candidate SPY', () => {
    const obs = [
      ...buildParityObservations(),
      {
        symbol: 'SPY',
        prevOpen: 100,
        prevClose: 95,
        open0: 110,
        signalClose: 110,
        priorBarVolume: 1_000_000,
        atr14Ratio: 0.02,
      },
    ]
    const pre = evaluateOvidOpportunityShadow({
      sessionDate: '2022-06-08',
      totalSessionMinutes: 390,
      equityUsd: REFERENCE_EQUITY_USD,
      observations: obs,
    })
    expect(pre.entries.some((e) => e.symbol === 'META')).toBe(false)
    expect(pre.entries.some((e) => e.symbol === 'SPY')).toBe(false)

    const post = evaluateOvidOpportunityShadow({
      sessionDate: '2022-06-09',
      totalSessionMinutes: 390,
      equityUsd: REFERENCE_EQUITY_USD,
      observations: obs,
    })
    expect(post.entries.some((e) => e.symbol === 'META')).toBe(true)
    expect(post.entries.some((e) => e.symbol === 'SPY')).toBe(false)
  })

  test('enforces all V7 caps under saturated identical gap inputs', () => {
    const obs: OvidSymbolObservation[] = v52CandidateSymbols.map((symbol) => ({
      symbol,
      prevOpen: 100,
      prevClose: 100,
      open0: 108,
      signalClose: 108,
      priorBarVolume: 1_000_000,
      atr14Ratio: 0.02,
    }))
    const res = evaluateOvidOpportunityShadow({
      sessionDate: '2025-07-01',
      totalSessionMinutes: 390,
      equityUsd: REFERENCE_EQUITY_USD,
      observations: obs,
    })
    expect(res.entries.length).toBeGreaterThan(0)
    expect(res.entries.length).toBeLessThanOrEqual(4)
    expect(res.totalGrossUsd).toBeLessThanOrEqual(232_264)
    expect(res.absNetUsd).toBeLessThanOrEqual(154_873)
    expect(res.totalBuyingPowerUsd).toBeLessThanOrEqual(3.75 * REFERENCE_EQUITY_USD)
    expect(res.totalOpenRiskBps).toBeLessThanOrEqual(375.0001)
    for (const e of res.entries) {
      expect(e.notionalUsd).toBeLessThanOrEqual(139_358)
    }
  })

  test('fails closed on invalid inputs and produces stable canonical policy hashes', () => {
    expect(
      evaluateOvidOpportunityShadow({
        sessionDate: '2025-06-02',
        totalSessionMinutes: 390,
        equityUsd: 0,
        observations: [],
      }).rejectionReason,
    ).toBe('INVALID_EQUITY')
    expect(
      evaluateOvidOpportunityShadow({
        sessionDate: 'bad-date',
        totalSessionMinutes: 390,
        equityUsd: REFERENCE_EQUITY_USD,
        observations: [],
      }).rejectionReason,
    ).toBe('INVALID_SESSION_DATE')
    expect(
      evaluateOvidOpportunityShadow({
        sessionDate: '2025-06-02',
        totalSessionMinutes: 10,
        equityUsd: REFERENCE_EQUITY_USD,
        observations: [],
      }).rejectionReason,
    ).toBe('SESSION_TOO_SHORT')
    expect(
      evaluateOvidOpportunityShadow(
        { sessionDate: '2025-06-02', totalSessionMinutes: 390, equityUsd: REFERENCE_EQUITY_USD, observations: [] },
        { ...defaultOvidA2ShadowPolicy, zThreshold: Number.NaN },
      ).rejectionReason,
    ).toBe('INVALID_POLICY')

    const h1 = ovidOpportunityShadowPolicyHash(defaultOvidA2ShadowPolicy)
    const h2 = ovidOpportunityShadowPolicyHash(defaultOvidA2ShadowPolicy)
    const hA1 = ovidOpportunityShadowPolicyHash(ovidA1ShadowPolicy)
    expect(Result.isSuccess(h1)).toBe(true)
    expect(Result.isSuccess(h2)).toBe(true)
    expect(Result.isSuccess(hA1)).toBe(true)
    if (Result.isSuccess(h1) && Result.isSuccess(h2) && Result.isSuccess(hA1)) {
      expect(h1.success).toBe(h2.success)
      expect(h1.success).not.toBe(hA1.success)
      expect(h1.success).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})
