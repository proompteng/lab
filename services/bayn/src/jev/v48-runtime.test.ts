import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { replayV48ShadowDecision } from '../intraday-replay/v48'
import { clean } from '../strategy/deterministic-intraday-core/jev/decision-test-support'
import { JevClient, JevError } from './client'
import { JevFailure, prepareJevRequest } from './contract'
import { makeJevDefinition } from './decision'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { decodeV48Cut, prepareV48Cut } from './v48-cut'
import { v48InventoryHash } from './v48-management'
import { runPreparedV48Cut } from './v48-runtime'
import { readV48ShadowDay, settleV48ShadowDay, v48Hash } from './v48-source'
import {
  acknowledgment,
  atCut,
  clientFor,
  feedFor,
  full,
  holdingCut,
  openFor,
  prepare,
  priorSource,
  runCut,
  shadowHistory,
  stamp,
  v48Cut,
} from './v48.test-support'

const notCalled = () => {
  throw new Error('Entry lane must not run')
}
const definition = makeJevDefinition(protocol)

test('five-minute decision retains one typed batch, semantic evidence, chart and exact reproducible targets', async () => {
  const cut = { ...v48Cut(), chartSymbol: 'AMD' }
  const { document, cutHash } = prepare(cut)
  expect(v48Hash(document)).toBe(cutHash)
  const batch = document.batch!
  expect(batch.shortlist.map((c) => [c.label, c.slot, c.symbol])).toEqual([
    ['a', 2, 'TSLA'],
    ['b', 6, 'SHOP'],
    ['c', 0, 'AMD'],
    ['d', 4, 'LRCX'],
    ['e', 8, 'VRTX'],
  ])
  expect(document.history).toHaveLength(40)
  expect(document.risk.lookback).toBe(40)
  const { request, requestHash, body } = Result.getOrThrow(prepareJevRequest(batch.request))
  expect(requestHash).toBe(batch.requestHash)
  expect(request.model).toBe('jev-1.14.0')
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(128000)
  expect(Object.keys(request.questions)).toHaveLength(25)
  expect(Object.keys(request.questions).some((key) => key.endsWith('_target_obstructed'))).toBe(false)
  expect(request.state).toMatchObject({
    c: { chart: 'attached_to_structure_question', macroSpyRegimeBucket: 'neutral' },
  })
  expect(Object.keys(request.assets!)).toEqual([expect.stringMatching(/^bayn_chart_image_[a-f0-9]{64}$/)])
  const events: string[] = []
  const feed = feedFor(cut)
  const client = clientFor(cut, (label) => (label === 'a' ? { ...clean, risk: 4 } : clean))
  const result = await runCut(
    cut,
    {
      change: (change) => {
        events.push(change.action)
        expect(change.expected.length * 3).toBeLessThanOrEqual(30)
        return feed.change(change)
      },
      readOpen: (names) => {
        events.push('open')
        expect(names).not.toContain('TSLA')
        return feed.readOpen(names)
      },
    },
    {
      evaluate: (input, budget) => {
        events.push('jev')
        expect(input).toEqual(request)
        expect(budget).toBe(protocol.jev.maxBudgetMs)
        return client.evaluate(input)
      },
    },
  )
  expect(events).toEqual(['jev', 'unsubscribe', 'subscribe', 'open'])
  expect(result.decision.status).toBe('admitted')
  expect(result.decision.judgments).toContainEqual(expect.objectContaining({ slot: 2, verdict: 'veto' }))
  const inference = result.decision.outcome.jev!.inference!
  expect(inference.requestHash).toBe(batch.requestHash)
  expect(inference.response.answers['a_exhaustion_trap_risk']).toMatchObject({ type: 'score', score: 4 })
  const market = { ...result, document, cutHash, history: shadowHistory() }
  const replay = Result.getOrThrow(definition.decide({ market }))
  expect(replay).toEqual(result.decision)
  expect(Object.isFrozen(replay.outcome.jev!.inference!.response.answers)).toBe(true)
  const altered = { ...inference.response, answers: {} }

  for (const patch of [
    { cutHash: '0'.repeat(64) },
    { decisionHash: '0'.repeat(64) },
    { history: shadowHistory().slice(1) },
    { document: { ...document, batch: { ...batch, shortlist: [] } } },
    { decision: { ...result.decision, targetWeights: { AMD: 1 } } },
    {
      decision: {
        ...result.decision,
        outcome: {
          ...result.decision.outcome,
          jev: { inference: { ...inference, response: altered }, unavailable: null },
        },
      },
    },
  ])
    expect(Result.isFailure(replayV48ShadowDecision({ ...market, ...patch }))).toBe(true)
})
test('opening slots use pre-open SPY when needed, cap at six judgments and reserve both legs', async () => {
  for (const m of [1, 5]) {
    const cut = v48Cut(m, 9)
    const batch = prepare(cut).document.batch!
    expect(batch.shortlist.length).toBeGreaterThan(0)
    expect(batch.shortlist.length).toBeLessThanOrEqual(6)
    expect(Object.keys(batch.request.questions)).toHaveLength(5 * batch.shortlist.length)
    const { decision } = await runCut(cut)
    expect(decision.status).toBe('admitted')
    expect(decision.allocations.length).toBeGreaterThan(0)
    expect(decision.allocations.every((a) => a.qqqWeightBps === (m === 1 ? -a.weightBps : 0))).toBe(true)
    if (m === 1) {
      expect(decision.targetWeights['QQQ']).toBe(-decision.grossBps! / 20000)
      expect(prepare({ ...cut, source: { ...cut.source, preOpen: {} } }).document.batch).toBeNull()
      const open = { ...openFor(cut), borrowable: [] }
      expect((await runCut(cut, feedFor(cut, open))).decision.status).toBe('preflight')
    }
  }
})

