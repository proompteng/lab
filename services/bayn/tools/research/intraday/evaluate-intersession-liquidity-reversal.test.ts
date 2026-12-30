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
} from '../../../src/strategy/intersession-liquidity-reversal'
import {
  computeBlockBootstrap,
  computeDeflatedSharpe,
  forEachGzipLine,
  computeEffectiveDatedRegulatoryFeeUsd,
  iexUniversePriority,
  isMaskedSymbolDate,
  parseCalendarFile,
  parseSessionBounds,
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

  test('applies effective-dated SEC, TAF, and CAT regulatory fees accurately', () => {
    // 2022: SEC=0.229bp, TAF=$0.000166/sh, CAT=0
    const f2022 = computeEffectiveDatedRegulatoryFeeUsd(100_000, 1000, 2000, '2022-05-01')
    expect(f2022).toBeCloseTo(2.29 + 0.166, 6)

    // 2024-06: SEC=0.278bp, TAF=$0.000166/sh, CAT=$0.000035/sh
    const f2024 = computeEffectiveDatedRegulatoryFeeUsd(100_000, 1000, 2000, '2024-06-01')
    expect(f2024).toBeCloseTo(2.78 + 0.166 + 0.07, 6)

    // 2026-11: SEC=0.2062bp, TAF=0 (Q4 2026), CAT=$0.000035/sh
    const f2026 = computeEffectiveDatedRegulatoryFeeUsd(100_000, 1000, 2000, '2026-11-01')
    expect(f2026).toBeCloseTo(2.062 + 0 + 0.07, 6)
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
      fallbackPrice: entry.stopPrice,
    })
    expect(exit.reason).toBe('HARD_FLAT')
    expect(exit.exitPrice).toBeCloseTo(96 * 1.02, 6)
  })
})
