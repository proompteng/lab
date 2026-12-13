import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { replayV48ShadowDecision } from '../intraday-replay/v48'
import { replayIntradayCore, replayIntradayEntries } from '../strategy/deterministic-intraday-core'
import { clean } from '../strategy/deterministic-intraday-core/jev/decision-test-support'
import { JevClient, JevError } from './client'
import { JevFailure, prepareJevRequest } from './contract'
import { makeJevDefinition } from './decision'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { decodeV48Cut, prepareV48Cut } from './v48-cut'
import { completeV48Decision, v48InferenceInWindow, v48Rotation } from './v48-decision'
import { manageV48Positions, V48BookSchema, v48InventoryHash, v48Reconciled } from './v48-management'
import { runPreparedV48Cut } from './v48-runtime'
import { readV48ShadowDay, settleV48ShadowDay, v48Hash, v48Priors, v48Tape } from './v48-source'
import { v48Acknowledged, v48Coverage, v48StreamChanges } from './v48-streams'
import {
  acknowledgment,
  atCut,
  clientFor,
  feedFor,
  full,
  holdingCut,
  initialNames,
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
      subscriptions: cut.subscriptions.map((entry) => [
        acknowledgment(entry![0]!.bars, stamp(source.calendar.regularOpenAt, 0, 1)),
      ]),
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
      return Effect.succeed(acknowledgment(cut.subscriptions[0]![0]!.bars, cut.source.observedAt, { sequence: 2 }))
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
  expect(() =>
    prepare({
      ...cut,
      subscriptions: cut.subscriptions.map((entry) => [{ ...entry![0]!, quotes: [] }]),
    }),
  ).toThrow()
  expect(Result.isFailure(decodeV48Cut({ ...cut, source: { ...source, feed: 'sip' } }))).toBe(true)
  expect(Result.isFailure(settleV48ShadowDay(source, []))).toBe(true)
  const prior = shadowHistory()[0]!
  expect(() => readV48ShadowDay({ ...prior.document, returns: [1, 2, 3, 4] }, prior.hash)).toThrow()
  expect(Result.isFailure(settleV48ShadowDay(priorSource(0), [prior]))).toBe(true)
  expect(() => prepare(cut, source.observedAt, [{ ...prior, tape: { ...prior.tape, one: {} } }])).toThrow()
})

test('open preflight rejects withdrawn or sub-micro quotes without failing the cut', async () => {
  const cut = v48Cut()
  const open = openFor(cut)
  const { document, cutHash } = prepare(cut)
  const firstShortlist = document.batch!.shortlist[0]!
  for (const quotes of [
    open.quotes.map((q) => (q.symbol === firstShortlist.symbol ? { ...q, ask_price: 0, ask_size: 0 } : q)),
    open.quotes.map((q) => (q.symbol === firstShortlist.symbol ? { ...q, bid_price: 0, bid_size: 0 } : q)),
    open.quotes.map((q) =>
      q.symbol === firstShortlist.symbol ? { ...q, bid_price: 0.0000001, ask_price: 0.0000001 } : q,
    ),
  ]) {
    const result = await runCut(cut, feedFor(cut, { ...open, quotes }))
    expect(result.decision.status).toBe('preflight')
    expect(result.decision.targetWeights).toEqual({})
    expect(
      Result.getOrThrow(replayV48ShadowDecision({ ...result, document, cutHash, history: shadowHistory() })),
    ).toEqual(result.decision)
  }
})

test('open preflight rejects passive quote stop breaches on both long and short entries', async () => {
  const cut = v48Cut()
  const open = openFor(cut)
  const firstShortlist = prepare(cut).document.batch!.shortlist[0]!
  const stopLong = BigInt(firstShortlist.stopPriceMicros)
  const longPassiveBreach = {
    ...open,
    quotes: open.quotes.map((q) =>
      q.symbol === firstShortlist.symbol
        ? { ...q, bid_price: Number(stopLong - 10_000n) / 1_000_000, ask_price: Number(stopLong + 20_000n) / 1_000_000 }
        : q,
    ),
    firstPrints: open.firstPrints.map((p) =>
      p.symbol === firstShortlist.symbol ? { ...p, priceMicros: (stopLong + 10_000n).toString() } : p,
    ),
  }
  const longResult = await runCut(cut, feedFor(cut, longPassiveBreach))
  expect(longResult.decision.status).toBe('preflight')
  expect(longResult.decision.targetWeights).toEqual({})

  const shortCut = v48Cut(14, 1, -1)
  const shortOpen = openFor(shortCut)
  const shortFirst = prepare(shortCut).document.batch!.shortlist[0]!
  const stopShort = BigInt(shortFirst.stopPriceMicros)
  const shortPassiveBreach = {
    ...shortOpen,
    quotes: shortOpen.quotes.map((q) =>
      q.symbol === shortFirst.symbol
        ? {
            ...q,
            bid_price: Number(stopShort - 20_000n) / 1_000_000,
            ask_price: Number(stopShort + 10_000n) / 1_000_000,
          }
        : q,
    ),
    firstPrints: shortOpen.firstPrints.map((p) =>
      p.symbol === shortFirst.symbol ? { ...p, priceMicros: (stopShort - 10_000n).toString() } : p,
    ),
  }
  const shortResult = await runCut(shortCut, feedFor(shortCut, shortPassiveBreach))
  expect(shortResult.decision.status).toBe('preflight')
  expect(shortResult.decision.targetWeights).toEqual({})
})

test('open preflight tracks bid and ask depth separately for opposing legs on the same symbol', () => {
  const cut = v48Cut()
  const navCut = { ...cut, book: { ...cut.book, openingNavMicros: '200000000000' } }
  const preparedNav = prepare(navCut)
  const firstShortlist = preparedNav.document.batch!.shortlist[0]!
  const outage = { inference: null, unavailable: JevFailure.Timeout, status: null } as const
  const baseProposal = Result.getOrThrow(replayIntradayEntries(preparedNav.entries!, outage))
  const longEntry = baseProposal.entries.find((e) => e.decision.candidate.symbol === firstShortlist.symbol)!
  if (longEntry.decision.candidate.intentUnits !== 'signed_notional') throw new Error('Expected catchup candidate')
  const shortCandidate = {
    ...longEntry.decision.candidate,
    side: 'SHORT' as const,
    stopPriceMicros: longEntry.decision.candidate.targetPriceMicros,
    targetPriceMicros: longEntry.decision.candidate.stopPriceMicros,
  }
  const opposingProposal = {
    ...baseProposal,
    entries: [
      { decision: { ...longEntry.decision, candidate: shortCandidate }, weightBps: 500, qqqWeightBps: 0 },
      { ...longEntry, weightBps: 500, qqqWeightBps: 0 },
    ],
  }
  const changes = v48Rotation(preparedNav, opposingProposal)
  const acks = changes.map((c, i) => acknowledgment(c.expected, navCut.source.observedAt, { sequence: i + 2 }))
  const baseOpen = openFor(navCut)
  const exactDepthOpen = {
    ...baseOpen,
    quotes: baseOpen.quotes.map((q) =>
      q.symbol === firstShortlist.symbol
        ? { ...q, bid_price: 100.0, ask_price: 100.01, bid_size: 100, ask_size: 100 }
        : q,
    ),
    firstPrints: baseOpen.firstPrints.map((p) =>
      p.symbol === firstShortlist.symbol ? { ...p, priceMicros: '100005000' } : p,
    ),
  }
  const opposingAdmitted = Result.getOrThrow(
    completeV48Decision(
      preparedNav,
      {
        dispatchAt: navCut.source.observedAt,
        assessedAt: navCut.source.observedAt,
        finishedAt: navCut.source.observedAt,
        jev: outage,
        acknowledgments: acks,
        open: exactDepthOpen,
      },
      opposingProposal,
    ),
  )
  expect(opposingAdmitted.decision.status).toBe('admitted')
  const thinBidOpen = {
    ...exactDepthOpen,
    quotes: exactDepthOpen.quotes.map((q) => (q.symbol === firstShortlist.symbol ? { ...q, bid_size: 99 } : q)),
  }
  const thinBidResult = Result.getOrThrow(
    completeV48Decision(
      preparedNav,
      {
        dispatchAt: navCut.source.observedAt,
        assessedAt: navCut.source.observedAt,
        finishedAt: navCut.source.observedAt,
        jev: outage,
        acknowledgments: acks,
        open: thinBidOpen,
      },
      opposingProposal,
    ),
  )
  expect(thinBidResult.decision.status).toBe('preflight')
})

