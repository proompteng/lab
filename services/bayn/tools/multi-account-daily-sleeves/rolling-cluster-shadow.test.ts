import type { ObjectContext } from '@restatedev/restate-sdk'
import { expect, test } from 'bun:test'
import { ConfigProvider, Effect, Result } from 'effect'
import { HttpClient } from 'effect/http'

import { OrderSide, OrderStatus, OrderType, TerminalOutcome } from '@/src/execution/contracts'
import {
  decodeAuditInput,
  type AuditFill,
  type AuditOrder,
  type AuditSession,
} from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms, morningV59 } from '@/tools/reports/scorecard/jev-cohort'
import { GainQuoteError } from './gain-quotes'
import { measureExitTiming, measurePositionGains } from './position-gains'
import { scorePaperDay } from './paper-results'
import { makeBaynDailySleevesHandlers } from './restate-daily-sleeves'
import { measureRollingClusterShadow } from './rolling-cluster-shadow'

const date = '2026-12-14'
const at = (minute: number) => new Date(Date.parse(date + 'T14:30:00Z') + minute * 60_000).toISOString()
const { Buy, Sell } = OrderSide
const strategyProtocol = jevPrograms.JEV_V59.strategyProtocol
const overnightCash = { cashMicros: '99999740000', reconciledAt: '2026-12-15T10:20:00.000Z' }

