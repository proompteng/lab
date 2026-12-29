import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'

test('production Node V8 runtime executes v59 Xenon filter, basket policy, and envProxyFetchLayer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-v59-node-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    const entry = join(directory, 'probe.ts')
    await writeFile(
      entry,
      `
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { envProxyFetchLayer } from ${JSON.stringify(join(import.meta.dir, '../env-proxy-fetch.ts'))}
import {
  applyV59BasketHedgePolicy,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
} from ${JSON.stringify(join(import.meta.dir, './v59-xenon-jev-questions.ts'))}
import { isRollingXenonMinute } from ${JSON.stringify(join(import.meta.dir, '../strategy/xenon-intraday-core/policy.ts'))}

const main = async () => {
  const fetchImpl = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* FetchHttpClient.Fetch
      }).pipe(Effect.provide(envProxyFetchLayer)),
    ),
  )
  const basket = applyV59BasketHedgePolicy({
    orders: [],
    decisionsBySymbol: {},
    equityUsd: 100_000,
    minOrderNotionalUsd: 3_000,
  })
  process.stdout.write(
    JSON.stringify({
      status: 'OK',
      nodeVersion: process.version,
      usesWrappedFetch: fetchImpl !== globalThis.fetch,
      v59PolicyHash: v59XenonJevPolicyHash,
      v59CompleteHashLength: v59XenonJevCompletePolicyHash.length,
      halfDay165: isRollingXenonMinute(165, 210),
      halfDay180: isRollingXenonMinute(180, 210),
      admittedCount: basket.admittedOrders.length,
    }),
  )
}
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
`,
    )
    const built = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      outdir: directory,
      naming: 'probe.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'v59 Node runtime probe failed to compile')
    const child = Bun.spawn(['node', join(directory, 'probe.mjs')], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
      expect(JSON.parse(stdout)).toMatchObject({
        status: 'OK',
        usesWrappedFetch: true,
        v59PolicyHash: '77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4',
        v59CompleteHashLength: 64,
        halfDay165: true,
        halfDay180: false,
        admittedCount: 0,
      })
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test('production Node V8 runtime matches Bun pixels for V60 sparse chart and preserves V59 pinned hash', async () => {
  const { inflateSync } = await import('node:zlib')
  const { Result } = await import('effect')
  const { ANNOTATED_CHART_HEIGHT, ANNOTATED_CHART_WIDTH, renderXenonCandidateChart } = await import(
    './annotated-chart-renderer'
  )
  const { sha256 } = await import('../hash')

  const sparseMinutes = [120, 119, 118, 95, 94, 70, 69, 40, 39, 38, 12, 11]
  const bars = sparseMinutes.map((minuteBeforeWindowEnd, i) => ({
    minuteBeforeWindowEnd,
    open: 100 + i * 0.08,
    high: 100.2 + i * 0.08,
    low: 99.85 + i * 0.08,
    close: 100.1 + i * 0.08,
    volume: i === 0 ? 120_000 : 10_000,
  }))
  const chartInput = {
    referencePrice: bars.at(-1)!.close,
    direction: 'LONG' as const,
    stopPrice: bars.at(-1)!.close * (1 - 150 / 10_000),
    stopBps: 150,
    lookbackStartIndex: 7,
    lookbackEndIndex: 11,
    geometry: 'v60' as const,
    windowMinutes: 120,
    lookbackStartMinuteBeforeWindowEnd: 40,
    lookbackEndMinuteBeforeWindowEnd: 1,
  }
  const bunChart = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
  const inflateScanlines = (png: Uint8Array) => {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
    let offset = 8
    const idat: Uint8Array[] = []
    while (offset + 12 <= png.byteLength) {
      const len = view.getUint32(offset, false)
      const kind = Buffer.from(png.subarray(offset + 4, offset + 8)).toString('ascii')
      if (kind === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + len))
      if (kind === 'IEND') break
      offset += 12 + len
    }
    return inflateSync(Buffer.concat(idat))
  }
  const bunPixelsHash = sha256(inflateScanlines(bunChart.png))

  const directory = await mkdtemp(join(tmpdir(), 'bayn-v60-chart-node-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    const entry = join(directory, 'probe.ts')
    await writeFile(
      entry,
      `
import { inflateSync } from 'node:zlib'
import { Result } from 'effect'
import { renderXenonCandidateChart } from ${JSON.stringify(join(import.meta.dir, './annotated-chart-renderer.ts'))}
import { checkPinnedChartPngRuntime } from ${JSON.stringify(join(import.meta.dir, './chart-runtime.ts'))}
import { sha256 } from ${JSON.stringify(join(import.meta.dir, '../hash.ts'))}

const bars = ${JSON.stringify(bars)}
const chartInput = ${JSON.stringify(chartInput)}
const runtime = Result.getOrThrow(checkPinnedChartPngRuntime())
const first = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
const second = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
const view = new DataView(first.png.buffer, first.png.byteOffset, first.png.byteLength)
let offset = 8
const idat: Uint8Array[] = []
while (offset + 12 <= first.png.byteLength) {
  const len = view.getUint32(offset, false)
  const kind = Buffer.from(first.png.subarray(offset + 4, offset + 8)).toString('ascii')
  if (kind === 'IDAT') idat.push(first.png.subarray(offset + 8, offset + 8 + len))
  if (kind === 'IEND') break
  offset += 12 + len
}
process.stdout.write(JSON.stringify({
  v59XenonPngSha256: runtime.xenon.pngSha256,
  v59XenonBytes: runtime.xenon.bytes,
  width: first.width,
  height: first.height,
  bitDepth: first.bitDepth,
  colorType: first.colorType,
  deterministic: first.pngHash === second.pngHash,
  nodePngSha256: first.pngHash,
  nodeBytes: first.byteLength,
  pixelsHash: sha256(inflateSync(Buffer.concat(idat))),
}))
`,
    )
    const built = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      outdir: directory,
      naming: 'probe.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'v60 chart Node probe failed to compile')
    const child = Bun.spawn(['node', join(directory, 'probe.mjs')], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
      expect(JSON.parse(stdout)).toMatchObject({
        v59XenonPngSha256: 'd82121b669f49be549de772e9d772eadcc113a350583bb0862f36a6d111bf88d',
        v59XenonBytes: 1050,
        width: ANNOTATED_CHART_WIDTH,
        height: ANNOTATED_CHART_HEIGHT,
        bitDepth: 4,
        colorType: 3,
        deterministic: true,
        pixelsHash: bunPixelsHash,
      })
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
