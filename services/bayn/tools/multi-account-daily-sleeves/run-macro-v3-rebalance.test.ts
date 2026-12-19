import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NodeFileSystem } from '@effect/platform-node'
import { Cause, ConfigProvider, Effect, Exit, Layer, Result } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '@/src/hash'
import { fixture } from '@/src/strategy/macro-etf-core/fixtures.test-support'
import { parameters, universe } from '@/src/strategy/macro-etf-core/policy'
import { BarAdjustment, Side, type Bar, type OrderRequest, type Position } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import { limitCents, microsPerCent } from '@/tools/macro-canary-runner/planner'
import { cashV3Rules, cashV3Start } from '@/tools/multi-account-daily-sleeves/cash-v3-targets'
import {
  macroV3OrderPrefix,
  parseOptions,
  runMacroV3Rebalance,
} from '@/tools/multi-account-daily-sleeves/run-macro-v3-rebalance'
import { buildScorecard } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'

const accountId = '11111111-1234-4234-8123-000000000001'
const testKey = 'test-key-not-a-credential'
const testSecret = 'test-secret-not-a-credential'
const rawPrice = 200.03
const columns = fixture(268)
const dates = [...columns.calendar.map(({ date }) => date), '2017-01-13']
const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' })
const sessionMidnights = new Map<string, string>()

const timestamp = (date: string, time: string) => {
  const cached = time === '00:00' ? sessionMidnights.get(date) : undefined
  if (cached !== undefined) return cached
  const zone = eastern.formatToParts(new Date(`${date}T12:00:00Z`)).find(({ type }) => type === 'timeZoneName')
  const iso = new Date(`${date}T${time}:00${zone?.value.slice(3)}`).toISOString()
  if (time === '00:00') sessionMidnights.set(date, iso)
  return iso
}

const bookPosition = (symbol: string, qty: number, price = rawPrice): Position => ({
  symbol,
  side: qty > 0 ? 'long' : 'short',
  qty: String(qty),
  qty_available: String(qty),
  market_value: (price * qty).toFixed(2),
})

type MockOptions = {
  accountId?: string
  count?: number
  scopedAccountId?: string
  equity?: string
  cash?: string
  positions?: readonly Position[]
  adjustBar?: (sessionIndex: number, symbol: string, bar: Bar) => Bar
}