const fixture = (scenario: 'empty' | 'index-first' | 'semi-first' | 'opening-fill' = 'semi-first') => {
  const empty = scenario === 'empty'
  // Deliberately out of order. The opening leg doesn't consume the first semiconductor slot.
  const plans = [
    ['a', 'SMH', Sell, 47, 'P2_MID_SEMI', TerminalOutcome.Filled],
    scenario === 'opening-fill'
      ? (['b', 'QQQ', Buy, 30, 'F3_W1B_ETF', TerminalOutcome.Filled] as const)
      : (['b', 'QQQ', Buy, 48, 'P2_MID_ETF', TerminalOutcome.Filled] as const),
    scenario === 'index-first'
      ? (['z', 'QQQ', Buy, 46, 'P2_MID_ETF', TerminalOutcome.Expired] as const)
      : (['z', 'NVDA', Buy, 46, 'P2_MID_SEMI', TerminalOutcome.Expired] as const),
    ['c', 'NVDA', Buy, 2, 'F1_DIR_SEMI', TerminalOutcome.Expired],
    ['d', 'NVDA', Buy, 51, 'P2_MID_SEMI', TerminalOutcome.Blocked],
  ] as const
  const quantityAtoms = '2000000000'
  const entries = (empty ? [] : plans).map(([id, symbol, side, t, xenonTag, intentTerminalOutcome]) => ({
    id,
    symbol,
    side,
    sleeve: 'JEV_V59' as const,
    quantityAtoms,
    signalMicros: '100000000',
    referenceMicros: '100000000',
    holdMinutes: t === 2 ? 119 : t === 30 ? 90 : 149,
    xenonTag,
    intentTerminalOutcome,
    barCloseAt: at(t),
    decidedAt: at(t + 0.01),
  }))
  const jevEvaluations = entries.map(({ id, symbol, side, xenonTag, barCloseAt, decidedAt }) => ({
    id,
    cycleId: id,
    decisionHash: 'decision-' + id,
    decisionStatus: 'PLANNED' as const,
    symbol,
    side,
    xenonTag,
    admissionMode: 'VETO_ONLY' as const,
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted: false,
    convictionReason: 'THESIS_UNSUPPORTED',
    basketDroppedReason: null,
    barCloseAt,
    decidedAt,
    requestHash: 'request-' + id,
  }))
  const orders: AuditOrder[] = []
  const fills: AuditFill[] = []
  for (const [id, symbol, side, t, , outcome] of empty ? [] : plans) {
    if (outcome !== TerminalOutcome.Filled) continue
    const exitSide = side === Buy ? Sell : Buy
    const order = {
      id,
      entryId: id,
      parentId: null,
      symbol,
      side,
      quantityAtoms,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      limitMicros: '100000000',
      stopMicros: null,
      exitReferenceMicros: null,
      protective: false,
      openedAt: at(t + 0.1),
      terminalAt: at(t + 0.2),
    }
    orders.push(order, {
      ...order,
      id: id + '-exit',
      entryId: null,
      side: exitSide,
      openedAt: at(t + 1),
      terminalAt: at(t + 3),
      limitMicros: '102000000',
    })
    const fill = {
      id,
      orderId: id,
      symbol,
      side,
      at: at(t + 0.2),
      quantityAtoms,
      priceAtoms: '100000000000',
      realizedMicros: '0',
      feeMicros: '10000',
    }
    fills.push(
      fill,
      ...[2, 3].map((n) => ({
        ...fill,
        id: id + n,
        orderId: id + '-exit',
        side: exitSide,
        at: at(t + n),
        quantityAtoms: '1000000000',
        priceAtoms: '102000000000',
        realizedMicros: side === Buy ? '2000000' : '-2000000',
      })),
    )
  }
  const raw: AuditSession = {
    date,
    asOf: at(410),
    dayStartAt: date + 'T05:00:00.000Z',
    calendar: { openAt: at(0), closeAt: at(390) },
    expectedSession: null,
    openingEquityMicros: '100000000000',
    openingPositions: [],
    positionMarks: [],
    reconciliation: {
      at: at(405),
      positionsAt: at(404),
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    entries,
    jevEvaluations,
    orders,
    fills,
    market: { bars: [], quotes: [] },
    controller: [
      { id: 'pass', at: at(10), noAdmissibleCut: false, closeMarketDataUnavailable: false, closeWindowExpired: false },
    ],
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    postedFeeDebitMicros: empty ? '0' : '200000',
    pendingFees: 0,
  }
  const input = Result.getOrThrow(
    decodeAuditInput({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [raw] }),
  )
  const session = input.sessions[0]!
  const episodes: ClosedEpisode[] = []
  const audit = analyzeProfitability(input, (ep) => episodes.push(ep)).sessions[0]!
  const clocks = {
    strategyProtocol,
    nextOpen: '2026-12-15T14:30:00.000Z',
    v53ExitPlans: new Map(),
    decisions: new Map(plans.map(([id, , , t]) => [String(id), at(t + 0.02)])),
    entryBindings: new Map(jevEvaluations.map((e) => [JSON.stringify([e.decisionHash, e.symbol]), String(e.id)])),
    available: new Map(fills.map((fill) => [fill.id, fill.at])),
  }
  return {
    session,
    audit,
    clocks,
    input,
    episodes,
    strategyProtocol,
    flatToFlat: true,
    overnightCash: empty ? { ...overnightCash, cashMicros: '100000000000' } : overnightCash,
  }
}

test('measures joint downside only from simultaneous, fully entered holdings and never credits thin marks as exits', async () => {
  const { session, audit, episodes } = fixture()
  const mark = (entryId: string, minute: number, price: number, displayedShares = 2, stillDisplayed = true) => ({
    entryId,
    tickAt: at(minute),
    eventAt: at(minute),
    ingestedAt: at(minute),
    priceMicros: String(price * 1_000_000),
    displayedShares,
    stillDisplayed,
  })
  const rows = [
    mark('a', 48.2, 200),
    mark('b', 48.25, 98),
    mark('a', 48.25, 99),
    mark('a', 48.3, 98),
    mark('b', 48.3, 103, 1, false),
    mark('a', 48.35, 120),
    mark('b', 48.4, 80),
    mark('a', 48.45, 104, 2, false),
    mark('b', 48.45, 97),
    mark('b', 49, 1),
  ]
  const read = (quotes: typeof rows) =>
    Effect.runPromise(
      measurePositionGains(strategyProtocol, session, audit, episodes, true, () => Effect.succeed(quotes)).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected network')),
        ),
      ),
    )
  const result = await read(rows)
  expect(result).toMatchObject({
    status: 'OBSERVED',
    jointExposure: {
      windows: [
        {
          entryIds: ['a', 'b'],
          possibleTicks: 15,
          synchronizedTicks: 3,
          fullSizeTicks: 2,
          confirmedTicks: 1,
          longEntryMicros: '200000000',
          shortEntryMicros: '200000000',
          allLosingTicks: 1,
          peak: { at: at(48.3), grossMicros: '10000000', fullSize: false },
          trough: { at: at(48.45), grossMicros: '-14000000', fullSize: true, confirmed: false },
          maxDrawdown: { from: at(48.3), through: at(48.45), lossMicros: '24000000' },
        },
      ],
    },
  })
  if (result?.status !== 'OBSERVED') throw Error('missing position report')
  expect(result.positions.find((row) => row.entryId === 'b')?.samples).toBe(4)
  const missing = await read(rows.filter((q) => q.entryId === 'a'))
  expect(missing).toMatchObject({
    status: 'INCOMPLETE',
    jointExposure: {
      status: 'NO_SYNCHRONIZED_MARKS',
      windows: [{ synchronizedTicks: 0, peak: null, trough: null, maxDrawdown: null }],
    },
  })
})