test('the final SPY close dampens once, missing benchmark, obstructed or unobserved tickets never reach Jev', async () => {
  const cut = v48Cut()
  const { source } = cut
  const spy = source.one['SPY']!
  const down = spy.map((b, i) => (i === 14 ? { ...b!, close: 490, low: 490 } : b))
  const headwind = { ...cut, source: { ...source, one: { ...source.one, SPY: down } } }
  const normal = (await runCut(cut)).decision
  const reduced = (await runCut(headwind)).decision
  expect(prepare(headwind).document.batch!.shortlist.every((c) => c.spyMultiplierBps === 5000)).toBe(true)
  expect(reduced.allocations.map((a) => a.weightBps)).toEqual(
    normal.allocations.map((a) => Math.floor(a.weightBps / 2)),
  )
  const pivot = source.one['TSLA']!.map((b, i) => (i === 12 ? { ...b!, high: 100.2 } : b))
  const obstructed = prepare({ ...cut, source: { ...source, one: { ...source.one, TSLA: pivot } } })
  expect(obstructed.document.batch!.shortlist.map((c) => c.symbol)).not.toContain('TSLA')
  const missing = spy.map((b, i) => (i === 9 ? null : b))
  for (const invalid of [
    { ...cut, source: { ...source, one: { ...source.one, SPY: missing } } },
    { ...cut, subscriptions: cut.subscriptions.map((ack, i) => (i === 3 ? null : ack)) },
    {
      ...cut,
      subscriptions: cut.subscriptions.map((ack) =>
        acknowledgment(ack!.bars, stamp(source.calendar.regularOpenAt, 0, 1)),
      ),
    },
    { ...cut, book: { ...cut.book, availableSlots: 0 } },
    { ...cut, book: { ...cut.book, buyingPowerBps: 0 } },
    { ...cut, book: { ...cut.book, unknownOrderCount: 1 } },
    { ...cut, book: { ...cut.book, expectedInventoryHash: '0'.repeat(64) } },
    { ...cut, book: { ...cut.book, reservedSymbols: ['AAPL'] } },
    { ...cut, quotes: [] },
  ]) {
    expect(prepare(invalid).document.batch).toBeNull()
    const { decision } = await runCut(invalid, feedFor(invalid), { evaluate: notCalled })
    expect(decision.targetWeights).toEqual({})
    expect(decision.outcome.jev).toBeNull()
  }
})