test('completeV48Decision rejects inverted inference clocks and mismatched jev receipts', () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const outage = { inference: null, unavailable: JevFailure.Timeout, status: null } as const
  const proposal = Result.getOrThrow(replayIntradayEntries(prepared.entries!, outage))
  const changes = v48Rotation(prepared, proposal)
  const t0 = cut.source.observedAt
  const acks = changes.map((c, i) => acknowledgment(c.expected, t0, { sequence: i + 2 }))
  const open = openFor(cut)

  const sampleInference = {
    requestHash: prepared.document.batch!.requestHash,
    responseHash: '0'.repeat(64),
    startedAt: stamp(t0, 0, 400),
    completedAt: stamp(t0, 0, 100),
    response: { model: protocol.model, answers: {}, usage: { input_tokens: 0, output_tokens: 0 } },
  }
  expect(v48InferenceInWindow(prepared, t0, stamp(t0, 0, 500), sampleInference)).toBe(false)

  expect(
    Result.isFailure(
      completeV48Decision(
        prepared,
        { dispatchAt: t0, assessedAt: t0, finishedAt: t0, jev: null, acknowledgments: acks, open },
        proposal,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      completeV48Decision(
        prepare(holdingCut()),
        {
          dispatchAt: holdingCut().source.observedAt,
          assessedAt: holdingCut().source.observedAt,
          finishedAt: holdingCut().source.observedAt,
          jev: outage,
          acknowledgments: [],
          open: null,
        },
        null,
      ),
    ),
  ).toBe(true)
})

test('completeV48Decision rejects duplicate firstPrints and invalid feed quotes even on expired or reconcile cuts', () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const outage = { inference: null, unavailable: JevFailure.Timeout, status: null } as const
  const proposal = Result.getOrThrow(replayIntradayEntries(prepared.entries!, outage))
  const changes = v48Rotation(prepared, proposal)
  const t0 = cut.source.observedAt
  const acks = changes.map((c, i) => acknowledgment(c.expected, t0, { sequence: i + 2 }))
  const open = openFor(cut)
  const duplicateOpen = { ...open, firstPrints: [...open.firstPrints, open.firstPrints[0]!] }
  const sipOpen = { ...open, quotes: open.quotes.map((q) => ({ ...q, feed: 'sip' as const })) }
  for (const badOpen of [duplicateOpen, sipOpen]) {
    expect(
      Result.isFailure(
        completeV48Decision(
          prepared,
          {
            dispatchAt: t0,
            assessedAt: t0,
            finishedAt: prepared.document.deadline,
            jev: outage,
            acknowledgments: acks,
            open: badOpen,
          },
          proposal,
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        completeV48Decision(
          prepared,
          {
            dispatchAt: t0,
            assessedAt: t0,
            finishedAt: t0,
            jev: outage,
            acknowledgments: acks,
            open: { ...badOpen, book: { ...badOpen.book, buyingPowerBps: 0 } },
          },
          proposal,
        ),
      ),
    ).toBe(true)
  }
})

test('runPreparedV48Cut fails closed before dispatch on noncausal clock', async () => {
  const cut = v48Cut()
  const preparedLater = prepare(cut, stamp(cut.source.observedAt, 0, 50))
  const noncausal = await Effect.runPromise(
    atCut(
      cut.source.observedAt,
      runPreparedV48Cut(preparedLater, { change: notCalled, readOpen: notCalled }, () => Effect.sync(notCalled)).pipe(
        Effect.provideService(JevClient, { evaluate: notCalled }),
        Effect.result,
      ),
    ),
  )
  expect(Result.isFailure(noncausal)).toBe(true)
})

test('runPreparedV48Cut advances acknowledgment window past recordInference latency', async () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  let changeCalls = 0
  const staleDuringPersist = await Effect.runPromise(
    atCut(
      cut.source.observedAt,
      runPreparedV48Cut(
        prepared,
        {
          change: (change) => {
            changeCalls++
            return Effect.succeed(
              acknowledgment(change.expected, stamp(cut.source.observedAt, 0, 100), { sequence: 2 }),
            )
          },
          readOpen: notCalled,
        },
        () => TestClock.adjust(500),
      ).pipe(Effect.provideService(JevClient, clientFor(cut))),
    ),
  )
  expect(changeCalls).toBe(1)
  expect(staleDuringPersist.decision.status).toBe('unacknowledged')
  expect(staleDuringPersist.decision.targetWeights).toEqual({})
  expect(
    Result.getOrThrow(
      replayV48ShadowDecision({
        ...staleDuringPersist,
        document: prepared.document,
        cutHash: prepared.cutHash,
        history: shadowHistory(),
      }),
    ),
  ).toEqual(staleDuringPersist.decision)
})

test('v48Reconciled rejects duplicate slots across held and working books', () => {
  const cut = holdingCut()
  const held = cut.book.held[0]!
  const working = [{ slot: held.slot, symbol: held.symbol, entryMinute: 15, weightBps: 500, hedgeWeightBps: 0 }]
  const book = {
    ...cut.book,
    working,
    expectedInventoryHash: v48InventoryHash({ held: cut.book.held, working }),
  }
  expect(v48Reconciled(book)).toBe(false)
})

test('manageV48Positions reconciles future working orders and noncausal held fills instead of admitting entries', () => {
  const entry = v48Cut()
  const futureWorking = [{ slot: 1, symbol: 'PLTR', entryMinute: 15, weightBps: 500, hedgeWeightBps: 0 }]
  const withFutureWorking = {
    ...entry,
    book: {
      ...entry.book,
      working: futureWorking,
      expectedInventoryHash: v48InventoryHash({ held: [], working: futureWorking }),
    },
  }
  const workingPrepared = prepare(withFutureWorking)
  expect(workingPrepared.document.status).toBe('manage')
  expect(workingPrepared.document.batch).toBeNull()
  expect(workingPrepared.document.management).toEqual([{ slot: 1, symbol: 'PLTR', action: 'reconcile' }])

  const tslaHeld = {
    session: entry.source.calendar.date,
    slot: 2,
    symbol: 'TSLA',
    side: 'LONG' as const,
    entryPriceMicros: '100000000',
    filledAt: stamp(entry.source.calendar.regularOpenAt, 15, 1),
    fullyFilled: true,
    exitPending: false,
    protection: { brokerOrderId: 'stop-1', clientOrderId: 'client-1', stopPriceMicros: '99710000', replaces: null },
    weightBps: 500,
    hedgeWeightBps: 0,
  }
  const withFutureHeld = {
    ...entry,
    book: {
      ...entry.book,
      held: [tslaHeld],
      expectedInventoryHash: v48InventoryHash({ held: [tslaHeld], working: [] }),
    },
  }
  const heldPrepared = prepare(withFutureHeld)
  expect(heldPrepared.document.status).toBe('manage')
  expect(heldPrepared.document.batch).toBeNull()
  expect(heldPrepared.document.management).toEqual([{ slot: 2, symbol: 'TSLA', action: 'reconcile' }])
})

