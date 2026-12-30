import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { checkProperty } from '../testing/property-test-support'
import {
  ANNOTATED_CHART_BIT_DEPTH,
  ANNOTATED_CHART_COLOR_TYPE,
  ANNOTATED_CHART_HEIGHT,
  ANNOTATED_CHART_WIDTH,
  XENON_CHART_MAX_STOP_BPS,
  XENON_CHART_MIN_STOP_BPS,
  computeCausalSessionVwap,
  computeXenonBoundedExcursionPrice,
  inspectIndexedPng,
  renderXenonCandidateChart,
  type AnnotatedChartDirection,
  type XenonCandidateChartInput,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'

const visualBarArb = (minPrice = 5, maxPrice = 1_500): fc.Arbitrary<VisualBar> =>
  fc
    .record({
      base: fc.double({ min: minPrice, max: maxPrice, noNaN: true, noDefaultInfinity: true }),
      rangePct: fc.oneof(
        fc.constant(0), // flat zero-range tick (high === low)
        fc.double({ min: 0.0001, max: 0.04, noNaN: true, noDefaultInfinity: true }),
      ),
      openFrac: fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
      closeFrac: fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
      volume: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 5_000_000 })),
    })
    .map(({ base, rangePct, openFrac, closeFrac, volume }) => {
      const half = (base * rangePct) / 2
      const low = Math.max(0.01, base - half)
      const high = Math.max(low, base + half)
      const span = high - low
      return {
        minuteBeforeWindowEnd: 1,
        open: low + span * openFrac,
        high,
        low,
        close: low + span * closeFrac,
        volume,
      }
    })

const barSeriesArb = (minLength: number, maxLength: number): fc.Arbitrary<readonly VisualBar[]> =>
  fc
    .record({
      startPrice: fc.double({ min: 10, max: 800, noNaN: true, noDefaultInfinity: true }),
      steps: fc.array(
        fc.record({
          ret: fc.oneof(
            fc.double({ min: -0.02, max: 0.02, noNaN: true, noDefaultInfinity: true }),
            fc.double({ min: -0.35, max: 0.35, noNaN: true, noDefaultInfinity: true }), // gap
          ),
          wickPct: fc.oneof(
            fc.constant(0),
            fc.double({ min: 0.0005, max: 0.03, noNaN: true, noDefaultInfinity: true }),
          ),
          volume: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 2_000_000 })),
        }),
        { minLength, maxLength },
      ),
    })
    .map(({ startPrice, steps }) => {
      const bars: VisualBar[] = []
      const count = steps.length
      let prev = startPrice
      for (let i = 0; i < count; i++) {
        const step = steps[i]!
        const open = Math.max(0.5, prev)
        const close = Math.max(0.5, open * (1 + step.ret))
        const bodyHi = Math.max(open, close)
        const bodyLo = Math.min(open, close)
        const high = bodyHi * (1 + step.wickPct)
        const low = Math.max(0.01, bodyLo * (1 - step.wickPct))
        bars.push({ minuteBeforeWindowEnd: count - i, open, high, low, close, volume: step.volume })
        prev = close
      }
      return bars
    })

const directionArb: fc.Arbitrary<AnnotatedChartDirection> = fc.constantFrom('LONG', 'SHORT')