test('only provider unavailability can select neutral or abstain; errors and altered digests fail closed', async () => {
  const cut = v48Cut()
  const failed = (status: number) => ({
    evaluate: () => Effect.fail(new JevError({ message: 'fixture', failure: JevFailure.Status, status })),
  })
  for (const fallback of ['neutral', 'abstain'] as const) {
    const input = { ...cut, fallback }
    const result = await runCut(input, feedFor(input), failed(429))
    expect(result.decision.status).toBe(fallback === 'neutral' ? 'admitted' : 'no_entry')
    expect(
      result.decision.judgments.every(
        (j) => j.verdict === fallback && j.qualityBps === null && j.jevMultiplierBps === 10000,
      ),
    ).toBe(true)
    expect(result.decision.outcome.jev).toEqual({ inference: null, unavailable: JevFailure.Status, status: 429 })
    const { document, cutHash } = prepare(input)
    expect(
      Result.getOrThrow(replayV48ShadowDecision({ ...result, document, cutHash, history: shadowHistory() })),
    ).toEqual(result.decision)
  }
  const corrupted = {
    evaluate: (input: unknown) =>
      Effect.map(clientFor(cut).evaluate(input), (receipt) => ({ ...receipt, requestHash: '0'.repeat(64) })),
  }
  const prepared = prepare(cut)
  for (const [client, tag] of [
    [failed(401), 'JevError'],
    [failed(400), 'JevError'],
    [corrupted, 'JevContractError'],
  ] as const) {
    const error = await Effect.runPromise(
      atCut(
        cut.source.observedAt,
        runPreparedV48Cut(prepared, feedFor(cut), () => Effect.void).pipe(
          Effect.provideService(JevClient, client),
          Effect.result,
        ),
      ),
    )
    expect(error).toMatchObject({ _tag: 'Failure', failure: { _tag: tag } })
  }
})

test('release must be confirmed before adding; missing or stale opens, changed capacity, crossed or thin quotes never admit', async () => {
  const cut = v48Cut()
  const open = openFor(cut)
  let changes = 0
  const ack = await runCut(cut, {
    change: () => {
      changes++
      return Effect.succeed(acknowledgment(cut.subscriptions[0]!.bars, cut.source.observedAt))
    },
    readOpen: notCalled,
  })
  expect(changes).toBe(1)
  expect(ack.decision.status).toBe('unacknowledged')
  for (const [changed, status] of [
    [null, 'missed_open'],
    [{ ...open, firstPrints: [] }, 'missed_open'],
    [
      { ...open, firstPrints: open.firstPrints.map((p) => ({ ...p, barStartAt: stamp(p.barStartAt, -1) })) },
      'missed_open',
    ],
    [
      { ...open, firstPrints: open.firstPrints.map((p) => ({ ...p, occurredAt: stamp(p.occurredAt, 0, -1) })) },
      'missed_open',
    ],
    [{ ...open, book: { ...open.book, buyingPowerBps: 0 } }, 'reconcile'],
    [{ ...open, quotes: open.quotes.map((q) => ({ ...q, ask_size: 10 })) }, 'preflight'],
    [{ ...open, firstPrints: open.firstPrints.map((p) => ({ ...p, priceMicros: '102000000' })) }, 'preflight'],
  ] as const) {
    const { decision } = await runCut(cut, feedFor(cut, changed))
    expect(decision.status).toBe(status)
    expect(decision.targetWeights).toEqual({})
  }
  const short = v48Cut(14, 1, -1)
  const sold = (await runCut(short)).decision
  expect(sold.status).toBe('admitted')
  expect(sold.allocations.every((a) => a.side === 'SHORT')).toBe(true)
  expect((await runCut(short, feedFor(short, { ...openFor(short), borrowable: [] }))).decision.status).toBe('preflight')
})

test('a reservation or database delay past the next open window expires before dispatch', async () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const late = prepared.document.deadline
  expect(prepare(cut, late).document.status).toBe('expired')
  const result = await Effect.runPromise(
    atCut(
      late,
      runPreparedV48Cut(prepared, { change: notCalled, readOpen: notCalled }, () => Effect.void).pipe(
        Effect.provideService(JevClient, { evaluate: notCalled }),
      ),
    ),
  )
  expect(result.decision.status).toBe('expired')
  expect(result.decision.outcome.jev).toBeNull()
})