test('manageV48Positions reconciles same-session exitPending without protection and flattens overnight holdings', () => {
  const cut = holdingCut()
  const held = cut.book.held[0]!
  const withHeld = (position: typeof held) =>
    prepare({
      ...cut,
      book: {
        ...cut.book,
        held: [position],
        expectedInventoryHash: v48InventoryHash({ held: [position], working: [] }),
      },
    }).document.management
  expect(withHeld({ ...held, exitPending: true, protection: null })).toEqual([
    { slot: held.slot, symbol: held.symbol, action: 'reconcile' },
  ])
  expect(withHeld({ ...held, session: '2026-11-26', exitPending: true, protection: null })).toEqual([
    { slot: held.slot, symbol: held.symbol, action: 'flatten', closeHedge: false },
  ])
})

test('manageV48Positions flattens on stop breach and BE30 retrace under wide or thin fresh quotes while stale or zero-size quotes reconcile', () => {
  const cut = holdingCut()
  const quote = cut.quotes[0]!
  const withQuote = (patch: Partial<typeof quote>, peak = 100.3) => {
    const base = holdingCut(16, peak)
    return prepare({ ...base, quotes: [{ ...base.quotes[0]!, ...patch }] }).document.management
  }
  // Wide spread (10 bps > 5 bps entry cap) and thin positive size (< 10) must not suppress stop flatten or BE30 retrace.
  expect(withQuote({ bid_price: 99.6, ask_price: 99.7 }, 100.1)).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  expect(withQuote({ bid_price: 99.6, ask_price: 99.62, bid_size: 5, ask_size: 5 }, 100.1)).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  expect(withQuote({ bid_price: 99.9, ask_price: 100.0 }, 100.35)).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  // Stale or zero-size quotes still fail closed to reconcile.
  expect(withQuote({ bid_price: 99.6, ask_price: 99.62, bid_size: 0 }, 100.1)).toEqual([
    { slot: 2, symbol: 'TSLA', action: 'reconcile' },
  ])
  expect(
    withQuote(
      {
        bid_price: 99.6,
        ask_price: 99.62,
        event_at: stamp(cut.source.observedAt, 0, -2_000),
        ingested_at: stamp(cut.source.observedAt, 0, -1_500),
      },
      100.1,
    ),
  ).toEqual([{ slot: 2, symbol: 'TSLA', action: 'reconcile' }])
})

test('manageV48Positions prioritizes live stop breach and replacement lineage over reduce_half and rejects duplicate slot replacements', () => {
  const cut = holdingCut()
  const held = cut.book.held[0]!
  const command = prepare(cut).document.management[0]!
  if (command.action !== 'replace') throw new Error('Expected BE30 replace')
  const confirmedProtection = {
    brokerOrderId: 'new-stop',
    replaces: command.brokerOrderId,
    clientOrderId: command.clientOrderId,
    stopPriceMicros: command.stopPriceMicros,
  }
  const confirmedBook = {
    ...cut.book,
    held: [{ ...held, protection: confirmedProtection }],
    expectedInventoryHash: v48InventoryHash({ held: [{ ...held, protection: confirmedProtection }], working: [] }),
  }
  expect(
    Result.isFailure(
      prepareV48Cut(
        { ...cut, book: confirmedBook },
        shadowHistory(),
        [command, { ...command, brokerOrderId: 'stop-2' }],
        cut.source.observedAt,
      ),
    ),
  ).toBe(true)

  // W8-2 position touching +2R (reduce_half) while live bid breaches active BE30 stop must flatten, not reduce_half.
  const openCut = v48Cut(6, 9)
  const openMs = Date.parse(openCut.source.calendar.regularOpenAt)
  const w82Candidate = {
    session: openCut.source.calendar.date,
    slot: 11,
    symbol: 'TSLA',
    sleeve: 'W8-2' as const,
    side: 'LONG' as const,
    decisionMinute: 5,
    entryMinute: 6,
    exitByMinute: 119,
    sessionFlatMinute: 205,
    entryPriceMicros: 100_000_000n,
    stopPriceMicros: 99_500_000n,
    targetPriceMicros: 102_000_000n,
    deterministicEdgeBps: 200,
    nativeWeight: 0.1,
    intentUnits: 'shares' as const,
    intent: 0.001,
    atrFraction: 0.025,
    qqqIntentShares: 0,
    expectedCatchupBps: null,
    openingDriveBps: 50,
    vwapExtensionBps: 20,
    relativeVolume: 2,
    leaders: ['QQQ', 'SMH', 'TLT'],
  }
  const oneBars = Array.from({ length: 7 }, (_, i) =>
    i === 6
      ? { open: 100, high: 101.1, low: 99.9, close: 100.1, vwap: 100.2, volume: 1000 }
      : { open: 100, high: 100.1, low: 99.9, close: 100, vwap: 100, volume: 1000 },
  )
  const tape = {
    session: openCut.source.calendar.date,
    minutes: 210 as const,
    previousClose: {},
    one: { TSLA: oneBars },
    core: {},
    sectors: {},
  }
  const w82Held = {
    session: openCut.source.calendar.date,
    slot: 11,
    symbol: 'TSLA',
    side: 'LONG' as const,
    entryPriceMicros: '100000000',
    filledAt: stamp(openCut.source.calendar.regularOpenAt, 6),
    fullyFilled: true,
    exitPending: false,
    protection: {
      brokerOrderId: 'stop-new',
      clientOrderId: 'client-be30',
      stopPriceMicros: '100000000',
      replaces: 'stop-orig',
    },
    weightBps: 500,
    hedgeWeightBps: 0,
  }
  const w82Book = {
    ...openCut.book,
    asOf: openCut.source.observedAt,
    held: [w82Held],
    expectedInventoryHash: v48InventoryHash({ held: [w82Held], working: [] }),
  }
  const baseQuote = openCut.quotes.find((q) => q.symbol === 'TSLA') ?? openCut.quotes[0]!
  const prior = [{ slot: 11, brokerOrderId: 'stop-orig', clientOrderId: 'client-be30', stopPriceMicros: '100000000' }]
  const breachedQuotes = new Map([['TSLA', { ...baseQuote, symbol: 'TSLA', bid_price: 99.9, ask_price: 99.92 }]])
  expect(
    manageV48Positions(
      w82Book,
      tape,
      [w82Candidate],
      breachedQuotes,
      openMs,
      6,
      openCut.source.observedAt,
      prior,
      true,
    ),
  ).toEqual([{ slot: 11, symbol: 'TSLA', action: 'flatten', closeHedge: false }])

  const healthyQuotes = new Map([['TSLA', { ...baseQuote, symbol: 'TSLA', bid_price: 101.0, ask_price: 101.02 }]])
  const unconfirmedBook = {
    ...w82Book,
    held: [
      {
        ...w82Held,
        protection: {
          brokerOrderId: 'stop-orig',
          clientOrderId: 'client-1',
          stopPriceMicros: '99500000',
          replaces: null,
        },
      },
    ],
  }
  expect(
    manageV48Positions(
      unconfirmedBook,
      tape,
      [w82Candidate],
      healthyQuotes,
      openMs,
      6,
      openCut.source.observedAt,
      prior,
      true,
    ),
  ).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reconcile' }])
  expect(
    manageV48Positions(
      w82Book,
      tape,
      [w82Candidate],
      healthyQuotes,
      openMs,
      6,
      openCut.source.observedAt,
      [prior[0]!, { ...prior[0]!, brokerOrderId: 'stop-2' }],
      true,
    ),
  ).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reconcile' }])
  expect(
    manageV48Positions(w82Book, tape, [w82Candidate], healthyQuotes, openMs, 6, openCut.source.observedAt, prior, true),
  ).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reduce_half' }])
})