describe('annotated-chart-renderer property tests', () => {
  test('property: renderXenonCandidateChart produces valid deterministic <128KB 4-bit PNGs across extreme bar shapes and session breaks', () => {
    checkProperty(
      'annotated-chart-valid-deterministic-png',
      fc.property(
        barSeriesArb(1, 60),
        directionArb,
        fc.integer({ min: XENON_CHART_MIN_STOP_BPS, max: XENON_CHART_MAX_STOP_BPS }),
        fc.boolean(),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (bars, direction, stopBps, useSessionBreak, breakFrac, lookbackFrac) => {
          const n = bars.length
          const sessionStartIndex =
            useSessionBreak && n >= 2 ? Math.min(n - 1, Math.max(1, Math.floor(breakFrac * n))) : 0
          const lookbackStartIndex =
            sessionStartIndex + Math.min(n - 1 - sessionStartIndex, Math.floor(lookbackFrac * (n - sessionStartIndex)))
          const lookbackEndIndex = n - 1
          const refBar = bars[n - 1]!
          const referencePrice = refBar.close
          const stopOffset = (referencePrice * stopBps) / 10_000
          const stopPrice =
            direction === 'LONG' ? Math.max(0.001, referencePrice - stopOffset) : referencePrice + stopOffset
          if (direction === 'LONG' && !(stopPrice < referencePrice)) return
          if (direction === 'SHORT' && !(referencePrice < stopPrice)) return

          const sessionBars = bars.slice(sessionStartIndex)
          const vwapCurrent = computeCausalSessionVwap(sessionBars)
          const vwapSeries =
            sessionStartIndex > 0
              ? [...Array.from({ length: sessionStartIndex }, () => Number.NaN), ...vwapCurrent]
              : vwapCurrent

          const input = {
            referencePrice,
            ...(sessionStartIndex > 0 ? { sessionStartIndex } : {}),
            ...(sessionStartIndex === 0 ? { vwapSeries } : {}),
            direction,
            stopPrice,
            stopBps,
            lookbackStartIndex,
            lookbackEndIndex,
          }

          const first = Result.getOrThrow(renderXenonCandidateChart(bars, input))
          const second = Result.getOrThrow(renderXenonCandidateChart(bars, input))

          // Deterministic byte-for-byte output
          expect(first.pngHash).toBe(second.pngHash)
          expect(first.png.equals(second.png)).toBe(true)

          // Payload stays well under 128 KB Jev wire limit
          expect(first.byteLength).toBeLessThan(128_000)
          expect(Buffer.byteLength(first.dataBase64, 'utf8')).toBeLessThan(128_000)

          // Structural PNG decode + CRC32 + IDAT inflation verification
          const decoded = Result.getOrThrow(inspectIndexedPng(first.png))
          expect(decoded.width).toBe(ANNOTATED_CHART_WIDTH)
          expect(decoded.height).toBe(ANNOTATED_CHART_HEIGHT)
          expect(decoded.bitDepth).toBe(ANNOTATED_CHART_BIT_DEPTH)
          expect(decoded.colorType).toBe(ANNOTATED_CHART_COLOR_TYPE)
          expect(decoded.palette).toHaveLength(16)
          expect(decoded.chunkTypes).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND'])

          // All projected coordinates are finite and inside plot bounds
          const { plot, bars: projectedBars, referencePriceY, stopPriceY, targetPriceY } = first.projection
          expect(projectedBars).toHaveLength(n)
          for (const b of projectedBars) {
            expect(Number.isFinite(b.x)).toBe(true)
            expect(b.x).toBeGreaterThanOrEqual(plot.left)
            expect(b.x).toBeLessThanOrEqual(plot.right)
            expect(b.highY).toBeGreaterThanOrEqual(plot.top)
            expect(b.lowY).toBeLessThanOrEqual(plot.bottom)
            expect(b.highY).toBeLessThanOrEqual(b.lowY)
            expect(b.bodyTop).toBeLessThanOrEqual(b.bodyBottom)
          }
          expect(referencePriceY).not.toBeNull()
          expect(stopPriceY).not.toBeNull()
          expect(targetPriceY).not.toBeNull()
          expect(referencePriceY!).toBeGreaterThanOrEqual(plot.top)
          expect(referencePriceY!).toBeLessThanOrEqual(plot.bottom)
          expect(stopPriceY!).toBeGreaterThanOrEqual(plot.top)
          expect(stopPriceY!).toBeLessThanOrEqual(plot.bottom)
          expect(targetPriceY!).toBeGreaterThanOrEqual(plot.top)
          expect(targetPriceY!).toBeLessThanOrEqual(plot.bottom)
        },
      ),
    )
  })

  test('property: v60_focused produces valid deterministic <128KB PNGs with honest off-scale bracket panel invariants', () => {
    checkProperty(
      'annotated-chart-v60-focused-invariants',
      fc.property(
        barSeriesArb(1, 60),
        directionArb,
        fc.integer({ min: XENON_CHART_MIN_STOP_BPS, max: XENON_CHART_MAX_STOP_BPS }),
        fc.boolean(),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (bars, direction, stopBps, useSessionBreak, breakFrac, lookbackFrac) => {
          const n = bars.length
          const sessionStartIndex =
            useSessionBreak && n >= 2 ? Math.min(n - 1, Math.max(1, Math.floor(breakFrac * n))) : 0
          const lookbackStartIndex =
            sessionStartIndex + Math.min(n - 1 - sessionStartIndex, Math.floor(lookbackFrac * (n - sessionStartIndex)))
          const lookbackEndIndex = n - 1
          const refBar = bars[n - 1]!
          const referencePrice = refBar.close
          const stopOffset = (referencePrice * stopBps) / 10_000
          const stopPrice =
            direction === 'LONG' ? Math.max(0.001, referencePrice - stopOffset) : referencePrice + stopOffset
          if (direction === 'LONG' && !(stopPrice < referencePrice)) return
          if (direction === 'SHORT' && !(referencePrice < stopPrice)) return
          const targetPrice = computeXenonBoundedExcursionPrice(referencePrice, direction, stopBps)

          const sessionBars = bars.slice(sessionStartIndex)
          const vwapCurrent = computeCausalSessionVwap(sessionBars)
          const input: XenonCandidateChartInput = {
            referencePrice,
            ...(sessionStartIndex > 0 ? { sessionStartIndex } : { vwapSeries: vwapCurrent }),
            direction,
            stopPrice,
            stopBps,
            lookbackStartIndex,
            lookbackEndIndex,
            geometry: 'v60_focused',
            windowMinutes: Math.max(bars[0]!.minuteBeforeWindowEnd, n),
          }

          const first = Result.getOrThrow(renderXenonCandidateChart(bars, input))
          const second = Result.getOrThrow(renderXenonCandidateChart(bars, input))
          expect(first.pngHash).toBe(second.pngHash)
          expect(first.png.equals(second.png)).toBe(true)
          expect(first.byteLength).toBeLessThan(128_000)

          const decoded = Result.getOrThrow(inspectIndexedPng(first.png))
          expect(decoded.width).toBe(ANNOTATED_CHART_WIDTH)
          expect(decoded.height).toBe(ANNOTATED_CHART_HEIGHT)
          expect(decoded.bitDepth).toBe(ANNOTATED_CHART_BIT_DEPTH)
          expect(decoded.colorType).toBe(ANNOTATED_CHART_COLOR_TYPE)
          expect(decoded.chunkTypes).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND'])

          const { plot, minPrice, maxPrice, referencePriceY, stopPriceY, targetPriceY, bracketPanel } = first.projection
          expect(referencePriceY).not.toBeNull()
          expect(referencePriceY!).toBeGreaterThanOrEqual(plot.top)
          expect(referencePriceY!).toBeLessThanOrEqual(plot.bottom)

          if (bracketPanel === undefined) {
            expect(stopPriceY).not.toBeNull()
            expect(targetPriceY).not.toBeNull()
          } else {
            expect(bracketPanel.left).toBeGreaterThan(plot.right)
            expect(bracketPanel.viewportTopY).toBeLessThanOrEqual(bracketPanel.viewportBottomY)
            expect(bracketPanel.viewportTopY).toBeGreaterThanOrEqual(bracketPanel.top)
            expect(bracketPanel.viewportBottomY).toBeLessThanOrEqual(bracketPanel.bottom)
            expect(stopPriceY !== null).toBe(stopPrice >= minPrice && stopPrice <= maxPrice)
            expect(targetPriceY !== null).toBe(targetPrice >= minPrice && targetPrice <= maxPrice)
            if (direction === 'LONG') {
              expect(bracketPanel.targetPriceY).toBeLessThanOrEqual(bracketPanel.referencePriceY)
              expect(bracketPanel.referencePriceY).toBeLessThanOrEqual(bracketPanel.stopPriceY)
            } else {
              expect(bracketPanel.stopPriceY).toBeLessThanOrEqual(bracketPanel.referencePriceY)
              expect(bracketPanel.referencePriceY).toBeLessThanOrEqual(bracketPanel.targetPriceY)
            }
          }
        },
      ),
    )
  })

  test('property: causal session VWAP prefix is strictly invariant to appended future bars and prior-session values', () => {
    checkProperty(
      'annotated-chart-causal-vwap-invariance',
      fc.property(
        fc.array(visualBarArb(), { minLength: 1, maxLength: 30 }),
        fc.array(visualBarArb(), { minLength: 1, maxLength: 20 }),
        (prefix, future) => {
          const vPrefix = computeCausalSessionVwap(prefix)
          const vCombined = computeCausalSessionVwap([...prefix, ...future])
          expect(vPrefix).toHaveLength(prefix.length)
          expect(vCombined).toHaveLength(prefix.length + future.length)
          for (let i = 0; i < prefix.length; i++) {
            expect(vCombined[i]).toBe(vPrefix[i])
            expect(Number.isFinite(vPrefix[i])).toBe(true)
            expect(vPrefix[i]!).toBeGreaterThan(0)
          }
        },
      ),
    )
  })

  test('property: renderXenonCandidateChart fails closed on invalid brackets, out-of-range stopBps, or out-of-bounds indices', () => {
    const faultArb = fc.constantFrom(
      'inverted_stop',
      'stop_bps_too_low',
      'stop_bps_too_high',
      'lookback_before_session',
      'lookback_oob',
      'excursion_exceeds_limit',
    )

    checkProperty(
      'annotated-chart-fail-closed-invalid-inputs',
      fc.property(
        barSeriesArb(3, 12),
        directionArb,
        fc.integer({ min: XENON_CHART_MIN_STOP_BPS, max: XENON_CHART_MAX_STOP_BPS }),
        faultArb,
        (bars, direction, stopBps, fault) => {
          const n = bars.length
          const ref = bars[n - 1]!.close
          const validStop = direction === 'LONG' ? ref * (1 - stopBps / 10_000) : ref * (1 + stopBps / 10_000)

          const base = {
            referencePrice: ref,
            direction,
            stopPrice: validStop,
            stopBps,
            lookbackStartIndex: 1,
            lookbackEndIndex: n - 1,
          }

          let badInput: XenonCandidateChartInput = { ...base }
          switch (fault) {
            case 'inverted_stop':
              badInput = { ...base, stopPrice: direction === 'LONG' ? ref * 1.02 : ref * 0.98 }
              break
            case 'stop_bps_too_low':
              badInput = { ...base, stopBps: XENON_CHART_MIN_STOP_BPS - 1 }
              break
            case 'stop_bps_too_high':
              badInput = { ...base, stopBps: XENON_CHART_MAX_STOP_BPS + 1 }
              break
            case 'lookback_before_session':
              badInput = { ...base, sessionStartIndex: 2, lookbackStartIndex: 1 }
              break
            case 'lookback_oob':
              badInput = { ...base, lookbackEndIndex: n }
              break
            case 'excursion_exceeds_limit': {
              const excessive = computeXenonBoundedExcursionPrice(ref, direction, stopBps, 3.0)
              if (!(excessive > 0)) return
              badInput = { ...base, favorableExcursionPrice: excessive }
              break
            }
          }

          const rendered = renderXenonCandidateChart(bars, badInput)
          expect(Result.isFailure(rendered)).toBe(true)
        },
      ),
    )
  })
})
