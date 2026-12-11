import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Clock, ConfigProvider, Effect, FileSystem, References } from 'effect'
import { HttpClient } from 'effect/http'
import { sha256 } from '@/src/hash'
import { readHistoricalChunk, readHistoricalDataset } from '@/src/market-data/alpaca-history/dataset'
import {
  historyFixtureCredentials,
  historyFixtureRequest,
  paginatedHistoryFixtureHttp,
} from '@/src/market-data/alpaca-history/history-fixture.test-support'
import { backfillAlpacaHistory } from '@/tools/market-data/backfill'

const serialModule = process.argv[2]
assert(serialModule !== undefined, 'Usage: benchmark-history-acquisition <serial backfill module>')
const { backfillAlpacaHistory: serial }: { backfillAlpacaHistory: typeof backfillAlpacaHistory } = await import(
  pathToFileURL(resolve(serialModule)).href
)

const measure = (capture: typeof backfillAlpacaHistory) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const clock = yield* Clock.Clock
    const retrievedAt = Date.parse('2026-09-11T13:30:00Z')
    const retrievedAtNanos = BigInt(retrievedAt) * 1_000_000n
    const fixtureClock: Clock.Clock = {
      currentTimeMillis: Effect.succeed(retrievedAt),
      currentTimeMillisUnsafe: () => retrievedAt,
      currentTimeNanos: Effect.succeed(retrievedAtNanos),
      currentTimeNanosUnsafe: () => retrievedAtNanos,
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      sleep: (duration) => clock.sleep(duration),
    }
    const requests: string[] = []
    let pending = 0
    let peak = 0
    const http = HttpClient.make((request, url) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          requests.push(url.href)
          pending += 1
          peak = Math.max(peak, pending)
        }),
        () =>
          Effect.sleep(url.pathname.endsWith('/calendar') ? 0 : url.pathname.endsWith('/bars') ? 160 : 40).pipe(
            Effect.andThen(paginatedHistoryFixtureHttp.execute(request)),
          ),
        () =>
          Effect.sync(() => {
            pending -= 1
          }),
      ),
    )

    const start = yield* Clock.monotonicTimeNanos
    const captureResult = yield* capture(historyFixtureRequest, directory).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(Clock.Clock, fixtureClock),
      Effect.provideService(References.MinimumLogLevel, 'Warn'),
    )
    const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - start) / 1_000_000

    const dataset = yield* readHistoricalDataset(directory, captureResult.datasetId)
    let pages = 0
    for (const chunk of dataset.manifest.chunks) {
      const { provenance } = yield* readHistoricalChunk(dataset, chunk)
      for (const page of provenance.pageReceipts) {
        const body = yield* fs.readFileString(`${directory}/pages/${chunk.queryHash}/${page.bodyPath}`)
        assert.equal(sha256(body), page.rawTextHash)
        pages += 1
      }
    }
    assert.equal(captureResult.records, 420)
    assert.equal(pages, 26)
    assert.equal(requests.length, pages + 1)
    return { elapsedMs, manifest: dataset.manifestText, requests: requests.toSorted(), peak, ...captureResult }
  }).pipe(Effect.scoped)

const stats = (times: number[]) => {
  const sorted = times.toSorted((a, b) => a - b)
  return { medianMs: sorted[Math.floor(sorted.length / 2)], minMs: sorted[0], maxMs: sorted.at(-1) }
}

NodeRuntime.runMain(
  Effect.gen(function* () {
    const serialTimes: number[] = []
    const concurrentTimes: number[] = []
    let fixtureId: string | undefined
    for (let sample = 0; sample <= 5; sample += 1) {
      const [before, after] =
        sample % 2 === 0
          ? yield* Effect.all([measure(serial), measure(backfillAlpacaHistory)])
          : yield* Effect.all([measure(backfillAlpacaHistory), measure(serial)]).pipe(
              Effect.map(([candidate, baseline]) => [baseline, candidate] as const),
            )
      assert.deepEqual(after.requests, before.requests)
      assert.equal(after.manifest, before.manifest)
      assert.equal(fixtureId ?? before.datasetId, after.datasetId)
      assert.equal(before.peak, 1)
      assert.equal(after.peak, 3)
      fixtureId = after.datasetId
      if (sample > 0) {
        serialTimes.push(before.elapsedMs)
        concurrentTimes.push(after.elapsedMs)
      }
    }
    yield* Effect.logInfo({
      serial: stats(serialTimes),
      concurrent: stats(concurrentTimes),
      runsPerArm: serialTimes.length,
      pagesPerRun: 26,
      rowsPerRun: 420,
      datasetId: fixtureId,
    })
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, historyFixtureCredentials),
    // @effect-diagnostics-next-line strictEffectProvide:off -- this CLI owns the platform layer for temporary datasets
    Effect.provide(NodeServices.layer),
  ),
)