test('manageV48Positions excludes pre-fill partial entry bars while keeping exact-at-open, post-fill, and SHORT/LONG boundaries', () => {
  const openCut = v48Cut(6, 9)
  const openAt = openCut.source.calendar.regularOpenAt
  const openMs = Date.parse(openAt)
  const flatBar = { open: 100, high: 100.1, low: 99.9, close: 100, vwap: 100, volume: 1000 }
  const baseQuote = openCut.quotes.find((q) => q.symbol === 'TSLA') ?? openCut.quotes[0]!
  const quoteMap = (symbol: string, bid: number, ask: number, observedAt: string) =>
    new Map([
      [
        symbol,
        {
          ...baseQuote,
          symbol,
          bid_price: bid,
          ask_price: ask,
          event_at: observedAt,
          ingested_at: observedAt,
        },
      ],
    ])
  const makeTape = (symbol: string, bars: readonly (typeof flatBar)[]) => ({
    session: openCut.source.calendar.date,
    minutes: 210 as const,
    previousClose: {},
    one: { [symbol]: bars },
    core: {},
    sectors: {},
  })

  // 1) W8-2 (LONG): entryMinute = 6, risk = 100 * 0.2 * 0.025 = 0.5 (+1R=100.5, +2R=101.0, +4R=102.0, stop=99.5).
  const w82Candidate = {
    session: openCut.source.calendar.date,
    slot: 11,
    symbol: 'TSLA',
    sleeve: 'W8-2' as const,
    side: 'LONG' as const,
    decisionMinute: 5,
    entryMinute: 6,
    exitByMinute: 119,
    sessionFlatMinute: 205,
    entryPriceMicros: 100_000_000n,
    stopPriceMicros: 99_500_000n,
    targetPriceMicros: 102_000_000n,
    deterministicEdgeBps: 200,
    nativeWeight: 0.1,
    intentUnits: 'shares' as const,
    intent: 0.001,
    atrFraction: 0.025,
    qqqIntentShares: 0,
    expectedCatchupBps: null,
    openingDriveBps: 50,
    vwapExtensionBps: 20,
    relativeVolume: 2,
    leaders: ['QQQ', 'SMH', 'TLT'],
  }
  const runW82 = (
    bars: readonly (typeof flatBar)[],
    throughMinute: number,
    fillOffsetMs: number,
    bid = 100.1,
    ask = 100.12,
  ) => {
    const observedAt = stamp(openAt, throughMinute + 1)
    const held = {
      session: openCut.source.calendar.date,
      slot: 11,
      symbol: 'TSLA',
      side: 'LONG' as const,
      entryPriceMicros: '100000000',
      filledAt: stamp(openAt, 6, fillOffsetMs),
      fullyFilled: true,
      exitPending: false,
      protection: {
        brokerOrderId: 'stop-w82',
        clientOrderId: 'client-w82',
        stopPriceMicros: '99500000',
        replaces: null,
      },
      weightBps: 500,
      hedgeWeightBps: 0,
    }
    const book = {
      ...openCut.book,
      asOf: observedAt,
      held: [held],
      expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }),
    }
    return manageV48Positions(
      book,
      makeTape('TSLA', bars),
      [w82Candidate],
      quoteMap('TSLA', bid, ask, observedAt),
      openMs,
      throughMinute,
      observedAt,
      [],
      true,
    )
  }

  // W8-2 +2R spike on bar 6: partial entry holds at minute 6 and still allows genuine post-fill reduce_half at minute 7.
  const prefix = Array.from({ length: 6 }, () => flatBar)
  const w82ScaleBars = [
    ...prefix,
    { open: 100, high: 101.1, low: 99.9, close: 100.1, vwap: 100.2, volume: 1000 },
    { open: 100.1, high: 101.1, low: 99.9, close: 100.2, vwap: 100.2, volume: 1000 },
  ]
  expect(runW82(w82ScaleBars, 6, 2)).toEqual([])
  expect(runW82(w82ScaleBars, 6, 0)).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reduce_half' }])
  expect(runW82(w82ScaleBars, 7, 2)).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reduce_half' }])

  // W8-2 +4R and stop breach on bar 6: partial entry ignores pre-fill bar extrema but live bid breach still flattens.
  const w82ExtremeBars = [...prefix, { open: 100, high: 102.2, low: 99.3, close: 100.1, vwap: 100.1, volume: 1000 }]
  expect(runW82(w82ExtremeBars, 6, 2)).toEqual([])
  expect(runW82(w82ExtremeBars, 6, 2, 99.4, 99.42)).toEqual([
    { slot: 11, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  expect(runW82(w82ExtremeBars, 6, 0)).toEqual([{ slot: 11, symbol: 'TSLA', action: 'flatten', closeHedge: false }])

  // W8-2 +1R trailing-stop arming on bar 6: partial entry does not arm trail; exact-at-open and post-fill bar 7 do.
  const w82TrailPreFillBars = [
    ...prefix,
    { open: 100, high: 100.9, low: 99.9, close: 100.6, vwap: 100.4, volume: 1000 },
    { open: 100.1, high: 100.2, low: 99.9, close: 100.1, vwap: 100.1, volume: 1000 },
  ]
  expect(runW82(w82TrailPreFillBars, 7, 2)).toEqual([])
  expect(runW82(w82TrailPreFillBars, 7, 0)).toEqual([
    { slot: 11, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])
  const w82TrailPostFillBars = [
    ...prefix,
    flatBar,
    { open: 100, high: 100.9, low: 99.9, close: 100.6, vwap: 100.4, volume: 1000 },
    { open: 100.1, high: 100.2, low: 99.9, close: 100.1, vwap: 100.1, volume: 1000 },
  ]
  expect(runW82(w82TrailPostFillBars, 8, 2)).toEqual([
    { slot: 11, symbol: 'TSLA', action: 'flatten', closeHedge: false },
  ])

  // 2) W9-1 (LONG hedged opening gap): atr = 0.025 (-0.2 ATR = -0.5% => 99.5, +0.3 ATR = +0.75% => 100.75).
  const w91Candidate = {
    ...w82Candidate,
    slot: 23,
    sleeve: 'W9-1' as const,
    exitByMinute: 60,
    targetPriceMicros: 100_750_000n,
    qqqIntentShares: -0.001,
    leaders: ['QQQ'],
  }
  const runW91 = (bars: readonly (typeof flatBar)[], throughMinute: number, fillOffsetMs: number) => {
    const observedAt = stamp(openAt, throughMinute + 1)
    const held = {
      session: openCut.source.calendar.date,
      slot: 23,
      symbol: 'TSLA',
      side: 'LONG' as const,
      entryPriceMicros: '100000000',
      filledAt: stamp(openAt, 6, fillOffsetMs),
      fullyFilled: true,
      exitPending: false,
      protection: {
        brokerOrderId: 'stop-w91',
        clientOrderId: 'client-w91',
        stopPriceMicros: '99500000',
        replaces: null,
      },
      weightBps: 500,
      hedgeWeightBps: 500,
    }
    const book = {
      ...openCut.book,
      asOf: observedAt,
      held: [held],
      expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }),
    }
    return manageV48Positions(
      book,
      makeTape('TSLA', bars),
      [w91Candidate],
      quoteMap('TSLA', 100.05, 100.07, observedAt),
      openMs,
      throughMinute,
      observedAt,
      [],
      true,
    )
  }

  // W9-1 -0.2 ATR flatten: excluded on partial bar 6, active on exact-at-open bar 6 and full post-fill bar 7.
  const w91StopBars = [
    ...prefix,
    { open: 100, high: 100.1, low: 99.4, close: 99.4, vwap: 99.8, volume: 1000 },
    { open: 99.6, high: 99.8, low: 99.4, close: 99.4, vwap: 99.6, volume: 1000 },
  ]
  expect(runW91(w91StopBars, 6, 2)).toEqual([])
  expect(runW91(w91StopBars, 6, 0)).toEqual([{ slot: 23, symbol: 'TSLA', action: 'flatten', closeHedge: true }])
  expect(runW91(w91StopBars, 7, 2)).toEqual([{ slot: 23, symbol: 'TSLA', action: 'flatten', closeHedge: true }])

  // W9-1 peak giveback (peak >= 0.3 ATR then close <= 0.5 * peak): excluded when peak occurred only on partial bar 6.
  const w91GivebackBars = [
    ...prefix,
    { open: 100, high: 101.0, low: 100.0, close: 101.0, vwap: 100.5, volume: 1000 },
    { open: 100.1, high: 100.2, low: 100.0, close: 100.15, vwap: 100.1, volume: 1000 },
  ]
  expect(runW91(w91GivebackBars, 7, 2)).toEqual([])
  expect(runW91(w91GivebackBars, 7, 0)).toEqual([{ slot: 23, symbol: 'TSLA', action: 'flatten', closeHedge: true }])

  // W9-1 two-bar below-VWAP streak: partial bar 6 does not start the streak; bars 7 and 8 post-fill do.
  const w91VwapBars = [
    ...prefix,
    { open: 100, high: 100.0, low: 99.8, close: 99.8, vwap: 100.0, volume: 1000 },
    { open: 99.9, high: 100.0, low: 99.8, close: 99.8, vwap: 100.0, volume: 1000 },
    { open: 99.9, high: 100.0, low: 99.8, close: 99.8, vwap: 100.0, volume: 1000 },
  ]
  expect(runW91(w91VwapBars, 7, 2)).toEqual([])
  expect(runW91(w91VwapBars, 7, 0)).toEqual([{ slot: 23, symbol: 'TSLA', action: 'flatten', closeHedge: true }])
  expect(runW91(w91VwapBars, 8, 2)).toEqual([{ slot: 23, symbol: 'TSLA', action: 'flatten', closeHedge: true }])

  // 3) SHORT catch-up (W81-01): shared firstPostFillMinute keeps BE30 causal on SHORT partial vs exact-at-open fills.
  const shortCandidate = {
    session: openCut.source.calendar.date,
    slot: 2,
    symbol: 'TSLA',
    sleeve: 'W81-01' as const,
    side: 'SHORT' as const,
    decisionMinute: 14,
    entryMinute: 15,
    exitByMinute: 75,
    sessionFlatMinute: 205,
    entryPriceMicros: 100_000_000n,
    stopPriceMicros: 100_500_000n,
    targetPriceMicros: 99_000_000n,
    deterministicEdgeBps: 100,
    nativeWeight: 0.1,
    intentUnits: 'signed_notional' as const,
    intent: -0.1,
    qqqIntentShares: 0 as const,
    expectedCatchupBps: 100,
    openingDriveBps: null,
    vwapExtensionBps: -10,
    relativeVolume: 1.5,
    leaders: ['QQQ', 'SMH', 'TLT'],
  }
  const shortBars = [
    ...Array.from({ length: 15 }, () => flatBar),
    { open: 100, high: 100.1, low: 99.6, close: 99.9, vwap: 99.85, volume: 1000 },
    { open: 99.9, high: 100.0, low: 99.6, close: 99.9, vwap: 99.85, volume: 1000 },
  ]
  const runShort = (throughMinute: number, fillOffsetMs: number, bid = 99.88, ask = 99.9) => {
    const observedAt = stamp(openAt, throughMinute + 1)
    const held = {
      session: openCut.source.calendar.date,
      slot: 2,
      symbol: 'TSLA',
      side: 'SHORT' as const,
      entryPriceMicros: '100000000',
      filledAt: stamp(openAt, 15, fillOffsetMs),
      fullyFilled: true,
      exitPending: false,
      protection: {
        brokerOrderId: 'stop-short',
        clientOrderId: 'client-short',
        stopPriceMicros: '100500000',
        replaces: null,
      },
      weightBps: 500,
      hedgeWeightBps: 0,
    }
    const book = {
      ...openCut.book,
      asOf: observedAt,
      held: [held],
      expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }),
    }
    return manageV48Positions(
      book,
      makeTape('TSLA', shortBars),
      [shortCandidate],
      quoteMap('TSLA', bid, ask, observedAt),
      openMs,
      throughMinute,
      observedAt,
      [],
      true,
    )
  }
  expect(runShort(15, 2)).toEqual([])
  expect(runShort(15, 0)).toMatchObject([{ slot: 2, symbol: 'TSLA', action: 'replace', stopPriceMicros: '100000000' }])
  expect(runShort(15, 2, 100.53, 100.55)).toEqual([{ slot: 2, symbol: 'TSLA', action: 'flatten', closeHedge: false }])
  expect(runShort(16, 2)).toMatchObject([{ slot: 2, symbol: 'TSLA', action: 'replace', stopPriceMicros: '100000000' }])
})