test('without Rolling keeps the opening profit, its direct fees and all posted fees without requiring quotes', () => {
  const f = fixture('opening-fill')
  expect(f.session.market.quotes).toEqual([])
  expect(measureRollingClusterShadow(f)).toMatchObject({
    basis: 'FIXED_RECORDED_PATH',
    grantsLiveCapitalAuthority: false,
    actualNetRealizedMicros: '-260000',
    convictionOnly: { status: 'MEASURED', pairedDeltaMicros: '4030000', matchedNetRealizedMicros: '3770000' },
    withoutRolling: { status: 'MEASURED', pairedDeltaMicros: '4030000', matchedNetRealizedMicros: '3770000' },
  })
})

test('the first-intent control withholds later clusters and ignores ties after the first intent', () => {
  const f = fixture()
  // SMH now comes first. The unfilled NVDA and profitable QQQ tie for second.
  const decisions = new Map(f.clocks.decisions).set('z', at(48.02))
  expect(measureRollingClusterShadow({ ...f, clocks: { ...f.clocks, decisions } })).toMatchObject({
    status: 'MEASURED',
    pairedDeltaMicros: '0',
    firstIntentOnly: { status: 'MEASURED', pairedDeltaMicros: '-3970000', matchedNetRealizedMicros: '-4230000' },
  })
})

test('a tie across clusters for the earliest intent invalidates only the first-intent control', () => {
  const f = fixture('index-first')
  const decisions = new Map(f.clocks.decisions).set('z', at(47.02))
  expect(measureRollingClusterShadow({ ...f, clocks: { ...f.clocks, decisions } })).toMatchObject({
    status: 'MEASURED',
    pairedDeltaMicros: '-3970000',
    withoutRolling: { status: 'MEASURED', pairedDeltaMicros: '60000', matchedNetRealizedMicros: '-200000' },
    firstIntentOnly: {
      status: 'UNAVAILABLE',
      reason: 'AMBIGUOUS_INTENT_ORDER',
      pairedDeltaMicros: null,
      matchedNetRealizedMicros: null,
    },
  })
})

