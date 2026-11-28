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
import { BarAdjustment, type Bar, type Position } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import { cashV3Rules } from '@/tools/multi-account-daily-sleeves/cash-v3-targets'
import { parseOptions, runMacroV3Shadow } from '@/tools/multi-account-daily-sleeves/run-macro-v3-rebalance'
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
  cash?: string
  positions?: readonly Position[]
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

  const adjusted = () => {
    const series = new Map(universe.map((symbol) => [symbol, Array<Bar>()]))
    for (const bars of columns.bars.slice(0, count)) {
      for (const row of bars) {
        series.get(row.symbol)?.push({
          t: timestamp(row.date, '00:00'),
          o: row.open,
          h: row.high,
          l: row.low,
          c: row.close,
          v: 5000,
        })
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
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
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
            equity: '10000',
            cash: options.cash ?? '10000',
            buying_power: options.cash ?? '10000',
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
      return yield* runMacroV3Shadow(['--output', output, ...flags])
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.Fetch, fetchMock),
      // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

  return { run, calls, signalDate, executionDate }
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

test('Macro V3 CLI enforces shadow-only mode and closed inputs', () => {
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
  for (const rejected of [
    ['--mode', 'paper-submit'],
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
    failure(await unscoped.run(join(dir, 'unscoped.json'), flags), 'require a verified isolated shadow account')
    expect(unscoped.calls).toEqual([])

    const mismatched = mock({ scopedAccountId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' })
    failure(
      await mismatched.run(join(dir, 'mismatch.json'), flags),
      'Paper account ID does not match the expected account',
    )
    expect(await readdir(dir)).toEqual(['off-cadence.json'])
  }))