test('manageV48Positions retains W8-2 reduce_half across stale-quote and reconciliation delays until scaledOut is confirmed', () => {
  const openCut = v48Cut(7, 9)
  const openAt = openCut.source.calendar.regularOpenAt
  const openMs = Date.parse(openAt)
  const flatBar = { open: 100, high: 100.1, low: 99.9, close: 100, vwap: 100, volume: 1000 }
  const w82Candidate = {
    session: openCut.source.calendar.date,
    slot: 11,
    symbol: 'TSLA',
    sleeve: 'W8-2' as const,
    side: 'LONG' as const,
    decisionMinute: 5,
    entryMinute: 6,
    exitByMinute: 119,
    sessionFlatMinute: 205,
    entryPriceMicros: 100_000_000n,
    stopPriceMicros: 99_500_000n,
    targetPriceMicros: 102_000_000n,
    deterministicEdgeBps: 200,
    nativeWeight: 0.1,
    intentUnits: 'shares' as const,
    intent: 0.001,
    atrFraction: 0.025,
    qqqIntentShares: 0,
    expectedCatchupBps: null,
    openingDriveBps: 50,
    vwapExtensionBps: 20,
    relativeVolume: 2,
    leaders: ['QQQ', 'SMH', 'TLT'],
  }
  const bars = [
    ...Array.from({ length: 6 }, () => flatBar),
    // Minute 6 hits +2R (101.1 >= 101.0) without arming a stop breach; minute 7 stays quiet above stop.
    { open: 100, high: 101.1, low: 99.9, close: 100.4, vwap: 100.2, volume: 1000 },
    { open: 100.4, high: 100.5, low: 100.2, close: 100.4, vwap: 100.3, volume: 1000 },
  ]
  const tape = {
    session: openCut.source.calendar.date,
    minutes: 210 as const,
    previousClose: {},
    one: { TSLA: bars },
    core: {},
    sectors: {},
  }
  const baseQuote = openCut.quotes.find((q) => q.symbol === 'TSLA') ?? openCut.quotes[0]!
  const prior = [{ slot: 11, brokerOrderId: 'stop-orig', clientOrderId: 'client-be30', stopPriceMicros: '100000000' }]
  const runAt = (
    throughMinute: number,
    options: {
      readonly reconciled?: boolean
      readonly staleQuote?: boolean
      readonly exitPending?: boolean
      readonly scaledOut?: boolean
      readonly withConfirmedBe30?: boolean
    } = {},
  ) => {
    const observedAt = stamp(openAt, throughMinute + 1)
    const held = {
      session: openCut.source.calendar.date,
      slot: 11,
      symbol: 'TSLA',
      side: 'LONG' as const,
      entryPriceMicros: '100000000',
      filledAt: stamp(openAt, 6),
      fullyFilled: true,
      exitPending: options.exitPending ?? false,
      ...(options.scaledOut === undefined ? {} : { scaledOut: options.scaledOut }),
      protection: options.withConfirmedBe30
        ? {
            brokerOrderId: 'stop-new',
            clientOrderId: 'client-be30',
            stopPriceMicros: '100000000',
            replaces: 'stop-orig',
          }
        : {
            brokerOrderId: 'stop-orig',
            clientOrderId: 'client-1',
            stopPriceMicros: '99500000',
            replaces: null,
          },
      weightBps: 500,
      hedgeWeightBps: 0,
    }
    const book = Schema.decodeUnknownSync(V48BookSchema)({
      ...openCut.book,
      asOf: observedAt,
      held: [held],
      expectedInventoryHash: v48InventoryHash({ held: [held], working: [] }),
    })
    const quoteTime = options.staleQuote ? stamp(observedAt, 0, -2_000) : observedAt
    const quotes = new Map([
      [
        'TSLA',
        {
          ...baseQuote,
          symbol: 'TSLA',
          bid_price: 100.4,
          ask_price: 100.42,
          event_at: quoteTime,
          ingested_at: quoteTime,
        },
      ],
    ])
    return manageV48Positions(
      book,
      tape,
      [w82Candidate],
      quotes,
      openMs,
      throughMinute,
      observedAt,
      options.withConfirmedBe30 ? prior : [],
      options.reconciled ?? true,
    )
  }

  // Trigger minute blocked by stale quote or unreconciled book reconciles without dropping the scale-out intent.
  expect(runAt(6, { staleQuote: true })).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reconcile' }])
  expect(runAt(6, { reconciled: false })).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reconcile' }])
  // On the following cut with fresh quote and reconciled book, unconfirmed scale-out still emits reduce_half.
  expect(runAt(7)).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reduce_half' }])
  expect(runAt(7, { scaledOut: false })).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reduce_half' }])
  // In-flight scale-out reconciles; once broker confirms scaledOut=true, no duplicate reduce_half is emitted.
  expect(runAt(7, { exitPending: true })).toEqual([{ slot: 11, symbol: 'TSLA', action: 'reconcile' }])
  expect(runAt(7, { scaledOut: true, withConfirmedBe30: true })).toEqual([])
})

