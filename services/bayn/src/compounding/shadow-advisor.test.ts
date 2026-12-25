import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  ShadowSessionSchema,
  ShadowSleeveLifecycle as Sleeve,
  evaluateShadowCompoundingStep,
  initializeShadowCompounding,
  type ShadowAdvisorConfig,
  type ShadowAdvisorState,
  type ShadowSession,
} from './shadow-advisor'

const b0 = {
  sleeveId: 'B0',
  manifestGen: 0,
  ownedSymbols: ['SPY'],
  initialScoreMicros: '1000000',
  maxWeightMicros: '1000000',
}
const b1 = { ...b0, sleeveId: 'Intraday B1', ownedSymbols: ['SMH'] }
const config: ShadowAdvisorConfig = {
  initialWealthMicros: '100000000',
  initialPeakMicros: '100000000',
  maxDrawdownMicros: '100000',
  maxStepLossMicros: '50000',
  maxLeverageMicros: '1000000',
  maxStepCostMicros: '0',
  aggregateExperimentCapMicros: '50000',
  shadowMicroCapMicros: '20000',
  floorScoreMicros: '100000',
  learningRateMicros: '500000',
  decay: { returnBoundMicros: '50000', betMicros: '10000000', thresholdMultiplier: '2' },
  sleeves: [b0],
}

const start = (overrides: Partial<ShadowAdvisorConfig> = {}) =>
  Result.getOrThrow(initializeShadowCompounding({ ...config, ...overrides }))

const observation = (sleeveId: string, overrides: Partial<ShadowSession['observations'][number]> = {}) => ({
  sleeveId,
  manifestGen: 0,
  returnMicros: '0',
  decayDiffMicros: '0',
  hasPendingExposure: false,
  ...overrides,
})

const step = (state: ShadowAdvisorState, day: number, overrides: Partial<ShadowSession> = {}) =>
  evaluateShadowCompoundingStep(
    state,
    Schema.decodeUnknownSync(ShadowSessionSchema)({
      sessionDate: `2026-11-${String(day).padStart(2, '0')}`,
      marketAvailable: true,
      carryReturnMicros: '0',
      realizedCostMicros: '0',
      observations: state.sleeves.map((sleeve) =>
        observation(sleeve.config.sleeveId, { manifestGen: sleeve.manifestGen }),
      ),
      ...overrides,
    }),
  )
const settle = (...args: Parameters<typeof step>) => Result.getOrThrow(step(...args))

const qualify = (sleeveId: string, evidenceGen = 0) =>
  [
    { _tag: 'ApplyEvidence', sleeveId, evidenceGen },
    { _tag: 'QualifyPaper', sleeveId },
  ] as const
const promote = (sleeveId: string, killEpoch = 0) => ({ _tag: 'PromoteShadow', sleeveId, killEpoch }) as const
const micro = (sleeveId: string, killEpoch = 0) => ({ _tag: 'AuthorizeMicroExperiment', sleeveId, killEpoch }) as const

