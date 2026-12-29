import { expect, test } from 'bun:test'
import { Schema } from 'effect'

import {
  RollingXenonCostHurdleDecisionSchema,
  RollingXenonCostHurdleInputSchema,
  RollingXenonEdgeEstimateSchema,
  estimateRollingXenonEdge,
  evaluateRollingXenonCostHurdle,
} from './rolling-xenon-cost-hurdle'

const costs = { grossEdgeBps: 14, uncertaintyBps: 2, spreadBps: 3, delayCostBps: 1, feeBps: 2, slippageBps: 6 }

test('only admits a strictly positive margin after uncertainty and all round trip costs', () => {
  expect(Schema.is(RollingXenonCostHurdleInputSchema)(costs)).toBe(true)
  const boundary = evaluateRollingXenonCostHurdle(costs)
  expect(Schema.is(RollingXenonCostHurdleDecisionSchema)(boundary)).toBe(true)
  expect(boundary).toMatchObject({ status: 'REJECT', hurdleBps: 14, netEdgeBps: 0 })
  expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 15 })).toMatchObject({
    status: 'ADMIT',
    netEdgeBps: 1,
  })
  expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: -15 }).status).toBe('REJECT')
})

test('missing costs, non-finite inputs, and negative costs never admit a leg', () => {
  for (const v of [null, -1, NaN, Infinity]) {
    expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 100, feeBps: v })).toEqual({
      status: 'INSUFFICIENT_EVIDENCE',
      missing: ['feeBps'],
      hurdleBps: null,
      netEdgeBps: null,
    })
  }
})

test('excludes current and future returns and requires independent past sessions', () => {
  const history = Array.from({ length: 21 }, (_, i) => ({
    sessionDate: '2026-10-' + String(i + 1).padStart(2, '0'),
    grossBps: i,
    feeBps: 1,
  }))
  const insufficient = estimateRollingXenonEdge(history, '2026-10-20')
  expect(Schema.is(RollingXenonEdgeEstimateSchema)(insufficient)).toBe(true)
  expect(insufficient).toMatchObject({
    sampleSize: 19,
    grossEdgeBps: null,
    uncertaintyBps: null,
    feeBps: null,
    exitSpreadBps: null,
    exitSpreadSampleSize: 0,
  })
  const estimate = estimateRollingXenonEdge(history, '2026-10-21')
  expect(estimate).toMatchObject({
    sampleSize: 20,
    grossEdgeBps: 9.5,
    feeBps: 1,
    exitSpreadBps: null,
    exitSpreadSampleSize: 0,
  })
  expect(estimate.uncertaintyBps).toBeCloseTo(1.96 * Math.sqrt(35 / 20))
  expect(() => estimateRollingXenonEdge([...history, history[0]!], '2026-10-21')).toThrow()
})

test('fails closed on partial displayed depth and rejects when L1 net edge is already non-positive', () => {
  expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 20, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'INSUFFICIENT_EVIDENCE',
    hurdleBps: 14,
    netEdgeBps: 6,
    missing: ['displayedDepth'],
  })
  expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 14, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'REJECT',
    hurdleBps: 14,
    netEdgeBps: 0,
    missing: ['displayedDepth'],
  })
  expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 10, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'REJECT',
    hurdleBps: 14,
    netEdgeBps: -4,
    missing: ['displayedDepth'],
  })
  for (const ratio of [1, 1.5]) {
    expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 15, depthCoverageRatio: ratio })).toMatchObject({
      status: 'ADMIT',
      hurdleBps: 14,
      netEdgeBps: 1,
      missing: [],
    })
  }
  for (const bad of [null, 0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(evaluateRollingXenonCostHurdle({ ...costs, grossEdgeBps: 20, depthCoverageRatio: bad })).toEqual({
      status: 'INSUFFICIENT_EVIDENCE',
      hurdleBps: null,
      netEdgeBps: null,
      missing: ['depthCoverageRatio'],
    })
  }
})

test('averages causal exit spread across prior sessions and rejects invalid exit spreads', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    sessionDate: '2026-10-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
    exitSpreadBps: i < 10 ? 4 : i < 18 ? 10 : null,
  }))
  const estimate = estimateRollingXenonEdge(history, '2026-10-21')
  expect(estimate.exitSpreadSampleSize).toBe(18)
  expect(estimate.exitSpreadBps).toBeCloseTo((10 * 4 + 8 * 10) / 18)
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      estimateRollingXenonEdge([...history.slice(0, 19), { ...history[19]!, exitSpreadBps: bad }], '2026-10-21'),
    ).toThrow()
  }
})