test('prepareV48Cut decouples held-position management from missing reference liquidation prints', () => {
  const baseCut = v48Cut(60)
  const history = shadowHistory()
  const missingQqq60 = {
    ...baseCut.source,
    one: {
      ...baseCut.source.one,
      QQQ: baseCut.source.one['QQQ']!.map((b, i) => (i === 60 ? null : b)),
    },
  }
  const tape = v48Tape(missingQqq60, 60)
  const prior = v48Priors(history, missingQqq60)
  // Pure historical replay still fails closed on unfillable reference hard-flat liquidation.
  expect(() => replayIntradayCore(tape, prior.tapes, 60)).toThrow('Unfilled opening liquidation at hard flat')

  const relaxed = replayIntradayCore(tape, prior.tapes, 60, { requireReferenceLiquidation: false })
  const w91 = relaxed.attempts.find((o) => o.candidate.sleeve === 'W9-1' && o.candidate.qqqIntentShares !== 0)
  const catchup = relaxed.attempts.find((o) => o.candidate.sleeve === 'W81-01')
  expect(w91).toBeDefined()
  expect(catchup).toBeDefined()

  // Held hedged W9-1 at minute 60 still gets flatten (closeHedge: true) despite missing QQQ minute-60 bar.
  const w91Held = {
    session: baseCut.source.calendar.date,
    slot: w91!.candidate.slot,
    symbol: w91!.candidate.symbol,
    side: w91!.candidate.side,
    entryPriceMicros: w91!.candidate.entryPriceMicros.toString(),
    filledAt: stamp(baseCut.source.calendar.regularOpenAt, w91!.candidate.entryMinute),
    fullyFilled: true,
    exitPending: false,
    protection: {
      brokerOrderId: 'stop-w91-60',
      clientOrderId: 'client-w91-60',
      stopPriceMicros: w91!.candidate.stopPriceMicros.toString(),
      replaces: null,
    },
    weightBps: 500,
    hedgeWeightBps: 500,
  }
  const w91Prepared = prepare({
    ...baseCut,
    source: missingQqq60,
    book: {
      ...baseCut.book,
      held: [w91Held],
      expectedInventoryHash: v48InventoryHash({ held: [w91Held], working: [] }),
    },
  })
  expect(w91Prepared.document.status).toBe('manage')
  expect(w91Prepared.document.management).toEqual([
    { slot: w91Held.slot, symbol: w91Held.symbol, action: 'flatten', closeHedge: true },
  ])

  // An unrelated held catch-up position still receives live-stop management at minute 60.
  const catchupHeld = {
    session: baseCut.source.calendar.date,
    slot: catchup!.candidate.slot,
    symbol: catchup!.candidate.symbol,
    side: catchup!.candidate.side,
    entryPriceMicros: catchup!.candidate.entryPriceMicros.toString(),
    filledAt: stamp(baseCut.source.calendar.regularOpenAt, catchup!.candidate.entryMinute),
    fullyFilled: true,
    exitPending: false,
    protection: {
      brokerOrderId: 'stop-c60',
      clientOrderId: 'client-c60',
      stopPriceMicros: catchup!.candidate.stopPriceMicros.toString(),
      replaces: null,
    },
    weightBps: 500,
    hedgeWeightBps: 0,
  }
  const baseQuote = baseCut.quotes[0]!
  const breachedCents = Math.floor(Number(catchup!.candidate.stopPriceMicros) / 10_000) - 10
  const unrelatedPrepared = prepare({
    ...baseCut,
    source: missingQqq60,
    quotes: [
      ...baseCut.quotes.filter((q) => q.symbol !== catchupHeld.symbol),
      {
        ...baseQuote,
        symbol: catchupHeld.symbol,
        bid_price: breachedCents / 100,
        ask_price: (breachedCents + 2) / 100,
        event_at: baseCut.source.observedAt,
        ingested_at: baseCut.source.observedAt,
      },
    ],
    book: {
      ...baseCut.book,
      held: [catchupHeld],
      expectedInventoryHash: v48InventoryHash({ held: [catchupHeld], working: [] }),
    },
  })
  expect(unrelatedPrepared.document.status).toBe('manage')
  expect(unrelatedPrepared.document.management).toEqual([
    { slot: catchupHeld.slot, symbol: catchupHeld.symbol, action: 'flatten', closeHedge: false },
  ])
})

