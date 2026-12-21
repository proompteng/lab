import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { buildShadowSessionFromScorecard } from './scorecard-bridge'
import { evaluateShadowCompoundingStep, initializeShadowCompounding } from './shadow-advisor'

const baseLive = {
  sessionDate: '2026-12-21',
  sleeveId: 'xenon-v2d-live',
  manifestGen: 0,
  openingEquityMicros: '100000000000',
  netRealizedMicros: '250000000',
  directFeesMicros: '1000000',
  unallocatedPostedFeesMicros: '500000',
  reconciliationExact: true as boolean | null,
  pendingFees: 0,
  eodNonFlatCount: 0,
}

describe('compounding scorecard-bridge', () => {
  test('fails closed on unsettled, non-flat, or incomplete sessions', () => {
    expect(
      Result.isFailure(
        buildShadowSessionFromScorecard({ live: { ...baseLive, reconciliationExact: false }, challengers: [] }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(buildShadowSessionFromScorecard({ live: { ...baseLive, pendingFees: 1 }, challengers: [] })),
    ).toBe(true)
    expect(
      Result.isFailure(buildShadowSessionFromScorecard({ live: { ...baseLive, eodNonFlatCount: 1 }, challengers: [] })),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildShadowSessionFromScorecard({ live: { ...baseLive, openingEquityMicros: '0' }, challengers: [] }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildShadowSessionFromScorecard({ live: { ...baseLive, netRealizedMicros: null }, challengers: [] }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildShadowSessionFromScorecard({
          live: baseLive,
          challengers: [
            { sleeveId: 'jev-v57-shadow', manifestGen: 0, status: 'INCOMPLETE', netPnlMicros: null, feesMicros: '0' },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('produces a valid ShadowSession accepted by evaluateShadowCompoundingStep', () => {
    const session = Result.getOrThrow(
      buildShadowSessionFromScorecard({
        live: baseLive,
        challengers: [
          {
            sleeveId: 'jev-v57-shadow',
            manifestGen: 0,
            status: 'MEASURED',
            netPnlMicros: '550000000',
            feesMicros: '2000000',
          },
        ],
        returnBoundMicros: '50000',
      }),
    )
    expect(session.sessionDate).toBe('2026-12-21')
    expect(session.realizedCostMicros).toBe('3500000')
    expect(session.observations).toEqual([
      {
        sleeveId: 'xenon-v2d-live',
        manifestGen: 0,
        returnMicros: '2500',
        decayDiffMicros: '2500',
        hasPendingExposure: false,
      },
      {
        sleeveId: 'jev-v57-shadow',
        manifestGen: 0,
        returnMicros: '5500',
        decayDiffMicros: '3000',
        hasPendingExposure: false,
      },
    ])

    const state = Result.getOrThrow(
      initializeShadowCompounding({
        initialWealthMicros: '100000000000',
        initialPeakMicros: '100000000000',
        maxDrawdownMicros: '150000',
        maxStepLossMicros: '50000',
        maxLeverageMicros: '2000000',
        maxStepCostMicros: '10000000',
        aggregateExperimentCapMicros: '200000',
        shadowMicroCapMicros: '100000',
        floorScoreMicros: '100000',
        learningRateMicros: '500000',
        decay: {
          returnBoundMicros: '50000',
          betMicros: '4000000',
          thresholdMultiplier: '20',
        },
        sleeves: [
          {
            sleeveId: 'xenon-v2d-live',
            manifestGen: 0,
            initialScoreMicros: '1000000',
            maxWeightMicros: '1000000',
            ownedSymbols: ['QQQ'],
          },
          {
            sleeveId: 'jev-v57-shadow',
            manifestGen: 0,
            initialScoreMicros: '1000000',
            maxWeightMicros: '1000000',
            ownedSymbols: ['NVDA'],
          },
        ],
      }),
    )
    const step = Result.getOrThrow(evaluateShadowCompoundingStep(state, session))
    expect(step.receipt.grantsLiveCapitalAuthority).toBe(false)
    expect(step.receipt.sessionDate).toBe('2026-12-21')
  })
})