test('a first expired intent still excludes the next semiconductor short and both linked exits', () => {
  const f = fixture()
  const before = JSON.stringify(f)
  const day = measureRollingClusterShadow(f)
  expect(JSON.stringify(f)).toBe(before)
  expect(day).toMatchObject({
    status: 'MEASURED',
    grantsLiveCapitalAuthority: false,
    rollingIntents: 4,
    skippedIntents: 2,
    skippedFilled: 1,
    actualNetRealizedMicros: '-260000',
    unallocatedPostedFeesMicros: '200000',
    matchedNetRealizedMicros: '3770000',
    pairedDeltaMicros: '4030000',
    firstIntentOnly: { status: 'MEASURED', pairedDeltaMicros: '60000', matchedNetRealizedMicros: '-200000' },
  })
  if (day?.status !== 'MEASURED') throw Error('missing paired day')
  expect(day.intents.map((i) => [i.symbol, i.skipped])).toEqual([
    ['NVDA', false],
    ['SMH', true],
    ['QQQ', false],
    ['NVDA', true],
  ])
  expect(day.intents.map((i) => i.entryNotionalMicros)).toEqual(['0', '200000000', '200000000', '0'])
  expect(day.intents[1]).toMatchObject({ directFeesMicros: '30000', realizedMicros: '-4000000' })
  expect(measureRollingClusterShadow(fixture('index-first'))).toMatchObject({
    status: 'MEASURED',
    pairedDeltaMicros: '-3970000',
    matchedNetRealizedMicros: '-4230000',
  })
})

test('conviction filters the bound Rolling intent independently of order, cluster and realized result', () => {
  const f = fixture()
  for (const [id, pairedDeltaMicros] of [
    ['a', '4030000'],
    ['b', '-3970000'],
  ] as const) {
    const jevEvaluations = f.session.jevEvaluations!.map((row) =>
      row.id === id ? row : { ...row, convictionAdmitted: true, convictionReason: null },
    )
    const day = measureRollingClusterShadow({ ...f, session: { ...f.session, jevEvaluations } })
    if (day?.status !== 'MEASURED') throw Error('missing paired day')
    expect(day.convictionOnly).toMatchObject({ status: 'MEASURED', pairedDeltaMicros })
    expect(day.intents.map((i) => i.convictionAdmitted)).toEqual([true, id !== 'a', id !== 'b', true])
    expect(day.pairedDeltaMicros).toEqual('4030000')
  }
})

test('inconsistent or unavailable conviction evidence withholds only its own comparison', () => {
  const f = fixture()
  for (const invalid of [
    { admissionMode: 'CONVICTION' as const },
    { convictionAdmitted: true },
    { convictionReason: null },
    { convictionReason: 'FAIL_CLOSED_API_ERROR' },
  ]) {
    const jevEvaluations = f.session.jevEvaluations!.map((row) => (row.id === 'z' ? { ...row, ...invalid } : row))
    expect(measureRollingClusterShadow({ ...f, session: { ...f.session, jevEvaluations } })).toMatchObject({
      status: 'MEASURED',
      pairedDeltaMicros: '4030000',
      convictionOnly: { status: 'UNAVAILABLE', pairedDeltaMicros: null, matchedNetRealizedMicros: null },
    })
  }
})

test('an idle Rolling session counts as zero while a morning-only session has no Rolling control', () => {
  const f = fixture('empty')
  expect(measureRollingClusterShadow({ ...f, strategyProtocol: morningV59.strategyProtocol })).toBeUndefined()
  expect(measureRollingClusterShadow(f)).toMatchObject({
    status: 'MEASURED',
    rollingIntents: 0,
    convictionOnly: { status: 'MEASURED', pairedDeltaMicros: '0', matchedNetRealizedMicros: '0' },
    pairedDeltaMicros: '0',
    firstIntentOnly: { status: 'MEASURED', pairedDeltaMicros: '0', matchedNetRealizedMicros: '0' },
    withoutRolling: { status: 'MEASURED', pairedDeltaMicros: '0', matchedNetRealizedMicros: '0' },
  })
})