test('evidenced same-connection consecutive watch rotations preserve uninterrupted leader eligibility without retroactive credit', async () => {
  const withWatchRotation = (cut: ReturnType<typeof v48Cut>) => {
    const openAt = cut.source.calendar.regularOpenAt
    const baseRoster = [...initialNames.slice(0, 9), 'SPY']
    const released = baseRoster.filter((s) => s !== 'PLTR')
    const rotated = [...released, 'AMD']
    const step0 = acknowledgment(baseRoster, openAt, { connectionId: 'iex-conn-1', sequence: 1, requestedAt: openAt })
    const step1 = acknowledgment(released, stamp(openAt, 1, 80), {
      connectionId: 'iex-conn-1',
      sequence: 2,
      requestedAt: stamp(openAt, 1, 50),
    })
    const step2 = acknowledgment(rotated, stamp(openAt, 1, 100), {
      connectionId: 'iex-conn-1',
      sequence: 3,
      requestedAt: stamp(openAt, 1, 80),
    })
    return {
      ...cut,
      subscriptions: cut.subscriptions.map((_, i) => (i === 0 ? [step0] : i === 1 ? [step1, step2] : [step2])),
    }
  }

  // Minimal SPY + QQQ continuity check: SPY and leaders stay covered at minute 1, while PLTR (released) and AMD (added) do not.
  const openingGap = withWatchRotation(v48Cut(1, 9))
  const openingBreakout = withWatchRotation(v48Cut(5, 9))
  const catchup = withWatchRotation(v48Cut(14))
  const sessionOpen = Date.parse(catchup.source.calendar.sessionOpenAt)
  const regularOpen = Date.parse(catchup.source.calendar.regularOpenAt)
  const coverage = v48Coverage(catchup.subscriptions, sessionOpen, regularOpen, 14)
  expect(coverage.streams[1]?.symbols).toContain('SPY')
  expect(coverage.streams[1]?.symbols).toContain('QQQ')
  expect(coverage.streams[1]?.symbols).toContain('SMH')
  expect(coverage.streams[1]?.symbols).toContain('TLT')
  expect(coverage.streams[1]?.symbols).toContain('NVDA')
  expect(coverage.streams[1]?.symbols).toContain('XBI')
  expect(coverage.streams[1]?.symbols).not.toContain('PLTR')
  expect(coverage.streams[1]?.symbols).not.toContain('AMD')
  // Active execution roster at minute 1 is distinct from continuous lookback coverage and includes newly added AMD.
  expect(v48Coverage(openingGap.subscriptions, sessionOpen, regularOpen, 1).active?.bars).toContain('AMD')
  // Newly added AMD earns full-minute coverage only starting at minute 2 (no retroactive credit for minute 1).
  expect(coverage.streams[2]?.symbols).toContain('AMD')

  // All sleeves (W9-1 at m=1, W8-2 at m=5, W81-01/W92-06 at m=14) remain eligible and replay bit-for-bit after a +100ms rotation.
  for (const rotatedCut of [openingGap, openingBreakout, catchup]) {
    const { document, cutHash } = prepare(rotatedCut)
    expect(document.status).toBe('ready')
    expect(document.batch!.shortlist.length).toBeGreaterThan(0)
    const result = await runCut(rotatedCut)
    expect(result.decision.status).toBe('admitted')
    expect(result.decision.outcome.acknowledgments.map((ack) => [ack.connectionId, ack.sequence])).toEqual(
      result.decision.changes.map((_, i) => ['iex-conn-1', i + 4]),
    )
    expect(
      Result.getOrThrow(replayV48ShadowDecision({ ...result, document, cutHash, history: shadowHistory() })),
    ).toEqual(result.decision)
  }

  // Legacy flat acknowledgments lacking connection/sequence/request evidence fail schema decode (no silent reinterpretation).
  const legacyCut = {
    ...v48Cut(1, 9),
    subscriptions: [
      {
        feed: 'iex',
        acknowledgedAt: openingGap.source.calendar.regularOpenAt,
        bars: initialNames,
        quotes: initialNames,
        trades: initialNames,
      },
      {
        feed: 'iex',
        acknowledgedAt: stamp(openingGap.source.calendar.regularOpenAt, 1, 100),
        bars: initialNames,
        quotes: initialNames,
        trades: initialNames,
      },
    ],
  }
  expect(Result.isFailure(decodeV48Cut(legacyCut))).toBe(true)
})

