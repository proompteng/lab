import { Result } from 'effect'

import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'

export const buildLongStopTarget = (
  quoteTransform: (
    bid: number,
    stopPrice: number,
  ) => {
    readonly feed?: 'iex' | 'sip'
    readonly bidPrice: number
    readonly askPrice: number
    readonly bidSize?: number
    readonly askSize?: number
  },
) => {
  const held = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
  if (held.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const plan = Result.getOrThrow(jevManagedExitPlan(held.portfolio))
  const observedAt = held.observation.payload.observedAt
  const query = Result.getOrThrow(
    jevPricingQuery(
      held.draft,
      held.protocol,
      held.snapshot.manifest.calendar,
      observedAt,
      ['AAPL'],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(held.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 })
  const stopPrice = Number(plan.levels.stopPriceMicros) / 1_000_000
  const nextRaw = {
    ...raw,
    quotes: raw.quotes.map((quote) => {
      const next = quoteTransform(quote.bidPrice, stopPrice)
      return {
        ...quote,
        ...(next.feed === undefined ? {} : { feed: next.feed }),
        bidPrice: next.bidPrice,
        askPrice: next.askPrice,
        ...(next.bidSize === undefined ? {} : { bidSize: next.bidSize }),
        ...(next.askSize === undefined ? {} : { askSize: next.askSize }),
      }
    }),
  }
  const snapshot = streamingFixtureFromRaw(nextRaw, query).snapshot
  const target = Result.getOrThrow(
    decideJevExit({
      cycleId: held.draft.identity.cycleId,
      sessionDate: held.snapshot.manifest.sessionDate,
      protocol: held.protocol,
      portfolio: held.portfolio,
      observedAt,
      trigger: {
        reason: JevExitReason.ProtectiveStop,
        manifest: snapshot.manifest,
        rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
      },
    }),
  )
  return { plan, target }
}