const mock = (options: MockOptions = {}) => {
  const count = options.count ?? 268
  const signalDate = dates[count - 1]
  const executionDate = dates[count]
  const now = timestamp(executionDate, '08:00')
  const nextOpen = timestamp(executionDate, '09:30')
  const lastMidnight = timestamp(signalDate, '00:00')
  const end = timestamp(signalDate, '16:00')
  const calls: { url: URL; method: string }[] = []
  const posts: OrderRequest[] = []
  let orderCounter = 0

  const adjusted = () => {
    const series = new Map(universe.map((symbol) => [symbol, Array<Bar>()]))
    for (const [sessionIndex, bars] of columns.bars.slice(0, count).entries()) {
      for (const row of bars) {
        const base: Bar = {
          t: timestamp(row.date, '00:00'),
          o: row.open,
          h: row.high,
          l: row.low,
          c: row.close,
          v: 5000,
        }
        series.get(row.symbol)?.push(options.adjustBar?.(sessionIndex, row.symbol, base) ?? base)
      }
    }
    return Object.fromEntries([...series].sort(([a], [b]) => a.localeCompare(b)))
  }

  const raw = () =>
    Object.fromEntries(
      universe.flatMap((symbol) => {
        if (symbol === 'XLC' && count <= 117) return []
        return [[symbol, [{ t: lastMidnight, o: rawPrice, h: rawPrice + 1, l: rawPrice - 1, c: rawPrice, v: 100 }]]]
      }),
    )

  const fetchMock: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input)
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      calls.push({ url, method })
      if (url.pathname === '/v2/orders' && method === 'POST') {
        expect(url.origin).toBe('https://paper-api.alpaca.markets')
        const rawBody =
          typeof init?.body === 'string'
            ? init.body
            : init?.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : input instanceof Request
                ? await input.clone().text()
                : ''
        const order = JSON.parse(rawBody) as OrderRequest
        posts.push(order)
        orderCounter += 1
        return Response.json({
          id: `22222222-1234-4234-8123-${String(orderCounter).padStart(12, '0')}`,
          symbol: order.symbol,
          client_order_id: order.client_order_id,
          status: 'accepted',
          side: order.side,
          qty: order.qty,
          type: order.type,
          time_in_force: order.time_in_force,
          limit_price: order.limit_price,
          extended_hours: order.extended_hours,
        })
      }
      expect(method).toBe('GET')
      if (url.pathname === '/v2/stocks/bars') {
        expect(url.origin).toBe('https://data.alpaca.markets')
        const adjustment = url.searchParams.get('adjustment')
        expect(url.searchParams.get('end')).toBe(end)
        if (adjustment === BarAdjustment.Raw) return Response.json({ bars: raw(), next_page_token: null })
        expect(adjustment).toBe(BarAdjustment.All)
        return Response.json({ bars: adjusted(), next_page_token: null })
      }
      expect(url.origin).toBe('https://paper-api.alpaca.markets')
      switch (url.pathname) {
        case '/v2/calendar':
          expect(url.searchParams.get('start')).toBe(parameters.epoch)
          return Response.json(dates.slice(0, count + 2).map((date) => ({ date, open: '09:30', close: '16:00' })))
        case '/v2/clock':
          return Response.json({ timestamp: now, is_open: false, next_open: nextOpen })
        case '/v2/account':
          return Response.json({
            id: options.accountId ?? accountId,
            status: 'ACTIVE',
            currency: 'USD',
            equity: options.equity ?? '10000',
            cash: options.cash ?? options.equity ?? '10000',
            buying_power: options.cash ?? options.equity ?? '10000',
            account_blocked: false,
            trading_blocked: false,
            trade_suspended_by_user: false,
          })
        case '/v2/positions':
          return Response.json(options.positions ?? [])
        case '/v2/orders':
          return Response.json([])
        default:
          throw new Error(`Unexpected mock request: ${url.pathname}`)
      }
    },
    { preconnect: fetch.preconnect },
  )

  const layer = Layer.mergeAll(
    NodeFileSystem.layer,
    FetchHttpClient.layer,
    TestClock.layer(),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown(
        options.scopedAccountId === undefined
          ? { BAYN_ALPACA_KEY_ID: testKey, BAYN_ALPACA_SECRET_KEY: testSecret }
          : {
              BAYN_MACRO_CORE_ALPACA_ACCOUNT_ID: options.scopedAccountId,
              BAYN_MACRO_CORE_ALPACA_KEY_ID: testKey,
              BAYN_MACRO_CORE_ALPACA_SECRET_KEY: testSecret,
            },
      ),
    ),
  )

  const run = (output: string, flags: readonly string[] = []) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now))
      return yield* runMacroV3Rebalance(['--output', output, ...flags])
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.Fetch, fetchMock),
      // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

  return { run, calls, posts, signalDate, executionDate }
}