test('follows all six lifecycle states and retains symbol ownership through a Page-CUSUM drain', () => {
  const initial = start({ sleeves: [b0, { ...b0, sleeveId: 'Sleeve #3' }] })
  const ret = (decayDiffMicros: string, hasPendingExposure: boolean) => [
    observation('B0', { decayDiffMicros, hasPendingExposure }),
    observation('Sleeve #3'),
  ]
  const paper = settle(initial, 1)
  expect(paper.receipt.sleeves[0]?.lifecycle).toBe(Sleeve.PaperShadow)
  expect(paper.receipt.closingPlan.sleeveWeights[0]?.weightMicros).toBe('0')
  expect(paper.receipt.symbolOwner).toEqual([])

  const experiment = settle(paper.state, 2, { actions: [micro('B0')] })
  expect(experiment.receipt.sleeves[0]?.lifecycle).toBe(Sleeve.AuthorizedMicro)
  expect(experiment.receipt.closingPlan.experimentWeightMicros).toBe('20000')
  const qualified = settle(experiment.state, 3, { actions: qualify('B0') })
  expect(qualified.receipt.sleeves[0]?.lifecycle).toBe(Sleeve.Qualified)
  expect(qualified.receipt.closingPlan.sleeveWeights[0]?.weightMicros).toBe('0')
  expect(qualified.receipt.symbolOwner).toEqual([])

  const active = settle(qualified.state, 4, {
    actions: [promote('B0')],
    observations: ret('-50000', true),
  })
  expect(active.receipt.sleeves[0]).toMatchObject({
    lifecycle: Sleeve.CapitalAuthorized,
    decayWealth: '1500000000',
    decayAlarm: false,
  })
  expect(active.receipt.closingPlan.promotedWeightMicros).toBe('1000000')
  expect(active.receipt.grantsLiveCapitalAuthority).toBe(false)
  const decayed = settle(active.state, 5, { observations: ret('-50000', true) })
  expect(decayed.receipt.sleeves[0]).toMatchObject({
    lifecycle: Sleeve.Draining,
    decayWealth: '2250000000',
    decayAlarm: true,
  })
  expect(decayed.receipt.openingPlan.sleeveWeights[0]?.weightMicros).toBe('1000000')
  expect(decayed.receipt.closingPlan.sleeveWeights[0]?.weightMicros).toBe('0')
  expect(decayed.receipt.symbolOwner).toEqual([{ symbol: 'SPY', sleeveId: 'B0' }])
  expect(
    Result.getFailure(step(decayed.state, 6, { actions: [micro('Sleeve #3')], observations: ret('0', true) })),
  ).toMatchObject({ value: { message: 'Symbol SPY already owned by B0; cannot also assign Sleeve #3' } })

  const closed = settle(decayed.state, 6, { marketAvailable: false, observations: ret('50000', false) })
  expect(closed.receipt.sleeves[0]).toMatchObject({ lifecycle: Sleeve.Draining, decayAlarm: true })
  expect(closed.receipt.symbolOwner).toEqual([{ symbol: 'SPY', sleeveId: 'B0' }])
  const retired = settle(closed.state, 7)
  expect(retired.receipt.sleeves[0]).toMatchObject({
    lifecycle: Sleeve.Retired,
    decayWealth: '1125000000',
    peakDecayWealth: '2250000000',
    decayAlarm: true,
  })
  expect(retired.receipt.symbolOwner).toEqual([])
  const handoff = settle(retired.state, 8, { actions: [micro('Sleeve #3')] })
  expect(handoff.receipt.symbolOwner).toEqual([{ symbol: 'SPY', sleeveId: 'Sleeve #3' }])
})

test('keeps stop-state ownership on qualification or manifest change with exposure', () => {
  const active = settle(start(), 1, {
    actions: [micro('B0')],
    observations: [observation('B0', { hasPendingExposure: true })],
  })
  const pending = (manifestGen: number) => [observation('B0', { manifestGen, hasPendingExposure: true })]
  const qualified = settle(active.state, 2, { actions: qualify('B0'), observations: pending(0) })
  expect(qualified.receipt.symbolOwner).toEqual([{ symbol: 'SPY', sleeveId: 'B0' }])
  expect(qualified.receipt.closingPlan.promotedWeightMicros).toBe('0')
  const mutated = settle(qualified.state, 3, {
    actions: [{ _tag: 'MutatePolicy', sleeveId: 'B0', manifestGen: 1 }],
    observations: pending(1),
  })
  expect(mutated.receipt.sleeves[0]).toMatchObject({ lifecycle: Sleeve.Draining, evidenceGen: 0, manifestGen: 1 })
  expect(mutated.receipt.symbolOwner).toEqual([{ symbol: 'SPY', sleeveId: 'B0' }])
})

test('rejects stale evidence and return observations after a manifest revision', () => {
  const active = settle(start(), 1, { actions: [...qualify('B0'), promote('B0')] })
  const mutated = settle(active.state, 2, {
    actions: [{ _tag: 'MutatePolicy', sleeveId: 'B0', manifestGen: 1 }],
    observations: [observation('B0', { manifestGen: 1 })],
  })
  expect(mutated.receipt.sleeves[0]).toMatchObject({ lifecycle: Sleeve.PaperShadow, evidenceGen: 0, manifestGen: 1 })
  for (const actions of [qualify('B0'), [{ _tag: 'QualifyPaper', sleeveId: 'B0' }] as const]) {
    expect(Result.getFailure(step(mutated.state, 3, { actions }))).toMatchObject({
      value: { message: 'B0: evidenceGen 0 does not match manifestGen 1' },
    })
  }
  expect(Result.isFailure(step(mutated.state, 3, { observations: [observation('B0')] }))).toBe(true)
  const fresh = settle(mutated.state, 3, { actions: [...qualify('B0', 1), promote('B0')] })
  expect(fresh.receipt.sleeves[0]).toMatchObject({ lifecycle: Sleeve.CapitalAuthorized, evidenceGen: 1 })
})