test('a protective OCO stop requires both exit legs to identify its partial entry', () => {
  const f = fixture()
  const exit = f.session.orders.find((o) => o.id === 'a-exit')!
  const measure = (parentEntryId: string | null, childEntryId: string | null) => {
    const parent = {
      ...exit,
      id: 'profit',
      entryId: parentEntryId,
      protective: true,
      status: OrderStatus.Canceled,
      limitMicros: '97000000',
    }
    const stop = {
      ...exit,
      entryId: childEntryId,
      parentId: parent.id,
      protective: true,
      type: OrderType.StopLimit,
      stopMicros: '101900000',
    }
    const entries = f.session.entries.map((e) =>
      e.id === 'a' ? { ...e, quantityAtoms: '3000000000', intentTerminalOutcome: TerminalOutcome.Canceled } : e,
    )
    const orders = f.session.orders
      .filter((o) => o.id !== exit.id)
      .map((o) => (o.id === 'a' ? { ...o, quantityAtoms: '3000000000', status: OrderStatus.Canceled } : o))
    // Two shares filled out of three. Truncating these fills separately would lose a microdollar.
    const fills = f.session.fills.flatMap((fill) =>
      fill.id === 'a'
        ? [
            { ...fill, quantityAtoms: '333333333' },
            { ...fill, id: 'a-rest', quantityAtoms: '1666666667', feeMicros: '0' },
          ]
        : [fill],
    )
    const session = { ...f.session, entries, orders: [...orders, parent, stop], fills }
    const input = Result.getOrThrow(decodeAuditInput({ ...f.input, sessions: [session] }))
    const episodes: ClosedEpisode[] = []
    const audit = analyzeProfitability(input, (ep) => episodes.push(ep)).sessions[0]!
    return measureRollingClusterShadow({ ...f, session, audit, episodes })
  }

  const partial = measure('a', 'a')
  expect(partial).toMatchObject({ status: 'MEASURED', pairedDeltaMicros: '4030000' })
  if (partial?.status !== 'MEASURED') throw Error('missing partial fill')
  expect(partial.intents[1]).toMatchObject({ filledQuantityAtoms: '2000000000', entryNotionalMicros: '200000000' })
  for (const result of [measure('b', 'a'), measure('a', 'b'), measure(null, 'a'), measure('a', null)]) {
    expect(result).toMatchObject({ status: 'UNAVAILABLE', reason: 'UNVERIFIED_EPISODE', pairedDeltaMicros: null })
  }
})

test('fails closed on recording gaps, ambiguous timing, unverified selection, open inventory or fees', () => {
  const f = fixture()
  const { session, audit, clocks, episodes } = f
  const missingEvidence = [
    { clocks: undefined },
    { strategyProtocol: null },
    { overnightCash: null },
    { flatToFlat: false },
    { overnightCash: { cashMicros: '0' } },
    { audit: { ...audit, evidence: { ...audit.evidence, pendingFees: 1 } } },
    { audit: { ...audit, entries: audit.entries.map((e) => ({ ...e, intentTerminalOutcome: null })) } },
    { audit: { ...audit, controller: { ...audit.controller, window: null } } },
    { session: { ...session, orders: session.orders.map((o) => (o.id === 'a-exit' ? { ...o, entryId: 'b' } : o)) } },
    { episodes: episodes.slice(1) },
    { episodes: [...episodes, episodes[0]!] },
    { session: { ...session, jevEvaluations: [] } },
    { clocks: { ...clocks, entryBindings: new Map() } },
    { clocks: { ...clocks, decisions: new Map(clocks.decisions).set('z', at(47.02)) } },
    { clocks: { ...clocks, decisions: new Map(clocks.decisions).set('a', at(49)) } },
    { session: { ...session, jevEvaluations: session.jevEvaluations!.map((e) => ({ ...e, activeAdmitted: false })) } },
  ]
  for (const change of missingEvidence) {
    const result = measureRollingClusterShadow({ ...f, ...change })
    expect(result).toMatchObject({ status: 'UNAVAILABLE', pairedDeltaMicros: null, matchedNetRealizedMicros: null })
    expect(result).not.toHaveProperty('withoutRolling')
    expect(result).not.toHaveProperty('convictionOnly')
  }
})

