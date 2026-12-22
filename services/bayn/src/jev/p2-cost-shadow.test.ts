import { expect, test } from 'bun:test'
import { evaluateP2CostShadow, estimateP2Edge } from './p2-cost-shadow'

const costs = { grossEdgeBps: 14, uncertaintyBps: 2, spreadBps: 3, delayCostBps: 1, feeBps: 2, slippageBps: 6 }

test('only admits a strictly positive margin after uncertainty and all round trip costs', () => {
  expect(evaluateP2CostShadow(costs)).toMatchObject({ status: 'REJECT', hurdleBps: 14, netEdgeBps: 0 })
  expect(evaluateP2CostShadow({ ...costs, grossEdgeBps: 15 })).toMatchObject({ status: 'ADMIT', netEdgeBps: 1 })
  expect(evaluateP2CostShadow({ ...costs, grossEdgeBps: -15 }).status).toBe('REJECT')
})

test('missing costs, non-finite inputs, and negative costs never admit a leg', () => {
  for (const v of [null, -1, NaN, Infinity]) {
    expect(evaluateP2CostShadow({ ...costs, grossEdgeBps: 100, feeBps: v })).toEqual({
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
  expect(estimateP2Edge(history, '2026-10-20')).toMatchObject({
    sampleSize: 19,
    grossEdgeBps: null,
    uncertaintyBps: null,
    feeBps: null,
  })
  const estimate = estimateP2Edge(history, '2026-10-21')
  expect(estimate).toMatchObject({ sampleSize: 20, grossEdgeBps: 9.5, feeBps: 1 })
  expect(estimate.uncertaintyBps).toBeCloseTo(1.96 * Math.sqrt(35 / 20))
  expect(() => estimateP2Edge([...history, history[0]!], '2026-10-21')).toThrow()
})