test('global kill zeros every weight including SHY and clearing cannot replay an old epoch or restore a sleeve', () => {
  const candidate = { ...b0, sleeveId: 'Sleeve #3', ownedSymbols: ['XLF'] }
  const initial = start({ sleeves: [b0, b1, candidate] })
  const pending = [
    observation('B0', { hasPendingExposure: true }),
    observation('Intraday B1'),
    observation('Sleeve #3'),
  ]
  const active = settle(initial, 1, {
    actions: [...qualify('B0'), promote('B0'), micro('Intraday B1')],
    observations: pending,
  })
  const killed = settle(active.state, 2, { actions: [{ _tag: 'TriggerGlobalKill' }], observations: pending })
  expect(killed.receipt).toMatchObject({ globalKilled: true, killEpoch: 1, grantsLiveCapitalAuthority: false })
  for (const plan of [killed.receipt.openingPlan, killed.receipt.closingPlan]) {
    expect(plan.cppiLeverageCeilingMicros).toBe('1000000')
    expect(plan.effectiveCapMicros).toBe('0')
    expect(plan.residualCarryWeightMicros).toBe('0')
    expect(plan.sleeveWeights.map(({ weightMicros }) => weightMicros)).toEqual(['0', '0', '0'])
  }
  expect(killed.receipt.sleeves.map(({ lifecycle }) => lifecycle)).toEqual([
    Sleeve.Draining,
    Sleeve.Retired,
    Sleeve.PaperShadow,
  ])
  expect(Result.isFailure(step(killed.state, 3, { actions: [{ _tag: 'ClearGlobalKill', killEpoch: 1 }] }))).toBe(true)
  expect(Result.isFailure(step(killed.state, 3, { actions: [...qualify('Sleeve #3'), promote('Sleeve #3', 1)] }))).toBe(
    true,
  )
  const drained = settle(killed.state, 3)
  expect(drained.receipt.globalKilled).toBe(true)
  const clear = { _tag: 'ClearGlobalKill', killEpoch: 1 } as const
  expect(
    Result.getFailure(step(drained.state, 4, { actions: [clear, ...qualify('Sleeve #3'), promote('Sleeve #3')] })),
  ).toMatchObject({ value: { message: 'PromoteShadow: stale killEpoch 0; current epoch is 1' } })
  const reopened = settle(drained.state, 4, { actions: [clear, ...qualify('Sleeve #3'), promote('Sleeve #3', 1)] })
  expect(reopened.receipt).toMatchObject({ killEpoch: 1, globalKilled: false, grantsLiveCapitalAuthority: false })
  expect(reopened.receipt.sleeves.map(({ lifecycle }) => lifecycle)).toEqual([
    Sleeve.Retired,
    Sleeve.Retired,
    Sleeve.CapitalAuthorized,
  ])
  expect(settle(reopened.state, 5, { actions: [{ _tag: 'TriggerGlobalKill' }] }).receipt.killEpoch).toBe(2)
})

test('rejects overlapping eligible owners even when CPPI leaves zero to allocate', () => {
  const initial = start({ sleeves: [b0, { ...b1, ownedSymbols: ['SPY'] }], initialWealthMicros: '90000000' })
  const actions = [...qualify('B0'), promote('B0'), micro('Intraday B1')]
  expect(Result.getFailure(step(initial, 1, { actions }))).toMatchObject({
    value: { message: 'Symbol SPY already owned by B0; cannot also assign Intraday B1' },
  })
})

test.each([1, 2, 5, 11, 64])('shared experiment budget holds for %i micro sleeves', (count) => {
  const definitions = Array.from({ length: count }, (_, index) => ({
    ...b0,
    sleeveId: `sleeve-${index}`,
    ownedSymbols: [`S${index}`],
  }))
  const { receipt } = settle(start({ sleeves: definitions }), 1, {
    actions: definitions.map(({ sleeveId }) => micro(sleeveId)),
  })
  const plan = receipt.closingPlan
  const weights = plan.sleeveWeights.map(({ weightMicros }) => BigInt(weightMicros))
  const perSleeve = BigInt(Math.min(Math.floor(50_000 / count), 20_000))
  expect(weights).toEqual(Array<bigint>(count).fill(perSleeve))
  const allocated = perSleeve * BigInt(count)
  expect(plan.experimentWeightMicros).toBe(String(allocated))
  expect(allocated).toBeLessThanOrEqual(50_000n)
  expect(BigInt(plan.residualCarryWeightMicros) + allocated).toBe(1_000_000n)
})