test('reconnects, intermediate leader drops, sequence gaps, partial channels, and invalid rotation clocks fail closed', async () => {
  const cut = v48Cut(14)
  const openAt = cut.source.calendar.regularOpenAt
  const sessionOpen = Date.parse(cut.source.calendar.sessionOpenAt)
  const regularOpen = Date.parse(openAt)
  const baseAck = acknowledgment(initialNames, openAt, { connectionId: 'iex-conn-1', sequence: 1, requestedAt: openAt })

  // 1) Mid-minute reconnect on a new connectionId blocks full-minute coverage even when the roster is identical.
  const reconnected = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-2',
    sequence: 1,
    requestedAt: stamp(openAt, 1, 50),
  })
  const reconnectSubs = cut.subscriptions.map((_, i) => (i === 0 ? [baseAck] : [reconnected]))
  const reconnectCov = v48Coverage(reconnectSubs, sessionOpen, regularOpen, 14)
  expect(reconnectCov.streams[1]).toBeNull()
  expect(reconnectCov.active).toEqual(reconnected)
  expect(prepare({ ...cut, subscriptions: reconnectSubs }).document.batch).toBeNull()

  // 2) Intermediate release and re-add of NVDA on the same connection excludes NVDA from minute 1 (blocking semis, keeping rates/biotech).
  const withoutNvda = initialNames.filter((s) => s !== 'NVDA')
  const dropNvda = acknowledgment(withoutNvda, stamp(openAt, 1, 80), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1, 50),
  })
  const readdNvda = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 3,
    requestedAt: stamp(openAt, 1, 80),
  })
  const nvdaFlapSubs = cut.subscriptions.map((_, i) =>
    i === 0 ? [baseAck] : i === 1 ? [dropNvda, readdNvda] : [readdNvda],
  )
  const nvdaFlapCov = v48Coverage(nvdaFlapSubs, sessionOpen, regularOpen, 14)
  expect(nvdaFlapCov.streams[1]?.symbols).not.toContain('NVDA')
  expect(nvdaFlapCov.streams[1]?.symbols).toContain('QQQ')
  expect(nvdaFlapCov.streams[1]?.symbols).toContain('XBI')
  expect(nvdaFlapCov.active?.bars).toContain('NVDA')
  const nvdaShortlist = prepare({ ...cut, subscriptions: nvdaFlapSubs }).document.batch!.shortlist.map((c) => c.symbol)
  expect(nvdaShortlist).not.toContain('AMD')
  expect(nvdaShortlist).not.toContain('LRCX')
  expect(nvdaShortlist).toContain('TSLA')
  expect(nvdaShortlist).toContain('VRTX')

  // 3) Intermediate release and re-add of benchmark QQQ nulls minute 1 coverage completely.
  const withoutQqq = initialNames.filter((s) => s !== 'QQQ')
  const dropQqq = acknowledgment(withoutQqq, stamp(openAt, 1, 80), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1, 50),
  })
  const readdQqq = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 3,
    requestedAt: stamp(openAt, 1, 80),
  })
  const qqqFlapSubs = cut.subscriptions.map((_, i) =>
    i === 0 ? [baseAck] : i === 1 ? [dropQqq, readdQqq] : [readdQqq],
  )
  expect(v48Coverage(qqqFlapSubs, sessionOpen, regularOpen, 14).streams[1]).toBeNull()
  expect(prepare({ ...cut, subscriptions: qqqFlapSubs }).document.batch).toBeNull()

  // 4) Newly added leader XBI at minute 1 +100ms does not receive retroactive full-minute credit (blocks biotech VRTX).
  const withoutXbi = initialNames.filter((s) => s !== 'XBI')
  const baseNoXbi = acknowledgment(withoutXbi, openAt, { connectionId: 'iex-conn-1', sequence: 1, requestedAt: openAt })
  const addXbi = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1, 50),
  })
  const addXbiSubs = cut.subscriptions.map((_, i) => (i === 0 ? [baseNoXbi] : [addXbi]))
  expect(v48Coverage(addXbiSubs, sessionOpen, regularOpen, 14).streams[1]?.symbols).not.toContain('XBI')
  expect(prepare({ ...cut, subscriptions: addXbiSubs }).document.batch!.shortlist.map((c) => c.symbol)).not.toContain(
    'VRTX',
  )

  // 5) Null gap followed by mid-minute same-connection recovery never bridges coverage across the gap.
  const postGapMid = acknowledgment(initialNames, stamp(openAt, 2, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 2, 50),
  })
  const postGapSubs = cut.subscriptions.map((_, i) => (i === 0 ? [baseAck] : i === 1 ? null : [postGapMid]))
  const postGapCov = v48Coverage(postGapSubs, sessionOpen, regularOpen, 14)
  expect(postGapCov.streams[1]).toBeNull()
  expect(postGapCov.streams[2]).toBeNull()
  expect(postGapCov.streams[3]?.symbols).toContain('QQQ')
  expect(postGapCov.active).toEqual(postGapMid)

  // 6) Sequence gap, replayed sequence, connection reuse, pre-boundary/pipelined/inverted clocks, and partial channel drops throw.
  const seqGap = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 3,
    requestedAt: stamp(openAt, 1, 50),
  })
  const replayedSeq = acknowledgment(withoutNvda, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 1,
    requestedAt: stamp(openAt, 1, 50),
  })
  const reusedConn = acknowledgment(initialNames, stamp(openAt, 2, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 2, 50),
  })
  const preBoundaryReq = acknowledgment(withoutNvda, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 0, 59_999),
  })
  const invertedClock = acknowledgment(withoutNvda, stamp(openAt, 1, 50), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1, 100),
  })
  const pipelinedStep2 = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 3,
    requestedAt: stamp(openAt, 1, 79),
  })
  const partialChannelStep1 = { ...dropNvda, bars: initialNames }
  const singleStepSwapBase = acknowledgment(['QQQ', 'SMH', 'TLT', 'META'], openAt, {
    connectionId: 'iex-conn-1',
    sequence: 1,
    requestedAt: openAt,
  })
  const singleStepSwap = acknowledgment(['QQQ', 'SMH', 'TLT', 'AMD'], stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1),
  })
  const singleStepSwapAtStart = acknowledgment(['QQQ', 'SMH', 'TLT', 'AMD'], stamp(openAt, 1), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1),
  })
  const postGapSingleStepSwap = acknowledgment(['QQQ', 'SMH', 'TLT', 'AMD'], stamp(openAt, 2, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 2),
  })
  for (const badPath of [
    [[baseAck], [seqGap]],
    [[baseAck], [replayedSeq]],
    [[baseAck], [reconnected], [reusedConn]],
    [[baseAck], [preBoundaryReq]],
    [[baseAck], [invertedClock]],
    [[baseAck], [dropNvda, pipelinedStep2]],
    [[baseAck], [partialChannelStep1, readdNvda]],
    [[singleStepSwapBase], [singleStepSwap]],
    [[singleStepSwapBase], [singleStepSwapAtStart]],
    [[singleStepSwapBase], null, [postGapSingleStepSwap]],
    [[baseAck], []],
  ]) {
    expect(() => v48Coverage(badPath, sessionOpen, regularOpen, badPath.length - 1)).toThrow('Unconfirmed IEX coverage')
  }

  // Valid two-step release-then-add, identical-roster heartbeat, and fresh reconnect on a new connection remain valid.
  const releaseMeta = acknowledgment(['QQQ', 'SMH', 'TLT'], stamp(openAt, 1, 50), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1),
  })
  const addAmd = acknowledgment(['QQQ', 'SMH', 'TLT', 'AMD'], stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 3,
    requestedAt: stamp(openAt, 1, 50),
  })
  const validSwapCov = v48Coverage([[singleStepSwapBase], [releaseMeta, addAmd]], sessionOpen, regularOpen, 1)
  expect(validSwapCov.streams[1]?.symbols).toEqual(['QQQ', 'SMH', 'TLT'])
  expect(validSwapCov.active?.bars).toEqual(['QQQ', 'SMH', 'TLT', 'AMD'])
  const identicalHeartbeat = acknowledgment(initialNames, stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-1',
    sequence: 2,
    requestedAt: stamp(openAt, 1, 50),
  })
  expect(v48Coverage([[baseAck], [identicalHeartbeat]], sessionOpen, regularOpen, 1).streams[1]?.symbols).toEqual(
    initialNames,
  )
  const freshReconnectSwap = acknowledgment(['QQQ', 'SMH', 'TLT', 'AMD'], stamp(openAt, 1, 100), {
    connectionId: 'iex-conn-2',
    sequence: 1,
    requestedAt: stamp(openAt, 1, 50),
  })
  const freshReconnectCov = v48Coverage([[singleStepSwapBase], [freshReconnectSwap]], sessionOpen, regularOpen, 1)
  expect(freshReconnectCov.streams[1]).toBeNull()
  expect(freshReconnectCov.active).toEqual(freshReconnectSwap)

  // Direct v48Acknowledged rejects simultaneous add+remove or mismatched action deltas.
  const syntheticSwapChange = {
    action: 'subscribe' as const,
    bars: ['AMD'],
    quotes: ['AMD'],
    trades: ['AMD'],
    expected: ['QQQ', 'SMH', 'TLT', 'AMD'],
  }
  expect(
    v48Acknowledged(
      syntheticSwapChange,
      singleStepSwap,
      Date.parse(stamp(openAt, 1)),
      Date.parse(stamp(openAt, 2)),
      singleStepSwapBase,
    ),
  ).toBe(false)
  const [releaseChange, addChange] = v48StreamChanges(
    ['QQQ', 'SMH', 'TLT', 'META'],
    ['QQQ', 'SMH', 'TLT', 'AMD'],
    1,
    [],
    [],
  )
  expect(
    v48Acknowledged(
      releaseChange!,
      addAmd,
      Date.parse(stamp(openAt, 1)),
      Date.parse(stamp(openAt, 2)),
      singleStepSwapBase,
    ),
  ).toBe(false)
  expect(
    v48Acknowledged(
      addChange!,
      releaseMeta,
      Date.parse(stamp(openAt, 1)),
      Date.parse(stamp(openAt, 2)),
      singleStepSwapBase,
    ),
  ).toBe(false)

  // 7) Request/acknowledgement boundary in runPreparedV48Cut: reconnect, sequence gap, pipelining, future request, or missing proof fail closed.
  const prepared = prepare(cut)
  const t0 = cut.source.observedAt
  for (const badFeed of [
    // Reconnect on unsubscribe step
    () => ({
      change: ({ expected }: { readonly expected: readonly string[] }) =>
        Effect.succeed(acknowledgment(expected, t0, { connectionId: 'iex-conn-2', sequence: 1 })),
      readOpen: notCalled,
    }),
    // Sequence gap on unsubscribe step (1 -> 3)
    () => ({
      change: ({ expected }: { readonly expected: readonly string[] }) =>
        Effect.succeed(acknowledgment(expected, t0, { connectionId: 'iex-conn-1', sequence: 3 })),
      readOpen: notCalled,
    }),
    // Pipelined subscribe requested before unsubscribe acknowledged
    () => {
      let step = 0
      return {
        change: ({ expected }: { readonly expected: readonly string[] }) => {
          step++
          return step === 1
            ? TestClock.adjust(100).pipe(
                Effect.as(
                  acknowledgment(expected, stamp(t0, 0, 80), {
                    connectionId: 'iex-conn-1',
                    sequence: 2,
                    requestedAt: stamp(t0, 0, 10),
                  }),
                ),
              )
            : Effect.succeed(
                acknowledgment(expected, stamp(t0, 0, 90), {
                  connectionId: 'iex-conn-1',
                  sequence: 3,
                  requestedAt: stamp(t0, 0, 79),
                }),
              )
        },
        readOpen: notCalled,
      }
    },
  ]) {
    const res = await Effect.runPromise(
      atCut(
        t0,
        runPreparedV48Cut(prepared, badFeed(), () => Effect.void).pipe(
          Effect.provideService(JevClient, clientFor(cut)),
        ),
      ),
    )
    expect(res.decision.status).toBe('unacknowledged')
    expect(res.decision.targetWeights).toEqual({})
    expect(
      Result.getOrThrow(
        replayV48ShadowDecision({
          ...res,
          document: prepared.document,
          cutHash: prepared.cutHash,
          history: shadowHistory(),
        }),
      ),
    ).toEqual(res.decision)
  }

  // Producer omitting connection/sequence/request proof or sending future requestedAt fails hard without inventing evidence.
  for (const invalidAck of [
    { feed: 'iex', acknowledgedAt: t0, bars: initialNames, quotes: initialNames, trades: initialNames },
    acknowledgment(initialNames, stamp(t0, 0, 5), {
      connectionId: 'iex-conn-1',
      sequence: 2,
      requestedAt: stamp(t0, 0, 5),
    }),
  ]) {
    const failed = await Effect.runPromise(
      atCut(
        t0,
        runPreparedV48Cut(
          prepared,
          { change: () => Effect.succeed(invalidAck), readOpen: notCalled },
          () => Effect.void,
        ).pipe(Effect.provideService(JevClient, clientFor(cut)), Effect.result),
      ),
    )
    expect(Result.isFailure(failed)).toBe(true)
  }
})
