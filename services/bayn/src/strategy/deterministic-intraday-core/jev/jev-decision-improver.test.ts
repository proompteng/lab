import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import fc from 'fast-check'
import { canonicalHashV1Result, sha256 } from '../../../hash'
import { JevClient, JevError } from '../../../jev/client'
import { decodeJevResponse, JevFailure, prepareJevRequest } from '../../../jev/contract'
import { checkProperty } from '../../../testing/property-test-support'
import {
  allocateIntradayPortfolio,
  applyJevDecisionImprovement,
  convictionMultiplierBps,
  evaluateIntradayJev,
  planIntradayEntries,
  prepareIntradayJevRequest,
} from '../index'
import { checkpoint, clean, neutral, response, weak } from './decision-test-support'

const example = checkpoint()
const one = Result.getOrThrow(prepareIntradayJevRequest([example.screened[0]]))
const judge = (values: Partial<typeof clean>) =>
  Result.getOrThrow(
    applyJevDecisionImprovement(
      one,
      response(one.request, () => values),
    ),
  )[0]

test('only the three toxic boundaries veto, including exact ties', () => {
  expect(judge({ intact: 0.3 }).verdict).toBe('veto')
  expect(judge({ intact: 0.30001 }).verdict).toBe('admit')
  expect(judge({ risk: 3.2, riskConfidence: 0.7 }).verdict).toBe('veto')
  expect(judge({ risk: 3.199, riskConfidence: 1 }).verdict).toBe('admit')
  expect(judge({ risk: 4, riskConfidence: 0.699 }).verdict).toBe('admit')
  expect(judge({ regime: 'exhaustion_reversal', regimeConfidence: 0.75 }).verdict).toBe('veto')
  expect(judge({ regime: 'exhaustion_reversal', regimeConfidence: 0.749 }).verdict).toBe('admit')
  expect(judge(weak)).toMatchObject({ verdict: 'admit', qualityBps: 620, jevMultiplierBps: 5000 })
  expect(judge(neutral)).toMatchObject({ verdict: 'admit', qualityBps: 5000, jevMultiplierBps: 10000 })
  expect(judge(clean)).toMatchObject({ verdict: 'admit', qualityBps: 10000, jevMultiplierBps: 12500 })
})

test('never trusts a returned score, legend or answer identity that violates the real contract', () => {
  const good = response(one.request, () => clean)
  const key = 'a_setup_cleanliness'
  const invalid = [
    { ...good, model: 'jev-1.13.0' },
    { ...good, model: 'jev-1.16.0' },
    { ...good, answers: {} },
    ...[{ score: 0 }, { legend: {} }, { type: 'choice' }].map((change) => ({
      ...good,
      answers: { ...good.answers, [key]: { ...good.answers[key], ...change } },
    })),
  ]
  for (const payload of invalid) expect(Result.isFailure(applyJevDecisionImprovement(one, payload))).toBe(true)
})

test('PNG is limited to its own symbol and cut, validated by digest and by the 128000-byte contract', () => {
  const { chart, screened } = example
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(98_000)])
  for (const bad of [
    { ...chart, symbol: 'QQQ' },
    { ...chart, windowEndAt: '2026-11-27T14:46:00.000Z' },
    { ...chart, pngHash: '0'.repeat(64) },
    { ...chart, image: 'data:image/png;base64,' + png.toString('base64'), pngHash: sha256(png) },
  ]) {
    expect(Result.isFailure(prepareIntradayJevRequest(screened, bad))).toBe(true)
  }
  expect(Result.isFailure(prepareIntradayJevRequest([]))).toBe(true)
  expect(Result.isFailure(prepareIntradayJevRequest([...screened, screened[0]]))).toBe(true)
})