test('water-fills past a saturated sleeve and updates scores only after the opening allocation', () => {
  const capped = start({
    sleeves: [{ ...b0, initialScoreMicros: '9000000', maxWeightMicros: '100000' }, b1],
  })
  const actions = [...qualify('B0'), promote('B0'), ...qualify('Intraday B1'), promote('Intraday B1')]
  const { openingPlan } = settle(capped, 1, { actions }).receipt
  expect(openingPlan.sleeveWeights.map(({ weightMicros }) => weightMicros)).toEqual(['100000', '900000'])
  expect(openingPlan.residualCarryWeightMicros).toBe('0')

  const initial = start({ sleeves: [b0, b1] })
  const observations = [observation('B0', { returnMicros: '20000' }), observation('Intraday B1')]
  const { receipt } = settle(initial, 1, { actions, observations })
  expect(receipt.openingPlan.sleeveWeights.map(({ weightMicros }) => weightMicros)).toEqual(['500000', '500000'])
  expect(receipt.portfolioReturnMicros).toBe('10000')
  expect(receipt.sleeves.map(({ scoreMicros }) => scoreMicros)).toEqual(['1004950', '995049'])
  expect(receipt.closingPlan.sleeveWeights.map(({ weightMicros }) => weightMicros)).toEqual(['502475', '497524'])
  expect(receipt.closingPlan.residualCarryWeightMicros).toBe('1')
})

test('cost-reserved CPPI protects the old peak floor at the exact shock, including residual carry', () => {
  const initial = start({
    initialWealthMicros: '92000000',
    maxStepCostMicros: '500000',
    sleeves: [{ ...b0, maxWeightMicros: '100000' }],
  })
  const { receipt } = settle(initial, 1, {
    actions: [...qualify('B0'), promote('B0')],
    observations: [observation('B0', { returnMicros: '-50000' })],
    carryReturnMicros: '-50000',
    realizedCostMicros: '500000',
  })
  expect(receipt.openingPlan).toMatchObject({
    barrierFloorMicros: '90000000',
    cppiLeverageCeilingMicros: '326086',
    residualCarryWeightMicros: '226086',
  })
  expect(receipt.closingWealthMicros).toBe('90000004')
  expect(receipt.closingPlan.effectiveCapMicros).toBe('0')
  expect(receipt.barrierPremisesMet).toBe(true)
  expect(receipt.survivedBarrier).toBe(true)
  const overCost = settle(initial, 1, {
    carryReturnMicros: '-50000',
    realizedCostMicros: '500005',
  }).receipt
  expect(overCost.barrierPremisesMet).toBe(false)
  expect(overCost.survivedBarrier).toBe(false)
})

test('rejects unsafe bets, support breaches, and duplicate, missing or out-of-order session data', () => {
  expect(
    Result.isFailure(initializeShadowCompounding({ ...config, decay: { ...config.decay, betMicros: '20000000' } })),
  ).toBe(true)
  const initial = start({ sleeves: [b0, b1] })
  expect(
    Result.getFailure(
      step(initial, 1, {
        observations: [observation('B0', { decayDiffMicros: '-50001' }), observation('Intraday B1')],
      }),
    ),
  ).toMatchObject({ value: { message: expect.stringContaining('exceeds registered support bound 50000') } })
  expect(Result.isFailure(step(initial, 1, { observations: [observation('B0'), observation('B0')] }))).toBe(true)
  expect(Result.isFailure(step(initial, 1, { observations: [observation('B0')] }))).toBe(true)
  expect(Result.isFailure(step(settle(initial, 2).state, 2))).toBe(true)
})

test('receipts are reproducible and bind each session, config and predecessor', () => {
  const initial = start()
  const first = settle(initial, 1)
  expect(first.receipt).toEqual(settle(initial, 1).receipt)
  const { sha256, ...body } = first.receipt
  expect(sha256).toBe(Result.getOrThrow(canonicalHashV1Result(body)))
  expect(first.receipt.configSha256).toBe(Result.getOrThrow(canonicalHashV1Result(config)))
  const second = settle(first.state, 2)
  expect(second.receipt.previousReceiptSha256).toBe(sha256)
  expect(second.receipt.sha256).not.toBe(settle(initial, 2).receipt.sha256)
  expect(first.receipt.sha256).not.toBe(
    settle(initial, 1, { observations: [observation('B0', { returnMicros: '1' })] }).receipt.sha256,
  )
})
