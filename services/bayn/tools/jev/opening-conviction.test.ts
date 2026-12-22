import { expect, test } from 'bun:test'
import type { V59XenonFilterDecision } from '../../src/jev/v59-xenon-jev-questions'
import { replayOpeningGate, tailShape } from './opening-conviction'
import { replayOpeningArchive } from './replay-opening-conviction'

test('rejects an unverified archive before extracting the replay', () => {
  expect(() => replayOpeningArchive(Buffer.from('altered'), '0'.repeat(64))).toThrow('SHA-256 mismatch')
})

const decision: V59XenonFilterDecision = {
  symbol: 'NVDA',
  tag: 'F1_DIR_SEMI',
  side: 'LONG',
  admitted: false,
  rejectionReason: 'BIMODAL_SCORE_RISK',
  tier: null,
  catalystBand: 'YES',
  excursionBand: 'YES',
  redFlagBand: 'UNCERTAIN',
  maxRedFlagMicros: 530_000n,
  maxScoreLowerTailMicros: 360_000n,
  compositeQualityMicros: 702_671n,
}

test('the original low-tail rule differs from a two-peak test', () => {
  const flat = tailShape({ '0': 0.1, '1': 0.25, '2': 0.35, '3': 0.2, '4': 0.1 })
  expect(flat).toEqual({ tail: 0.35, blocked: true, twoPeaks: false })
  expect(tailShape({ '0': 0.3, '1': 0.1, '2': 0.1, '3': 0.2, '4': 0.3 })).toEqual({
    tail: 0.4,
    blocked: true,
    twoPeaks: true,
  })
  expect(replayOpeningGate({ ...decision, compositeQualityMicros: 720_000n }, 'shape', flat.twoPeaks).admitted).toBe(
    true,
  )
  expect(replayOpeningGate(decision, 'shape', true)).toEqual(decision)
})

test('removing the low tail alone still applies the Monday NVDA floor', () => {
  expect(replayOpeningGate(decision, 'noTail', false)).toMatchObject({
    admitted: false,
    rejectionReason: 'MIDDLE_BAND_UNCERTAIN',
  })
  expect(replayOpeningGate({ ...decision, compositeQualityMicros: 720_000n }, 'noTail', false)).toMatchObject({
    admitted: true,
    tier: 'CAUTIOUS_STANDARD',
  })
  for (const rejectionReason of [
    'RED_FLAG_VETO',
    'UNREADABLE_CHART',
    'REGIME_EXHAUSTION',
    'FAIL_CLOSED_API_ERROR',
  ] as const) {
    const rejected = { ...decision, rejectionReason }
    expect(replayOpeningGate(rejected, 'noTail', false)).toEqual(rejected)
  }
})

test('catalyst and composite ablations are isolated from each other and earlier gates', () => {
  const mixed: V59XenonFilterDecision = {
    ...decision,
    rejectionReason: 'BOTH_CORE_UNCERTAIN',
    maxScoreLowerTailMicros: 0n,
    catalystBand: 'UNCERTAIN',
    excursionBand: 'UNCERTAIN',
    redFlagBand: 'NO',
    maxRedFlagMicros: 0n,
    compositeQualityMicros: 650_000n,
  }
  expect(replayOpeningGate(mixed, 'noCatalystGate', false).admitted).toBe(false)
  expect(replayOpeningGate(mixed, 'noCompositeFloor', false).admitted).toBe(false)
  expect(replayOpeningGate(mixed, 'neitherFloorNorCatalyst', false).admitted).toBe(true)
  expect(replayOpeningGate(decision, 'neitherFloorNorCatalyst', false)).toEqual(decision)
})
