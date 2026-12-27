import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { currentEquityUniverse, intradaySourceTopics } from '../../strategy/intraday-market'
import { assertSipEquityMarketProfile, sipEquityMarketProfile } from './market-profile'
import { EquityCutFeed, SipDelayClass, sipTopics } from './provenance'
import { sipUniverse } from './universe'

const { profileHash, ...material } = sipEquityMarketProfile

test('the standalone SIP profile binds the consolidated feed, all three topics, and the canonical universe', () => {
  expect(material).toMatchObject({
    market: 'EQUITY',
    feed: EquityCutFeed.Sip,
    delayClass: SipDelayClass.RealTimeConsolidated,
    universeId: sipUniverse.id,
    universeSymbolHash: sipUniverse.symbolHash,
    sourceTopics: sipTopics,
  })
  expect(Object.isFrozen(sipEquityMarketProfile)).toBe(true)
  expect(Object.isFrozen(sipEquityMarketProfile.sourceTopics)).toBe(true)
  expect(profileHash).toMatch(/^[a-f0-9]{64}$/)
  expect(profileHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  expect(Result.getOrThrow(assertSipEquityMarketProfile({ profileHash, ...material }))).toBe(sipEquityMarketProfile)
})

test.each([
  ['IEX feed', { feed: EquityCutFeed.Iex }],
  ['delayed SIP feed', { feed: 'delayed_sip' }],
  ['mislabeled delay class', { delayClass: 'real_time_exchange_only' }],
  ['wrong universe id', { universeId: currentEquityUniverse.id }],
  ['wrong universe hash', { universeSymbolHash: currentEquityUniverse.symbolHash }],
  ['IEX quote topic', { sourceTopics: { ...sipTopics, quotes: intradaySourceTopics.quotes } }],
  ['swapped SIP topics', { sourceTopics: { ...sipTopics, quotes: sipTopics.trades } }],
  ['unknown material', { fallbackFeed: EquityCutFeed.Iex }],
] as const)('rejects %s even with a matching hash for the modified material', (_label, change) => {
  const changed = { ...material, ...change }
  expect(
    Result.isFailure(
      assertSipEquityMarketProfile({ ...changed, profileHash: Result.getOrThrow(canonicalHashV1Result(changed)) }),
    ),
  ).toBe(true)
})

test('rejects a missing or incorrect profile hash', () => {
  expect(Result.isFailure(assertSipEquityMarketProfile(material))).toBe(true)
  expect(Result.isFailure(assertSipEquityMarketProfile({ ...material, profileHash: '0'.repeat(64) }))).toBe(true)
})