test('property: one compact Jev 1.14 batch has five independent judgments per slot, no arithmetic or state hashes', () => {
  checkProperty(
    'intraday-jev-wire',
    fc.property(
      fc.integer({ min: 1, max: 34 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 120 }),
      (count, attach, edge) => {
        const candidates = Array.from({ length: count }, (_, i) => ({
          ...example.screened[i % 5],
          slot: i,
          deterministicEdgeBps: edge + count - i,
        }))
        const batch = Result.getOrThrow(prepareIntradayJevRequest(candidates, attach ? example.chart : undefined))
        const { request, body } = batch
        expect(request.model).toBe('jev-1.14.0')
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(128_000)
        expect(Result.getOrThrow(prepareJevRequest(JSON.parse(body))).requestHash).toBe(batch.requestHash)
        expect(batch.candidates).toEqual(candidates.slice(0, 6))
        expect(batch.overflow).toEqual(candidates.slice(6))
        expect(Object.keys(request.questions)).toHaveLength(5 * Math.min(6, count))
        expect(Object.keys(request.questions).length).toBeLessThanOrEqual(32)
        expect(JSON.stringify(request.state)).not.toMatch(/[0-9a-f]{32}|price|_micros|\d/i)
        expect(body).not.toContain('target_obstructed')
        const ref = 'bayn_chart_image_' + example.chart.pngHash
        expect(request.assets !== undefined).toBe(attach)
        expect(JSON.stringify(request.questions).includes(ref)).toBe(attach)
        if (attach) expect(Object.keys(request.assets!)).toEqual([ref])
        for (const [label, state] of Object.entries(request.state as Record<string, Record<string, string>>)) {
          expect(Object.keys(state).sort()).toEqual(
            [
              'sleeve',
              'direction',
              'leaderCatchupBucket',
              'openingDriveBucket',
              'macroSpyRegimeBucket',
              'vwapExtensionBucket',
              'rvolBucket',
              'spreadQualityBucket',
              'chart',
            ].sort(),
          )
          expect(Object.values(state).every((v) => typeof v === 'string')).toBe(true)
          expect(request.questions[label + '_execution_structure_intact'].type).toBe('noul')
          expect(request.questions[label + '_intraday_regime'].type).toBe('choice')
          for (const key of ['setup_cleanliness', 'momentum_conviction', 'exhaustion_trap_risk'])
            expect(request.questions[label + '_' + key].type).toBe('score')
        }
        expect(
          Result.isSuccess(
            decodeJevResponse(
              request,
              response(request, () => neutral),
            ),
          ),
        ).toBe(true)
      },
    ),
  )
}, 150000)

test('property: conviction is monotone in Q and stays inside the tilt envelope', () => {
  checkProperty(
    'intraday-jev-conviction',
    fc.property(fc.integer({ min: 0, max: 10000 }), (q) => {
      const tilt = convictionMultiplierBps(q)
      expect(tilt).toBeGreaterThanOrEqual(5_000)
      expect(tilt).toBeLessThanOrEqual(12_500)
      if (q < 10_000) expect(tilt).toBeLessThanOrEqual(convictionMultiplierBps(q + 1))
    }),
  )
})

test('property: better typed judgments cannot shrink a surviving trade, even when funding binds', () => {
  checkProperty(
    'intraday-jev-monotone-risk',
    fc.property(
      fc.integer({ min: 31, max: 100 }),
      fc.integer({ min: 0, max: 400 }),
      fc.integer({ min: 0, max: 400 }),
      fc.integer({ min: 0, max: 400 }),
      fc.integer({ min: 25, max: 100 }),
      fc.integer({ min: 0, max: 2000 }),
      (intact, cleanliness, conviction, risk, regime, limit) => {
        const profile = {
          intact: intact / 100,
          cleanliness: cleanliness / 100,
          conviction: conviction / 100,
          risk: risk / 100,
          riskConfidence: 0.69,
          regime: 'clean_trend_continuation' as const,
          regimeConfidence: regime / 100,
        }
        const lower = judge(profile)
        const higher = judge({
          ...profile,
          intact: Math.min(1, profile.intact + 0.04),
          cleanliness: Math.min(4, profile.cleanliness + 0.1),
          conviction: Math.min(4, profile.conviction + 0.2),
          risk: Math.max(0, profile.risk - 0.2),
          regimeConfidence: Math.min(1, profile.regimeConfidence + 0.1),
        })
        expect([lower.verdict, higher.verdict]).toEqual(['admit', 'admit'])
        expect(Number.isInteger(lower.qualityBps)).toBe(true)
        expect(lower.qualityBps!).toBeGreaterThanOrEqual(0)
        expect(higher.qualityBps!).toBeLessThanOrEqual(10_000)
        expect(lower.qualityBps!).toBeLessThanOrEqual(higher.qualityBps!)
        expect(lower.compositePriority).toBeLessThanOrEqual(higher.compositePriority)
        const size = (d: typeof lower) =>
          allocateIntradayPortfolio(example.risk, [d], { ...example.account, grossCapBps: limit }).grossBps
        expect(size(lower)).toBeLessThanOrEqual(size(higher))
        expect(size(higher)).toBeLessThanOrEqual(limit)
      },
    ),
  )
})

