import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import {
  defaultIntersessionLiquidityReversalPolicy,
  evaluateIntersessionExit,
  planIntersessionReversalEntries,
  type CompletedSessionBarSummary,
} from '@/src/strategy/intersession-liquidity-reversal'
import {
  computeBlockBootstrap,
  computeDeflatedSharpe,
  forEachGzipLine,
  reversalTradeEconomics,
  iexUniversePriority,
  isMaskedSymbolDate,
  parseCalendarFile,
  parseSessionBounds,
  resample1mTo5m,
  runBacktest,
  shouldReplaceIexBar,
  type CompactSessionBars,
  type LoadedPanel,
  type SessionBounds,
} from './evaluate-intersession-liquidity-reversal'

describe('evaluate-intersession-liquidity-reversal helpers', () => {
  test('reads complete compressed evidence and rejects a mismatched receipt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bayn-islr-'))
    const path = join(directory, 'test.tsv.gz')
    const rows: string[] = []
    try {
      const compressed = gzipSync('symbol\tvalue\nAAPL\t1\nNVDA\t2')
      writeFileSync(path, compressed)
      const file = { path, bytes: compressed.length, sha256: createHash('sha256').update(compressed).digest('hex') }
      await forEachGzipLine(file, true, (row) => rows.push(row))
      expect(rows).toEqual(['AAPL\t1', 'NVDA\t2'])
      await expect(forEachGzipLine({ ...file, bytes: file.bytes + 1 }, false, () => {})).rejects.toThrow()
      await expect(forEachGzipLine({ ...file, sha256: '0'.repeat(64) }, false, () => {})).rejects.toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('converts America/New_York EST, EDT, and half-day close bounds exactly', () => {
    const winter = parseSessionBounds({ date: '2026-01-15', open: '09:30', close: '16:00' })
    expect(new Date(winter.openEpochSec * 1000).toISOString()).toBe('2026-01-15T14:30:00.000Z')
    expect(new Date(winter.closeEpochSec * 1000).toISOString()).toBe('2026-01-15T21:00:00.000Z')
    expect(winter.sessionMinutes).toBe(390)

    const summer = parseSessionBounds({ date: '2026-07-15', open: '09:30', close: '16:00' })
    expect(new Date(summer.openEpochSec * 1000).toISOString()).toBe('2026-07-15T13:30:00.000Z')
    expect(new Date(summer.closeEpochSec * 1000).toISOString()).toBe('2026-07-15T20:00:00.000Z')
    expect(summer.sessionMinutes).toBe(390)

    const halfDay = parseSessionBounds({ date: '2026-11-27', open: '09:30', close: '13:00' })
    expect(new Date(halfDay.openEpochSec * 1000).toISOString()).toBe('2026-11-27T14:30:00.000Z')
    expect(new Date(halfDay.closeEpochSec * 1000).toISOString()).toBe('2026-11-27T18:00:00.000Z')
    expect(halfDay.sessionMinutes).toBe(210)
  })

  test('parses both array and { response } calendar formats', () => {
    const arr = [{ date: '2023-12-29', open: '09:30', close: '16:00' }]
    expect(parseCalendarFile(arr)).toEqual(arr)
    expect(parseCalendarFile({ query: {}, response: arr })).toEqual(arr)
    expect(() => parseCalendarFile({ bad: true })).toThrow()
  })

  test('marks turnover and slippage from the actual short cover with whole shares', () => {
    const loss = reversalTradeEconomics({ symbol: 'AAPL', shares: 100, side: 'SHORT' }, 100, 105, true)
    expect(loss).toEqual({ pnl: -500, turn: 20_500, stopSlip: 5.25, fee: 0.24 })
    const gain = reversalTradeEconomics({ symbol: 'AAPL', shares: 100, side: 'LONG' }, 100, 105, false)
    expect(gain).toEqual({ pnl: 500, turn: 20_500, stopSlip: 0, fee: 0.25 })
    expect(() => reversalTradeEconomics({ symbol: 'AAPL', shares: 1.5, side: 'LONG' }, 100, 105, false)).toThrow()
  })

  test('enforces META masking before 2022-06-09 and prefers IEX v3 over v2', () => {
    expect(isMaskedSymbolDate('META', '2022-06-08')).toBe(true)
    expect(isMaskedSymbolDate('META', '2022-06-09')).toBe(false)
    expect(isMaskedSymbolDate('AAPL', '2022-06-08')).toBe(false)

    expect(iexUniversePriority('torghut-core-equity-v3')).toBeGreaterThan(iexUniversePriority('torghut-core-equity-v2'))
    expect(shouldReplaceIexBar(1, 2)).toBe(true)
    expect(shouldReplaceIexBar(2, 1)).toBe(false)
  })

  test('block bootstrap and DSR are deterministic under fixed seed', () => {
    const returns = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? -15 : 40))
    const b1 = computeBlockBootstrap(returns, 10, 500, 42)
    const b2 = computeBlockBootstrap(returns, 10, 500, 42)
    expect(b1).toEqual(b2)
    expect(b1.pPositive).toBeGreaterThan(0.95)

    const dsr = computeDeflatedSharpe(returns, 75)
    expect(dsr.sharpeAnnualized).toBeGreaterThan(0)
    expect(dsr.dsr).toBeGreaterThan(0)
    expect(dsr.dsr).toBeLessThanOrEqual(1)
  })

  test('runBacktest matches direct planIntersessionReversalEntries + evaluateIntersessionExit on synthetic panel', () => {
    const dates: string[] = []
    const bounds: SessionBounds[] = []
    const barsByDaySym = new Map<string, CompactSessionBars>()
    const history: CompletedSessionBarSummary[] = []
    let prevClose = 100

    for (let di = 0; di < 18; di++) {
      const date = new Date(Date.UTC(2025, 0, 2 + di)).toISOString().slice(0, 10)
      dates.push(date)
      bounds.push(parseSessionBounds({ date, open: '09:30', close: '16:00' }))
      const nBars = 78
      const opens = new Float64Array(nBars)
      const highs = new Float64Array(nBars)
      const lows = new Float64Array(nBars)
      const closes = new Float64Array(nBars)
      const volumes = new Float64Array(nBars).fill(100_000)
      const valid = new Uint8Array(nBars).fill(1)

      // Day 15 drops -4% intraday (triggers LONG fade on Day 16!)
      const open = prevClose
      const close = di === 15 ? open * 0.96 : di === 16 ? open * 1.02 : open
      for (let t = 0; t < nBars; t++) {
        opens[t] = t === 0 ? open : t === 77 ? close : open
        closes[t] = t === 77 ? close : open
        highs[t] = Math.max(open, close) * (di === 15 ? 1.001 : 1.01)
        lows[t] = Math.min(open, close) * (di === 15 ? 0.999 : 0.99)
      }
      if (di === 16) {
        for (let t = 1; t < 77; t++) {
          opens[t] = open
          closes[t] = open * 1.02
          highs[t] = open * 1.025
          lows[t] = open * 0.995
        }
        opens[77] = close
      }

      barsByDaySym.set(`${String(di)}|AAPL`, { nBars, opens, highs, lows, closes, volumes, valid })
      barsByDaySym.set(`${String(di)}|SPY`, { nBars, opens, highs, lows, closes, volumes, valid })
      if (di < 16) {
        history.push({
          sessionDate: date,
          open,
          high: Math.max(...highs),
          low: Math.min(...lows),
          close,
        })
      }
      prevClose = close
    }

    const panel: LoadedPanel = { dates, bounds, barMinutes: 5, barsByDaySym }
    const summary = runBacktest({ label: 'synthetic', panel, policy: defaultIntersessionLiquidityReversalPolicy })
    expect(summary.trades).toBe(1)
    expect(summary.longTrades).toBe(1)
    expect(summary.shortTrades).toBe(0)

    const directPlan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: dates[16]!,
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: history },
      observations: [{ symbol: 'AAPL', referencePrice: 96, priorWindowDollarVolumeUsd: 9_600_000 }],
    })
    expect(directPlan.entries).toHaveLength(1)
    const entry = directPlan.entries[0]!
    const d16 = barsByDaySym.get('16|AAPL')!
    const exit = evaluateIntersessionExit({
      side: entry.side,
      stopPrice: entry.stopPrice,
      entryMinute: 1,
      flattenMinute: 77,
      bars: Array.from({ length: 78 }, (_, i) => ({
        open: d16.opens[i]!,
        high: d16.highs[i]!,
        low: d16.lows[i]!,
        close: d16.closes[i]!,
      })),
    })
    expect(exit.reason).toBe('HARD_FLAT')
    expect(exit.exitPrice).toBeCloseTo(96 * 1.02, 6)

    const replay = () => runBacktest({ label: 'missing evidence', panel, dateMax: dates[16]! })
    d16.opens[1] = 102
    const missed = replay()
    expect(missed.coverage).toMatchObject({ planned: 1, limitMissed: 1, priced: 0 })
    expect(missed.scope).toBe('NO_PRICED_PAIRS')
    expect(missed.costGrid).toEqual({})
    expect(missed.yearlyAt2bp).toEqual({})
    expect(missed.dailyNet2bp).toHaveLength(0)
    d16.opens[1] = 96
    d16.valid[20] = 0
    expect(replay().coverage.monitoringGap).toBe(1)
    d16.valid[20] = 1
    d16.volumes[0] = 0
    expect(replay().coverage.planned).toBe(0)
    d16.volumes[0] = 100_000

    // Repeat each complete five-minute input for a minute grid with an early close.
    const minuteBars = new Map<string, CompactSessionBars>()
    const expand = (x: Float64Array) => Float64Array.from({ length: 210 }, (_, i) => x[Math.floor(i / 5)]!)
    for (const [key, bars] of barsByDaySym) {
      const closes = expand(bars.closes)
      closes[209] = bars.closes[77]!
      minuteBars.set(key, {
        nBars: 210,
        opens: expand(bars.opens),
        closes,
        highs: expand(bars.highs),
        lows: expand(bars.lows),
        volumes: expand(bars.volumes),
        valid: new Uint8Array(210).fill(1),
      })
    }
    const minutes: LoadedPanel = {
      dates,
      bounds: dates.map((date) => parseSessionBounds({ date, open: '09:30', close: '13:00' })),
      barMinutes: 1,
      barsByDaySym: minuteBars,
    }
    const prefix = 'AAPL|' + dates[16]! + '|'
    const book = { bid: 95.99, ask: 96.01, lastBid: 95.99, lastAsk: 96.01, medSpreadBps: 2.1 }
    const quotes1m = new Map([[prefix + '5', book]])
    const minuteReplay = () =>
      runBacktest({
        label: 'minute book',
        panel: minutes,
        dateMax: dates[16]!,
        quoteMode: 'quote_1m_iex',
        enforceSpreadGuard: true,
        quotes1m,
      })
    expect(minuteReplay().coverage.planned).toBe(0)
    quotes1m.set(prefix + '4', book)
    expect(minuteReplay().coverage.exitUnavailable).toBe(1)
    quotes1m.set(prefix + '205', book)
    expect(minuteReplay().coverage.priced).toBe(1)
    const full = { ...book, bidSz: entry.shares, askSz: entry.shares }
    const hft5sQuotes = new Map([
      [prefix + '300', full],
      [prefix + '12300', { ...full, bidSz: entry.shares - 1 }],
    ])
    const fiveReplay = () =>
      runBacktest({
        label: 'five second book',
        panel: minutes,
        dateMax: dates[16]!,
        quoteMode: 'hft_5s_tob',
        hft5sQuotes,
      })
    expect(fiveReplay().coverage.exitDepth).toBe(1)
    hft5sQuotes.set(prefix + '300', { ...full, askSz: entry.shares - 1 })
    expect(fiveReplay().coverage.entryDepth).toBe(1)
    const opening = minuteBars.get('16|AAPL')!
    opening.valid[2] = 0
    expect(
      runBacktest({ label: 'incomplete bin', panel: resample1mTo5m(minutes), dateMax: dates[16]! }).coverage.planned,
    ).toBe(0)
  })
})
