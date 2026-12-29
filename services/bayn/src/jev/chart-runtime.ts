import { Data, Result } from 'effect'

import { sha256 } from '../hash'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import { renderNativeCandlesPng, type VisualBar } from './chart-evidence'

// Synthetic 30-bar chart from services/bayn/src/jev/fixtures/retained-v38/node-entry-equity.json.gz;
// its pinned Nix Node 24.11.1 (standard shared zlib 1.3.1) PNG digest is attested in
// services/bayn/src/jev/fixtures/retained-v38/node-build-parity.provenance.json.
export const pinnedChartPngGolden = {
  pinnedNode: '24.11.1',
  pinnedZlib: '1.3.1',
  bytes: 5386,
  pngSha256: '2b7041fb0838513eaacb7bf1ad9383d31d7b8649547a72d3fa92b179df52a02c',
  bars: Array.from(
    { length: 30 },
    (_, index): VisualBar => ({
      minuteBeforeWindowEnd: 30 - index,
      open: 100,
      high: index === 0 ? 105 : 101,
      low: index === 0 ? 95 : 99,
      close: 100,
      volume: 1000,
    }),
  ),
} as const

export interface ChartRuntimeIdentity {
  readonly executable: string
  readonly node: string | undefined
  readonly bun: string | undefined
  readonly arch: string
  readonly platform: string
  readonly zlib: string | undefined
  readonly sharedZlib: boolean | null
}

// The V59 annotated renderer uses a different indexed PNG and compression path.
export const pinnedXenonPng = {
  bytes: 1050,
  pngSha256: 'd82121b669f49be549de772e9d772eadcc113a350583bb0862f36a6d111bf88d',
} as const

export interface ChartRuntimeProbe {
  readonly xenon: { readonly bytes: number; readonly pngSha256: string }
  readonly runtime: ChartRuntimeIdentity
  readonly pngSha256: string
  readonly bytes: number
}

export class ChartRuntimeCompatibilityError extends Data.TaggedError('ChartRuntimeCompatibilityError')<{
  readonly message: string
  readonly runtime: ChartRuntimeIdentity
  readonly expectedPngSha256: string
  readonly actualPngSha256: string
  readonly expectedBytes: number
  readonly actualBytes: number
}> {}

const currentChartRuntimeIdentity = (): ChartRuntimeIdentity => {
  const sharedZlib = process.config.variables['node_shared_zlib']
  return {
    executable: process.execPath,
    node: process.versions['node'],
    bun: process.versions['bun'],
    arch: process.arch,
    platform: process.platform,
    zlib: process.versions['zlib'],
    sharedZlib: typeof sharedZlib === 'boolean' ? sharedZlib : null,
  }
}

let cachedDefaultProbe: ChartRuntimeProbe | undefined
const defaultChartRuntimeProbe = (): ChartRuntimeProbe => {
  if (cachedDefaultProbe !== undefined) return cachedDefaultProbe
  const bars = pinnedChartPngGolden.bars
  const png = renderNativeCandlesPng(bars)
  const chart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      direction: 'LONG',
      referencePrice: 100,
      stopPrice: 98.5,
      stopBps: 150,
      lookbackStartIndex: 0,
      lookbackEndIndex: 29,
      sessionStartIndex: 0,
    }),
  )
  cachedDefaultProbe = Object.freeze({
    runtime: currentChartRuntimeIdentity(),
    bytes: png.byteLength,
    pngSha256: sha256(png),
    xenon: Object.freeze({ bytes: chart.png.byteLength, pngSha256: sha256(chart.png) }),
  })
  return cachedDefaultProbe
}

export const checkPinnedChartPngRuntime = (
  probe: () => ChartRuntimeProbe = defaultChartRuntimeProbe,
): Result.Result<ChartRuntimeProbe, ChartRuntimeCompatibilityError> => {
  const observed = probe()
  for (const [name, expected, actual] of [
    ['native', pinnedChartPngGolden, observed],
    ['Xenon V59', pinnedXenonPng, observed.xenon],
  ] as const) {
    if (actual.pngSha256 === expected.pngSha256 && actual.bytes === expected.bytes) continue
    return Result.fail(
      new ChartRuntimeCompatibilityError({
        message:
          `Runtime chart PNG compression differs from Bayn's pinned Nix Node ${pinnedChartPngGolden.pinnedNode} ` +
          `(standard shared zlib ${pinnedChartPngGolden.pinnedZlib}) for ${name}. ` +
          `Retained Jev chart receipts require pngSha256=${expected.pngSha256} bytes=${expected.bytes}, ` +
          `received pngSha256=${actual.pngSha256} bytes=${actual.bytes} with zlib ${observed.runtime.zlib}. ` +
          'Run the compiled command with the repository-pinned Node build via `nix develop`.',
        runtime: observed.runtime,
        expectedPngSha256: expected.pngSha256,
        actualPngSha256: actual.pngSha256,
        expectedBytes: expected.bytes,
        actualBytes: actual.bytes,
      }),
    )
  }
  return Result.succeed(observed)
}
