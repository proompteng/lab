import { Result } from 'effect'

import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../../hash'
import { MarketKind } from '../../instruments'
import {
  EquityCutFeed,
  SipAdmissionFailure,
  SipDelayClass,
  assertHomogeneousFeedCut,
  sipTopics,
  validateSipNbboQuote,
  type SipQuoteCut,
} from './provenance'
import { sipUniverse } from './universe'

const material = {
  schemaVersion: 'bayn.sip-equity-market-profile.v1',
  market: MarketKind.Equity,
  feed: EquityCutFeed.Sip,
  delayClass: SipDelayClass.RealTimeConsolidated,
  universeId: sipUniverse.id,
  universeSymbolHash: sipUniverse.symbolHash,
  sourceTopics: sipTopics,
} as const

/** Capture identity only; not a Jev protocol profile or an execution grant. */
export const sipEquityMarketProfile = Object.freeze({
  ...material,
  profileHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

export const assertSipEquityMarketProfile = (
  input: unknown,
): Result.Result<typeof sipEquityMarketProfile, SipAdmissionFailure> =>
  canonicalJsonEqualV1(input, sipEquityMarketProfile)
    ? Result.succeed(sipEquityMarketProfile)
    : Result.fail(new SipAdmissionFailure({ reason: 'schema', message: 'expected the canonical SIP equity profile' }))

export const validateSipEquityMarketQuote = (quote: { readonly feed: unknown }, cut: SipQuoteCut) =>
  assertHomogeneousFeedCut([quote], sipEquityMarketProfile.feed).pipe(
    Result.flatMap(() => validateSipNbboQuote(quote, cut)),
  )