const releaseFixture = () => {
  const f = fixture()
  const parent = f.session.orders.find((o) => o.id === 'b')!
  const child = { ...parent, parentId: parent.id, side: Sell, protective: true, status: OrderStatus.Canceled }
  const orders = [
    ...f.session.orders.map((o) => (o.id === 'b-exit' ? { ...o, submitStartedAt: at(49) } : o)),
    { ...child, id: 'profit', terminalAt: at(48.515), limitMicros: '105000000' },
    {
      ...child,
      id: 'stop',
      type: OrderType.StopLimit,
      terminalAt: at(48.51),
      limitMicros: '98000000',
      stopMicros: '99000000',
    },
  ]
  const input = Result.getOrThrow(decodeAuditInput({ ...f.input, sessions: [{ ...f.session, orders }] }))
  const session = input.sessions[0]!
  const plan = {
    entryId: 'b',
    parentId: 'b',
    triggerReason: 'UNAVAILABLE' as const,
    maximumHoldDueAt: at(197.2),
    maximumHoldExitAt: at(196.7),
    exitRequestedAt: at(48.5),
    ordersObservedAt: at(48.7),
    planObservedAt: at(48.8),
    intentCreatedAt: at(48.9),
  }
  const clocks = {
    ...f.clocks,
    // Accounting observed the first partial fill last.
    available: new Map([
      ['b2', at(51.5)],
      ['b3', at(51.2)],
    ]),
    exitTiming: {
      releases: new Map([['b-exit', plan]]),
      canceledObserved: new Map([
        ['stop', at(48.52)],
        ['profit', at(48.53)],
      ]),
      fillObserved: new Map([
        ['b2', at(50.1)],
        ['b3', at(51.01)],
      ]),
    },
  }
  return { session, input, clocks, plan, episode: f.episodes.find((ep) => ep.entry.id === 'b')! }
}

test('release clocks require the matching bracket, bound intent and every partial fill in causal order', () => {
  const { session, clocks, plan, episode } = releaseFixture()
  const { orders } = session
  const check = (patch: Partial<typeof clocks.exitTiming>, rows: readonly AuditOrder[] = orders) =>
    measureExitTiming(
      episode,
      { ...session, orders: rows },
      { ...clocks, exitTiming: { ...clocks.exitTiming, ...patch } },
    ).status
  expect(check({})).toBe('OBSERVED')
  for (const override of [
    { entryId: 'a' },
    { parentId: 'a' },
    { exitRequestedAt: at(48.52) },
    { ordersObservedAt: at(48.505) },
    { planObservedAt: at(48.95) },
    { intentCreatedAt: at(49.01) },
  ])
    expect(check({ releases: new Map([['b-exit', { ...plan, ...override }]]) })).toBe('UNAVAILABLE')
  expect(check({ canceledObserved: new Map() })).toBe('UNAVAILABLE')
  expect(check({ fillObserved: new Map([['b3', at(51.01)]]) })).toBe('UNAVAILABLE')
  expect(
    check({
      fillObserved: new Map([
        ['b2', at(50.1)],
        ['b3', at(50.999)],
      ]),
    }),
  ).toBe('UNAVAILABLE')
  for (const override of [{ parentId: 'a' }, { quantityAtoms: '1' }, { status: OrderStatus.Replaced }, { side: Buy }])
    expect(
      check(
        {},
        orders.map((o) => (o.id === 'stop' ? { ...o, ...override } : o)),
      ),
    ).toBe('UNAVAILABLE')
  expect(check({}, [...orders, { ...orders.at(-1)!, id: 'new-stop' }])).toBe('UNAVAILABLE')
})

