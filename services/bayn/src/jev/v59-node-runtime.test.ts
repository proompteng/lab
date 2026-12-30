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

test('Node V8 matches Bun palette and pixels for the sparse V60 and v60_focused charts', async () => {
  const { ANNOTATED_CHART_HEIGHT, ANNOTATED_CHART_WIDTH } = await import('./annotated-chart-renderer')
  const { renderFocusedSparseChart, renderSparseChart, sparseChartPixelsHash } =
    await import('./sparse-chart.test-support')
  const bunPixelsHash = sparseChartPixelsHash(renderSparseChart().png)
  const bunFocusedPixelsHash = sparseChartPixelsHash(renderFocusedSparseChart().png)
  const directory = await mkdtemp(join(tmpdir(), 'bayn-v60-chart-node-'))
  try {
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    const entry = join(directory, 'probe.ts')
    await writeFile(
      entry,
      `
import { renderFocusedSparseChart, renderSparseChart, sparseChartPixelsHash } from ${JSON.stringify(join(import.meta.dir, './sparse-chart.test-support.ts'))}
const first = renderSparseChart()
const second = renderSparseChart()
const focusedFirst = renderFocusedSparseChart()
const focusedSecond = renderFocusedSparseChart()
process.stdout.write(JSON.stringify({
  width: first.width,
  height: first.height,
  bitDepth: first.bitDepth,
  colorType: first.colorType,
  deterministic: first.pngHash === second.pngHash,
  pixelsHash: sparseChartPixelsHash(first.png),
  focusedDeterministic: focusedFirst.pngHash === focusedSecond.pngHash,
  focusedPixelsHash: sparseChartPixelsHash(focusedFirst.png),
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
        width: ANNOTATED_CHART_WIDTH,
        height: ANNOTATED_CHART_HEIGHT,
        bitDepth: 4,
        colorType: 3,
        deterministic: true,
        pixelsHash: bunPixelsHash,
        focusedDeterministic: true,
        focusedPixelsHash: bunFocusedPixelsHash,
      })
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