const inDirectory = async (f: (directory: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), 'bayn-macro-v3-'))
  try {
    await f(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const success = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value
  throw new Error(Cause.pretty(exit.cause))
}

const failure = <A, E>(exit: Exit.Exit<A, E>, message: string) => {
  if (Exit.isSuccess(exit)) throw new Error('Expected a failed run')
  const error = Cause.pretty(exit.cause)
  expect(error).toContain(message)
  expect(error).not.toContain(testKey)
  expect(error).not.toContain(testSecret)
}

test('Macro V3 CLI enforces paper-only mode, account confirmation, and closed inputs', () => {
  expect(Result.getOrThrow(parseOptions(['--output', 'v3.json']))).toEqual({
    mode: Mode.Shadow,
    tif: TimeInForce.Open,
    output: 'v3.json',
    excludeSymbols: ['QQQ', 'SMH'],
    capitalBudgetCents: 15_000_000,
  })
  expect(
    Result.getOrThrow(
      parseOptions([
        '--output',
        'v3.json',
        '--mode',
        'shadow',
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    ),
  ).toEqual({
    mode: Mode.Shadow,
    tif: TimeInForce.Open,
    output: 'v3.json',
    excludeSymbols: [],
    capitalBudgetCents: 1_000_000,
  })
  expect(
    Result.getOrThrow(
      parseOptions([
        '--output',
        'v3.json',
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    ),
  ).toEqual({
    mode: Mode.PaperSubmit,
    tif: TimeInForce.Open,
    output: 'v3.json',
    confirmPaperAccount: accountId,
    excludeSymbols: [],
    capitalBudgetCents: 1_000_000,
  })
  for (const rejected of [
    ['--mode', 'paper-submit'],
    ['--confirm-paper-account', accountId],
    ['--mode', 'paper-submit', '--confirm-paper-account', 'not-a-uuid'],
    ['--mode', 'live'],
    ['--tif', 'gtc'],
    ['--capital-budget-usd', '0.00'],
    ['--capital-budget-usd', '150000.01'],
    ['--exclude-symbols', 'QQQ,'],
    ['--output', 'dup.json'],
  ]) {
    expect(Result.isFailure(parseOptions(['--output', 'v3.json', ...rejected]))).toBe(true)
  }
  expect(Result.isFailure(parseOptions([]))).toBe(true)
})

test('Macro V3 shadow runner is GET-only, produces canonical signed receipts, and plugs into scorecard', () =>
  inDirectory(async (dir) => {
    const output = join(dir, 'v3-shadow.json')
    const flags = ['--mode', 'shadow', '--exclude-symbols', '', '--capital-budget-usd', '10000']
    const broker = mock({ scopedAccountId: accountId, positions: [bookPosition('SHY', 20)] })
    const receipt = success(await broker.run(output, flags))

    expect(receipt.schemaVersion).toBe('bayn.macro-v3-rebalance-receipt.v1')
    expect(receipt.profile).toBe('V3')
    expect(receipt.mode).toBe(Mode.Shadow)
    expect(receipt.configuredBudgetCents).toBe(1_000_000)
    expect(receipt.configuredExclusions).toEqual([])
    expect(receipt.allocation.targetVolatility).toBe(cashV3Rules.targetVolatility)
    expect(receipt.allocation.f4ReviewDue).toBe(true)
    expect(receipt.allocation.targets.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)
    expect(receipt.allocation.targets.every((row) => row.weight >= 0)).toBe(true)
    expect(receipt.plan.reviewDue).toBe(true)
    expect(receipt.plan.deadbandBps).toBe(1200)
    expect(receipt.plan.budgetCents).toBe(1_000_000)
    expect(receipt.plan.orders.length).toBeGreaterThan(0)
    expect(receipt.plan.expectedTurnover).toBeGreaterThan(0)
    expect(receipt.plan.expectedSleeveTurnover).toBeGreaterThan(0)
    expect(broker.calls.every(({ method }) => method === 'GET')).toBe(true)
    expect((await stat(output)).mode & 0o777).toBe(0o600)

    const { mode, timestamp: _timestamp, planSha256, ...material } = receipt
    expect(mode).toBe(Mode.Shadow)
    expect(planSha256).toBe(Result.getOrThrow(canonicalHashV1Result(material)))

    const receiptBytes = await readFile(output, 'utf8')
    expect(receiptBytes).not.toContain(testKey)
    expect(receiptBytes).not.toContain(testSecret)

    const scored = Result.getOrThrow(
      buildScorecard({ intraday: [], macroCore: [], macroCanary: [], macroV3: [JSON.parse(receiptBytes)] }),
    )
    expect(scored.macroV3).toMatchObject({
      freshness: 'fresh',
      freshSessions: 1,
      staleReceipts: 0,
      latestExecutionSession: receipt.executionSession,
      latest: {
        profile: 'V3',
        planSha256: receipt.planSha256,
        equityCents: 1_000_000,
        positionCount: 1,
      },
    })
    expect(scored.sessions[0]?.macroV3?.planSha256).toBe(receipt.planSha256)

    // Exclusive create refuses overwriting an existing file.
    failure(await broker.run(output, flags), 'EEXIST')
  }))

test('Macro V3 off-cadence shadow run computes targets with zero planned orders and requires isolated credentials for empty exclusions', () =>
  inDirectory(async (dir) => {
    const flags = ['--mode', 'shadow', '--exclude-symbols', '', '--capital-budget-usd', '10000']
    const offCadence = mock({ count: 267, scopedAccountId: accountId })
    const receipt = success(await offCadence.run(join(dir, 'off-cadence.json'), flags))
    expect(receipt.allocation.f4ReviewDue).toBe(false)
    expect(receipt.allocation.o1ReviewDue).toBe(false)
    expect(receipt.plan.reviewDue).toBe(false)
    expect(receipt.plan.rebalanceDue).toBe(false)
    expect(receipt.plan.orders).toEqual([])
    expect(receipt.allocation.targets.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1, 10)

    const unscoped = mock()
    failure(await unscoped.run(join(dir, 'unscoped.json'), flags), 'require a verified isolated paper account')
    expect(unscoped.calls).toEqual([])

    const mismatched = mock({ scopedAccountId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' })
    failure(
      await mismatched.run(join(dir, 'mismatch.json'), flags),
      'Paper account ID does not match the expected account',
    )
    expect(await readdir(dir)).toEqual(['off-cadence.json'])
  }))

test('Macro V3 paper-submit verifies bound isolated account, submits paper orders, and writes a submission journal', () =>
  inDirectory(async (dir) => {
    const otherId = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
    const wrongConfirm = mock({ scopedAccountId: accountId })
    failure(
      await wrongConfirm.run(join(dir, 'wrong.json'), [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        otherId,
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
      'Isolated paper-submit requires --confirm-paper-account to match the bound sleeve account ID',
    )
    expect(wrongConfirm.posts).toEqual([])

    const broker = mock({ scopedAccountId: accountId, positions: [bookPosition('SHY', 20)] })
    const output = join(dir, 'v3-paper.json')
    const receipt = success(
      await broker.run(output, [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(receipt.mode).toBe(Mode.PaperSubmit)
    expect(receipt.plan.orders.length).toBeGreaterThan(0)
    expect(broker.posts).toEqual(receipt.plan.orders.map(({ request }) => request))

    const journalName = `${macroV3OrderPrefix(accountId, broker.executionDate)}submissions.jsonl`
    const journalLines = (await readFile(join(dir, journalName), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { outcome: string })
    expect(journalLines.length).toBe(receipt.plan.orders.length * 2)
    expect(journalLines.filter((entry) => entry.outcome === 'acknowledged').length).toBe(receipt.plan.orders.length)

    // Off-cadence empty book with --bootstrap-empty-book deploys the carried F4+O1 book immediately,
    // while an already-invested book stays idle off-cadence.
    const emptyOffCadence = mock({ count: 267, scopedAccountId: accountId, positions: [] })
    const bootstrapped = success(
      await emptyOffCadence.run(join(dir, 'v3-bootstrap.json'), [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--bootstrap-empty-book',
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(bootstrapped.allocation.f4ReviewDue).toBe(false)
    expect(bootstrapped.allocation.o1ReviewDue).toBe(false)
    expect(bootstrapped.plan.rebalanceDue).toBe(true)
    expect(bootstrapped.plan.orders.length).toBeGreaterThan(0)
    expect(emptyOffCadence.posts).toEqual(bootstrapped.plan.orders.map(({ request }) => request))

    const investedOffCadence = mock({ count: 267, scopedAccountId: accountId, positions: [bookPosition('SHY', 20)] })
    const heldOffCadence = success(
      await investedOffCadence.run(join(dir, 'v3-invested-off-cadence.json'), [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--bootstrap-empty-book',
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(heldOffCadence.plan.rebalanceDue).toBe(false)
    expect(heldOffCadence.plan.orders).toEqual([])
    expect(investedOffCadence.posts).toEqual([])
  }))

test('Macro V3 --complete-uninvested-cash deploys stranded off-cadence cash via buy-only DAY limits and stays idle once invested', () =>
  inDirectory(async (dir) => {
    const strandedOffCadence = mock({
      count: 267,
      scopedAccountId: accountId,
      equity: '10000',
      cash: '7999.70',
      positions: [bookPosition('SHY', 10)],
    })
    const completedCash = success(
      await strandedOffCadence.run(join(dir, 'v3-complete-cash.json'), [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--bootstrap-empty-book',
        '--complete-uninvested-cash',
        '--tif',
        'day',
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(completedCash.allocation.f4ReviewDue).toBe(false)
    expect(completedCash.allocation.o1ReviewDue).toBe(false)
    expect(completedCash.plan.reviewDue).toBe(false)
    expect(completedCash.plan.rebalanceDue).toBe(true)
    expect(completedCash.plan.orders.length).toBeGreaterThan(0)
    expect(
      completedCash.plan.orders.every(({ request }) => request.side === Side.Buy && request.time_in_force === 'day'),
    ).toBe(true)
    expect(strandedOffCadence.posts).toEqual(completedCash.plan.orders.map(({ request }) => request))

    const mergedPositions = new Map<string, number>([['SHY', 10]])
    for (const { request } of completedCash.plan.orders) {
      mergedPositions.set(request.symbol, (mergedPositions.get(request.symbol) ?? 0) + Number(request.qty))
    }
    const nearlyFullPositions = [...mergedPositions.entries()].map(([symbol, qty]) => bookPosition(symbol, qty))
    const nearlyFullGross = nearlyFullPositions.reduce((sum, p) => sum + Number(p.market_value), 0)
    const fullyInvestedOffCadence = mock({
      count: 267,
      scopedAccountId: accountId,
      equity: '10000',
      cash: Math.max(0, 10000 - nearlyFullGross).toFixed(2),
      positions: nearlyFullPositions,
    })
    const idleWhenInvested = success(
      await fullyInvestedOffCadence.run(join(dir, 'v3-invested-no-cash-completion.json'), [
        '--mode',
        'paper-submit',
        '--confirm-paper-account',
        accountId,
        '--bootstrap-empty-book',
        '--complete-uninvested-cash',
        '--exclude-symbols',
        '',
        '--capital-budget-usd',
        '10000',
      ]),
    )
    expect(idleWhenInvested.plan.rebalanceDue).toBe(false)
    expect(idleWhenInvested.plan.orders).toEqual([])
    expect(fullyInvestedOffCadence.posts).toEqual([])
  }))

test('Macro V3 preserves independent F4 and O1 review gates at session 268 (F4 due, O1 off-cadence) and session 254 (O1 due, F4 off-cadence)', () =>
  inDirectory(async (dir) => {
    const flags = ['--mode', 'shadow', '--exclude-symbols', '', '--capital-budget-usd', '100000']
    const totalBudgetMicros = 100_000n * 1_000_000n
    const f4BudgetMicros = (totalBudgetMicros * BigInt(cashV3Start.f4)) / BigInt(cashV3Start.f4 + cashV3Start.o1)
    const o1BudgetMicros = totalBudgetMicros - f4BudgetMicros
    const priceMicros = Math.round(rawPrice * 1_000_000)
    const buyUnitGross = Math.max(limitCents(priceMicros, Side.Buy), Math.ceil(priceMicros / microsPerCent))

    // Session 268: F4 is due, O1 is NOT due (last O1 review was session 254).
    const baseline = mock({ count: 268, scopedAccountId: accountId, equity: '100000', positions: [] })
    const baselineReceipt = success(await baseline.run(join(dir, 's268-base.json'), flags))
    expect(baselineReceipt.allocation.f4ReviewDue).toBe(true)
    expect(baselineReceipt.allocation.o1ReviewDue).toBe(false)
    expect(baselineReceipt.plan.reviewDue).toBe(true)
    expect(baselineReceipt.plan.rebalanceDue).toBe(true)

    // With an empty account at session 268, ONLY F4's sleeve budget (35/60) is traded; O1 does not trade.
    const expectedF4Orders = baselineReceipt.allocation.f4Targets
      .map(({ symbol, weight }) => ({
        symbol,
        qty: Math.floor(Math.floor(weight * Number(f4BudgetMicros)) / (buyUnitGross * microsPerCent)),
      }))
      .filter(({ qty }) => qty > 0)
    expect(
      baselineReceipt.plan.orders.map(({ request }) => ({
        symbol: request.symbol,
        side: request.side,
        qty: Number(request.qty),
      })),
    ).toEqual(expectedF4Orders.map(({ symbol, qty }) => ({ symbol, side: Side.Buy, qty })))
    expect(baselineReceipt.plan.referenceNotionalMicros).toBeLessThanOrEqual(Number(f4BudgetMicros))

    // Perturb O1 trend assets (SPY, GLD, IEF, DBC, UUP) after session 254 (O1's last review).
    // O1's carried target weights must remain anchored to session 254 and unaffected by post-254 O1 signals.
    const o1Symbols = new Set<string>(Object.keys(cashV3Rules.o1Budgets))
    const perturbed = mock({
      count: 268,
      scopedAccountId: accountId,
      equity: '100000',
      positions: [],
      adjustBar: (sessionIndex, symbol, bar) => {
        if (sessionIndex < 254 || !o1Symbols.has(symbol)) return bar
        const factor = symbol === 'GLD' || symbol === 'UUP' ? 1.45 : 0.65
        return { ...bar, o: bar.o * factor, h: bar.h * factor, l: bar.l * factor, c: bar.c * factor }
      },
    })
    const perturbedReceipt = success(await perturbed.run(join(dir, 's268-perturbed.json'), flags))
    expect(perturbedReceipt.allocation.f4ReviewDue).toBe(true)
    expect(perturbedReceipt.allocation.o1ReviewDue).toBe(false)
    expect(perturbedReceipt.allocation.o1Targets).toEqual(baselineReceipt.allocation.o1Targets)

    // When F4 is already within its 12% drift band at session 268 (holding carried F4+O1 minus large O1 drift
    // or matching F4+O1 carried allocation), O1's off-cadence changes must NOT trigger any rebalance or orders.
    const carried267 = mock({ count: 267, scopedAccountId: accountId, equity: '100000', positions: [] })
    const receipt267 = success(await carried267.run(join(dir, 's267.json'), flags))
    const carriedPositions = universe.flatMap((symbol, i) => {
      const f4Weight = baselineReceipt.allocation.f4Targets[i].weight
      const o1Weight = receipt267.allocation.o1Targets[i].weight
      const targetMicros = Math.floor(f4Weight * Number(f4BudgetMicros) + o1Weight * Number(o1BudgetMicros))
      const qty = Math.round(targetMicros / priceMicros)
      return qty > 0 ? [bookPosition(symbol, qty)] : []
    })
    const alreadyAlignedF4 = mock({
      count: 268,
      scopedAccountId: accountId,
      equity: '100000',
      positions: carriedPositions,
    })
    const alignedReceipt = success(await alreadyAlignedF4.run(join(dir, 's268-aligned.json'), flags))
    expect(alignedReceipt.allocation.f4ReviewDue).toBe(true)
    expect(alignedReceipt.allocation.o1ReviewDue).toBe(false)
    expect(alignedReceipt.plan.reviewDue).toBe(true)
    expect(alignedReceipt.plan.rebalanceDue).toBe(false)
    expect(alignedReceipt.plan.orders).toEqual([])

    // Session 254: O1 is due, F4 is NOT due (last F4 review was session 226).
    const s254 = mock({ count: 254, scopedAccountId: accountId, equity: '100000', positions: [] })
    const receipt254 = success(await s254.run(join(dir, 's254.json'), flags))
    expect(receipt254.allocation.f4ReviewDue).toBe(false)
    expect(receipt254.allocation.o1ReviewDue).toBe(true)
    expect(receipt254.allocation.o1Targets).toEqual(baselineReceipt.allocation.o1Targets)
    expect(receipt254.allocation.f4Targets).toEqual(receipt267.allocation.f4Targets)
    const expectedO1Orders = receipt254.allocation.o1Targets
      .map(({ symbol, weight }) => ({
        symbol,
        qty: Math.floor(Math.floor(weight * Number(o1BudgetMicros)) / (buyUnitGross * microsPerCent)),
      }))
      .filter(({ qty }) => qty > 0)
    expect(
      receipt254.plan.orders.map(({ request }) => ({
        symbol: request.symbol,
        side: request.side,
        qty: Number(request.qty),
      })),
    ).toEqual(expectedO1Orders.map(({ symbol, qty }) => ({ symbol, side: Side.Buy, qty })))
    expect(receipt254.plan.referenceNotionalMicros).toBeLessThanOrEqual(Number(o1BudgetMicros))
  }))