test('the scheduled refresh replaces the provisional result exactly once without changing the official ledger', async () => {
  const { input, clocks, session } = releaseFixture()
  const entries: AuditSession['entries'] = session.entries.map((entry, i) => ({
    ...entry,
    evidenceDriftShadow: {
      candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
      policyHash: '1'.repeat(64),
      comparisonHash: String(i).repeat(64),
      admitted: entry.id !== 'a',
      rejectionKind: entry.id === 'a' ? 'SIGNAL_BAR_REVERSAL' : null,
      rejectedSymbol: entry.id === 'a' ? entry.symbol : null,
      observationAnchorKind: 'tight-quote-midpoint',
      pricingAnchorKind: 'tight-quote-midpoint',
      originatingSignalMinute: 46,
    },
  }))
  const scheduledFor = '2026-12-15T01:20:00.000Z'
  const due = overnightCash.reconciledAt
  let now = scheduledFor
  let calls = 0
  const state = new Map<string, unknown>()
  const ctx = {
    key: 'daily',
    date: { now: async () => Date.parse(now) },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) => state.set(key, JSON.parse(JSON.stringify(value))),
    run: async <T>(_name: string, action: () => Promise<T>) => action(),
    genericSend: () => {},
  } as unknown as ObjectContext
  const handlers = makeBaynDailySleevesHandlers({
    readOpeningHistory: async () => null,
    sourceRevision: 'a'.repeat(40),
    runScorecard: async (receipts) => {
      calls++
      const result = await Effect.runPromise(
        scorePaperDay(
          receipts,
          {
            input: now === due ? { ...input, sessions: [{ ...session, entries }] } : input,
            clocks: {
              ...clocks,
              positionMarks: [
                {
                  entryId: 'b',
                  symbol: 'QQQ',
                  side: Buy,
                  observedAt: at(49.011),
                  eventAt: at(49),
                  ingestedAt: at(49.005),
                  priceMicros: '101500000',
                  displayedShares: 3,
                },
              ],
            },
            daily: { intradayAccountId: '11111111-1234-4234-8123-000000000001', date, strategyProtocol },
            overnightCash: now === due ? overnightCash : null,
            executionQuality: {
              windowSessions: 30,
              fillSlippage: [],
              orderChurn: [],
              postedFees: [],
              windowFilledIntents: { overall: 0, byStrategySymbol: [] },
            },
          },
          {
            gainQuotes: (episodes) =>
              now === due
                ? Effect.succeed(
                    episodes.map(({ entry, entered }) => {
                      const tickAt = new Date(Date.parse(entered[0]!.at) + 3_000).toISOString()
                      return {
                        entryId: entry.id,
                        stillDisplayed: true,
                        tickAt,
                        eventAt: tickAt,
                        ingestedAt: tickAt,
                        priceMicros: '101000000',
                        displayedShares: 2,
                      }
                    }),
                  )
                : Effect.fail(new GainQuoteError({ reason: 'archive' })),
            xenonMarket: {
              readPriorHistory: () => Effect.fail('no archive'),
              readOneMinBars: () => Effect.fail('no archive'),
            },
          },
        ).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die('unexpected network access')),
          ),
        ),
      )
      expect(JSON.stringify(result.scorecard)).not.toContain('rolling-xenon-first-intent-per-risk-cluster')
      expect(JSON.stringify(result.scorecard)).not.toContain('xenon-mature-giveback')
      return { ok: true, ranAt: now, ...result }
    },
  })
  await handlers.runScheduled(ctx, { scheduledFor })
  const read = () => handlers.intradayResult(ctx, { session: date })
  expect(await read()).not.toHaveProperty('evidenceDriftShadow')
  expect((await read())?.rollingClusterShadow).toMatchObject({ status: 'UNAVAILABLE', pairedDeltaMicros: null })
  const unavailable = (await read())?.positionGains
  expect(unavailable).toMatchObject({ status: 'UNAVAILABLE', reason: 'archive' })
  if (unavailable === undefined || !('positions' in unavailable)) throw Error('controller evidence missing')
  expect(unavailable.positions.find((p) => p.entryId === 'b')?.controller).toMatchObject({
    status: 'OBSERVED',
    peak: { grossMicros: '3000000' },
    reversal: null,
  })
  const timing = unavailable.positions.find((p) => p.entryId === 'b')?.exitTiming
  expect(timing).toMatchObject({
    status: 'OBSERVED',
    closeReason: 'PROTECTION_RELEASED',
    triggerReason: 'UNAVAILABLE',
    maximumHoldExitAt: at(196.7),
    exitRequestedAt: at(48.5),
    stopCanceledUpdateAt: at(48.51),
    stopObservedAt: at(48.52),
    submittedAt: at(49),
    firstFillAt: at(50),
    finalFillAt: at(51),
    allFillsObservedAt: at(51.01),
    allFillsAvailableAt: at(51.5),
    elapsedMs: {
      requestToStopCanceled: 600,
      stopCanceledToSubmit: 29400,
      submitToFirstFill: 60000,
      stopCanceledToFinalFill: 149400,
      finalFillToAllObserved: 600,
      finalFillToAllAvailable: 30000,
    },
  })
  now = due
  expect(await handlers.refreshScorecard(ctx, { scheduledFor: due })).toEqual({
    skipped: false,
    sessionDate: date,
    error: null,
  })
  expect(await handlers.refreshScorecard(ctx, { scheduledFor: due })).toEqual({ skipped: true })
  expect(calls).toBe(2)
  expect([...state.keys()].filter((k) => k.startsWith('intraday:'))).toEqual(['intraday:' + date])
  const gains = (await read())?.positionGains
  expect(gains).toMatchObject({ status: 'OBSERVED', policy: { grantsLiveCapitalAuthority: false }, missing: 0 })
  if (gains?.status !== 'OBSERVED') throw Error('missing refreshed gains')
  expect(gains.jointExposure.status).toBe('NO_SYNCHRONIZED_MARKS')
  expect(gains.positions).toHaveLength(2)
  expect(gains.positions.find((row) => row.symbol === 'QQQ')).toMatchObject({
    exitTiming: timing,
    exitWindows: {
      boundary: 'EXIT_REQUESTED',
      splitAt: at(48.5),
      beforeExit: { confirmedSamples: 1, peak: { grossMicros: '2000000' }, peakLessActualMicros: '-2000000' },
      duringExit: { confirmedSamples: 0, peak: null, peakLessActualMicros: null },
    },
    samples: 1,
    controller: { status: 'OBSERVED', samples: 1, peak: { grossMicros: '3000000' } },
    actualGrossMicros: '4000000',
    peak: { grossMicros: '2000000' },
    givebackMicros: '0',
  })
  expect(gains.positions.find((row) => row.symbol === 'SMH')).toMatchObject({
    exitTiming: { status: 'UNAVAILABLE', reason: 'NO_BOUND_RELEASE_PLAN' },
    exitWindows: null,
    samples: 1,
    controller: { status: 'NO_HOLDS' },
    actualGrossMicros: '-4000000',
    peak: { grossMicros: '-2000000' },
    givebackMicros: '0',
  })
  expect(await read()).toMatchObject({
    netRealizedMicros: '-260000',
    evidenceDriftShadow: {
      basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
      policyHash: '1'.repeat(64),
      evaluatedEntries: 5,
      admittedUnfilledEntries: 3,
      rejectedByKind: { SIGNAL_BAR_REVERSAL: 1 },
      rejectedSymbols: ['SMH'],
      actualGrossRealizedMicros: '0',
      matchedCounterfactualGrossDeltaMicros: '4000000',
      matchedCounterfactualDirectFeesSavedMicros: '30000',
      unallocatedSessionPostedFeesMicros: '200000',
    },
    rollingClusterShadow: {
      status: 'MEASURED',
      pairedDeltaMicros: '4030000',
      convictionOnly: { status: 'MEASURED', pairedDeltaMicros: '60000', matchedNetRealizedMicros: '-200000' },
      withoutRolling: { status: 'MEASURED', pairedDeltaMicros: '60000', matchedNetRealizedMicros: '-200000' },
    },
  })
  expect(await handlers.intradayResult(ctx, { session: '2026-12-15' })).toBeNull()
})
