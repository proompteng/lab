import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { makeOwnedJevObservation, reproduceJevCandidateObservation } from '../../jev/observation'
import { makeJevEntryQuery } from '../../jev/observation-query'
import { candidateJevProtocolV59Document, decodeChartJevProtocol } from '../../jev/protocol'
import { v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'
import { compactStreamingProjection } from './query-cut'
import {
  constructStreamingSnapshot,
  hftOfiBucketsForSnapshot,
  isOwnedMarketSnapshot,
  trailing5sTradeBucketsForSnapshot,
} from './snapshot'

const protocol = Result.getOrThrow(decodeChartJevProtocol(candidateJevProtocolV59Document))
const observedAt = '2026-09-04T13:32:01.000Z'
const { calendar, sessionDate, archiveWatermarks } = streamingFixtureRequest()
const query = makeJevEntryQuery({
  protocol,
  calendar,
  sessionDate,
  observedAtMs: Date.parse(observedAt),
  candidates: ['NVDA'],
})

const entrySnapshot = (ingestedAt = observedAt) => {
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks })
  const quote = raw.quotes.find((row) => row.symbol === 'NVDA')
  const trade = raw.trades.find((row) => row.symbol === 'NVDA')
  if (quote === undefined || trade === undefined) throw new Error('Missing NVDA fixture')
  const first = { sourceOffset: '0', eventAt: '2026-09-04T13:31:54.500Z', ingestedAt }
  const second = { sourceOffset: '1', eventAt: '2026-09-04T13:31:59.999999999Z', ingestedAt: query.rangeEndAt }
  const { cut } = streamingFixtureFromRaw(
    {
      bars: raw.bars,
      quotes: [
        { ...quote, ...first, bidSize: 90 },
        { ...quote, ...second },
        { ...quote, sourceOffset: '2' },
      ],
      trades: [
        { ...trade, ...first, price: 99 },
        { ...trade, ...second },
        { ...trade, sourceOffset: '2' },
      ],
    },
    query,
  )
  const projection = Result.getOrThrow(compactStreamingProjection(cut, query))
  return Result.getOrThrow(constructStreamingSnapshot(structuredClone({ ...cut, projection }), query))
}

test('v59 retains the trailing trade range but not the completed order flow on the same compacted entry cut', () => {
  const snapshot = entrySnapshot()
  expect(snapshot.quotes).toHaveLength(1)
  expect(snapshot.trades).toHaveLength(1)
  const flow = hftOfiBucketsForSnapshot(snapshot)
  if (flow === undefined) throw new Error('Missing completed flow')
  expect(flow['NVDA']?.quoteBuckets.map((q) => [q.bucketStartAt, q.cksOfiAtoms])).toEqual([
    ['2026-09-04T13:31:50.000Z', '0'],
    ['2026-09-04T13:31:55.000Z', '10000000000'],
  ])
  expect(flow['NVDA']?.tradeBuckets.map((t) => [t.bucketStartAt, t.uptickVolumeAtoms])).toEqual([
    ['2026-09-04T13:31:50.000Z', '0'],
    ['2026-09-04T13:31:55.000Z', '10000000000'],
  ])
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const input = {
    cycleId: 'a'.repeat(64),
    authorityGenerationHash: 'b'.repeat(64),
    portfolio,
    protocol,
    snapshot,
    ...v59SessionFixture(
      protocol.candidateSymbols,
      portfolio.brokerState.account.accountId,
      observedAt,
      Date.parse(query.rangeStartAt),
      true,
    ),
  }
  const observation = Result.getOrThrow(makeOwnedJevObservation(input))
  expect(observation.payload).not.toHaveProperty('hftOfiBuckets')
  expect(observation.payload.trailing5sTradeBuckets?.['NVDA']).toEqual({
    bucketStartAt: '2026-09-04T13:31:55.000Z',
    bucketEndAt: '2026-09-04T13:32:00.000Z',
    highPriceMicros: '100000000',
    lowPriceMicros: '100000000',
    closePriceMicros: '100000000',
    tradeCount: 1,
  })
  const replay = Result.getOrThrow(reproduceJevCandidateObservation(JSON.parse(JSON.stringify(observation.payload))))
  expect(replay.contentHash).toBe(observation.verified.contentHash)
  expect(hftOfiBucketsForSnapshot(replay.snapshot)).toBeUndefined()
  expect(trailing5sTradeBucketsForSnapshot(replay.snapshot)).toEqual(observation.payload.trailing5sTradeBuckets)
  expect(isOwnedMarketSnapshot(replay.snapshot)).toBe(false)
  const explicit = Result.getOrThrow(makeOwnedJevObservation({ ...input, hftOfiBuckets: flow }))
  expect(explicit.payload.hftOfiBuckets).toEqual(flow)
  expect(explicit.verified.contentHash).not.toBe(observation.verified.contentHash)
})

test('owned order flow cannot be changed through a bucket reference or copied to another snapshot', () => {
  const snapshot = entrySnapshot()
  const flow = hftOfiBucketsForSnapshot(snapshot)?.['NVDA']
  if (flow === undefined) throw new Error('Missing completed flow')
  expect(isOwnedMarketSnapshot(snapshot)).toBe(true)
  expect(Reflect.set(flow.quoteBuckets[1], 'cksOfiAtoms', '0')).toBe(false)
  expect(Reflect.set(flow.tradeBuckets[1], 'uptickVolumeAtoms', '0')).toBe(false)
  expect(hftOfiBucketsForSnapshot({ ...snapshot })).toBeUndefined()
})

test('a future ingestion hidden by compaction cannot supply the next quote delta or trade sign', () => {
  const onTime = entrySnapshot()
  const snapshot = entrySnapshot('2026-09-04T13:32:01.000000001Z')
  expect(snapshot.manifest.snapshotId).toBe(onTime.manifest.snapshotId)
  expect(trailing5sTradeBucketsForSnapshot(snapshot)).toEqual(trailing5sTradeBucketsForSnapshot(onTime))
  expect(hftOfiBucketsForSnapshot(snapshot)).toBeUndefined()
})