test('BE30 excludes a partial fill bar, replaces once on 30 bp, waits for lineage and prioritizes exits over Jev', async () => {
  const cut = holdingCut()
  const { source, book } = cut
  const held = book.held[0]!
  const stock = source.one['TSLA']!
  const partial = stock.map((b, i) => (i === 15 ? { ...b!, high: 101 } : i === 16 ? { ...b!, high: 100.299999 } : b))
  expect(prepare({ ...cut, source: { ...source, one: { ...source.one, TSLA: partial } } }).document.management).toEqual(
    [],
  )
  const result = await runCut(cut, { change: notCalled, readOpen: notCalled }, { evaluate: notCalled })
  const command = result.decision.management[0]!
  expect(command).toMatchObject({
    action: 'replace',
    keepExistingStopActive: true,
    stopPriceMicros: '100000000',
    stopLimitPriceMicros: '99950000',
  })
  if (command.action !== 'replace') throw new Error('Expected BE30')
  const confirm = (position: typeof held) =>
    Result.getOrThrow(
      prepareV48Cut(
        {
          ...cut,
          book: {
            ...book,
            held: [position],
            expectedInventoryHash: v48InventoryHash({ held: [position], working: book.working }),
          },
        },
        shadowHistory(),
        [command],
        source.observedAt,
      ),
    ).document.management
  expect(confirm(held)).toEqual([{ slot: held.slot, symbol: held.symbol, action: 'reconcile' }])
  const protection = {
    brokerOrderId: 'new-stop',
    replaces: command.brokerOrderId,
    clientOrderId: command.clientOrderId,
    stopPriceMicros: command.stopPriceMicros,
  }
  expect(confirm({ ...held, protection })).toEqual([])
  expect(confirm({ ...held, protection: null })[0]!.action).toBe('flatten')
  expect(confirm({ ...held, fullyFilled: false })[0]!.action).toBe('reconcile')
  expect(prepare(holdingCut(74)).document.management[0]!.action).toBe('flatten')

  const entry = v48Cut()
  const working = { slot: 1, symbol: 'TSLA', entryMinute: 12, weightBps: 1000, hedgeWeightBps: 1000 }
  const waiting = { ...entry, book: { ...entry.book, working: [working] } }
  const { decision } = await runCut(waiting, { change: notCalled, readOpen: notCalled }, { evaluate: notCalled })
  expect(decision.management).toEqual([{ action: 'cancel', slot: 1, symbol: 'TSLA', cancelHedge: true }])
  expect(decision.outcome.jev).toBeNull()
})
test('both closing deadlines cancel and flatten the pair before any inference, including with stale evidence', () => {
  const cut = holdingCut()
  for (const calendar of [cut.source.calendar, full]) {
    const at = stamp(calendar.regularCloseAt, -5)
    const input = {
      ...cut,
      source: { ...cut.source, calendar, observedAt: at, one: {}, five: {}, preOpen: {} },
      decisionMinute: (Date.parse(at) - Date.parse(calendar.regularOpenAt)) / 60000 - 1,
      quotes: [],
      subscriptions: [],
      book: {
        ...cut.book,
        asOf: at,
        held: cut.book.held.map((h) => ({ ...h, hedgeWeightBps: 500 })),
        working: [{ slot: 5, symbol: 'AMD', entryMinute: 18, weightBps: 600, hedgeWeightBps: 600 }],
      },
    }
    const { document } = prepare(input)
    expect(document.status).toBe('hard_flat')
    expect(document.management).toEqual([
      { action: 'cancel', slot: 5, symbol: 'AMD', cancelHedge: true },
      { action: 'flatten', slot: 2, symbol: 'TSLA', closeHedge: true },
    ])
    expect(prepare(input, stamp(at, 0, 1)).document.status).toBe('missed_flat')
    expect(document.batch).toBeNull()
  }
})

test('rejects future and shifted prints, foreign symbols, unacknowledged channels, revised history and unsettled inputs', () => {
  const cut = v48Cut()
  const { source } = cut
  const five = source.five['AMD']!
  const third = five[2]!
  for (const endpoint of [
    { ...third, receivedAt: stamp(source.observedAt, 0, 1) },
    { ...third, barStartAt: stamp(third.barStartAt, 1) },
  ]) {
    expect(() =>
      prepare({ ...cut, source: { ...source, five: { ...source.five, AMD: [...five.slice(0, 2), endpoint] } } }),
    ).toThrow()
  }
  expect(() => prepare({ ...cut, source: { ...source, five: { ...source.five, AMD: five.slice(0, 2) } } })).toThrow()
  expect(() => prepare({ ...cut, source: { ...source, one: { ...source.one, BTC: [] } } })).toThrow()
  expect(() => prepare({ ...cut, subscriptions: cut.subscriptions.map((ack) => ({ ...ack!, quotes: [] })) })).toThrow()
  expect(Result.isFailure(decodeV48Cut({ ...cut, source: { ...source, feed: 'sip' } }))).toBe(true)
  expect(Result.isFailure(settleV48ShadowDay(source, []))).toBe(true)
  const prior = shadowHistory()[0]!
  expect(() => readV48ShadowDay({ ...prior.document, returns: [1, 2, 3, 4] }, prior.hash)).toThrow()
  expect(Result.isFailure(settleV48ShadowDay(priorSource(0), [prior]))).toBe(true)
  expect(() => prepare(cut, source.observedAt, [{ ...prior, tape: { ...prior.tape, one: {} } }])).toThrow()
})