test('mismatched hashes, prior batches and late results cannot supply conviction', async () => {
  const payload = response(one.request, () => clean)
  const inference = {
    requestHash: one.requestHash,
    responseHash: Result.getOrThrow(canonicalHashV1Result(payload)),
    response: payload,
    startedAt: '2026-11-27T14:45:00.003Z',
    completedAt: '2026-11-27T14:45:00.100Z',
  }
  for (const change of [
    { requestHash: '0'.repeat(64) },
    { responseHash: '0'.repeat(64) },
    { startedAt: '2026-11-27T14:44:59.999Z' },
    { completedAt: '2026-11-27T14:45:00.503Z' },
    { startedAt: '2026-11-27T14:45:59.999Z', completedAt: '2026-11-27T14:46:00.000Z' },
  ]) {
    const outcome = await Effect.runPromise(
      evaluateIntradayJev(one, 500).pipe(
        Effect.provideService(JevClient, { evaluate: () => Effect.succeed({ ...inference, ...change }) }),
        Effect.result,
      ),
    )
    expect(Result.isFailure(outcome)).toBe(true)
  }
})

test('one typed Jev dispatch: conviction beats the larger raw edge for the last slot', async () => {
  let calls = 0
  const candidates = example.candidates.slice(0, 2).map((c, i) => ({ ...c, deterministicEdgeBps: i === 0 ? 30 : 20 }))
  const result = await Effect.runPromise(
    planIntradayEntries({ ...example, candidates, account: { ...example.account, availableSlots: 1 } }).pipe(
      Effect.provideService(JevClient, {
        evaluate: (input, budgetMs) => {
          calls++
          expect(budgetMs).toBe(500)
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(input))
          const payload = response(request, (label) => (label === 'a' ? weak : clean))
          return Effect.succeed({
            requestHash,
            responseHash: Result.getOrThrow(canonicalHashV1Result(payload)),
            response: payload,
            startedAt: '2026-11-27T14:45:00.003Z',
            completedAt: '2026-11-27T14:45:00.100Z',
          })
        },
      }),
    ),
  )
  expect(calls).toBe(1)
  expect(result.entries).toHaveLength(1)
  expect(result.entries[0].decision.candidate.symbol).toBe('TSLA')
  expect(result.entries[0].decision.compositePriority).toBe(20 * 12_500)
  expect(result.assessment?.inference?.requestHash).toBe(result.assessment?.batch.requestHash)
  expect(result.grossBps).toBe(result.entries[0].weightBps)
})

test('timeouts, HTTP throttling and transport outages have explicit neutral or abstain outcomes; bad responses fail', async () => {
  for (const fallback of ['neutral', 'abstain'] as const) {
    for (const failure of [JevFailure.Timeout, JevFailure.Transport, JevFailure.Status, JevFailure.Response] as const) {
      const run = evaluateIntradayJev(one, 500, fallback).pipe(
        Effect.provideService(JevClient, {
          evaluate: () => Effect.fail(new JevError({ failure, status: 429, message: 'test' })),
        }),
      )
      const result = await Effect.runPromise(Effect.result(run))
      if (failure === JevFailure.Response) {
        expect(Result.isFailure(result)).toBe(true)
        continue
      }
      const { decisions, unavailable } = Result.getOrThrow(result)
      expect(unavailable).toBe(failure)
      expect(decisions[0]).toMatchObject({ verdict: fallback, qualityBps: null, jevMultiplierBps: 10000 })
      expect(allocateIntradayPortfolio(example.risk, decisions, example.account).entries).toHaveLength(
        fallback === 'neutral' ? 1 : 0,
      )
    }
  }
})
