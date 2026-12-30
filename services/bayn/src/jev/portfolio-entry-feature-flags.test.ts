import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  entryFeatureFlagsVersion,
  formatRecordedEntryFeatureFlags,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags/catalog'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPurpose } from './portfolio'

const at = '2026-09-04T16:01:00.000Z'

const observedOnly = formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }))
const tripleOnly = formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }))
const bothOn = formatRecordedEntryFeatureFlags(
  resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: true }),
)

describe('JevPortfolio entryFeatureFlags schema contract', () => {
  test('omits entryFeatureFlags for managed portfolios without recorded flags', () => {
    const { portfolio } = nativeJevFixture(JevPurpose.Manage, at, 'account')
    const decoded = decodeJevPortfolio(portfolio)
    expect(Result.isSuccess(decoded)).toBe(true)
    if (Result.isSuccess(decoded) && decoded.success.purpose === JevPurpose.Manage) {
      expect('entryFeatureFlags' in decoded.success).toBe(false)
      expect(decoded.success.entryFeatureFlags).toBeUndefined()
    }
  })

  test.each([
    ['observed-only', observedOnly],
    ['triple-only', tripleOnly],
    ['both-on', bothOn],
  ] as const)('accepts and freezes valid v3 %s entryFeatureFlags on Manage portfolios', (_label, flags) => {
    const { portfolio } = nativeJevFixture(JevPurpose.Manage, at, 'account')
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const decoded = decodeJevPortfolio({ ...portfolio, entryFeatureFlags: flags })
    expect(Result.isSuccess(decoded)).toBe(true)
    if (Result.isSuccess(decoded) && decoded.success.purpose === JevPurpose.Manage) {
      expect(decoded.success.entryFeatureFlags).toEqual(flags)
      expect(Object.isFrozen(decoded.success.entryFeatureFlags)).toBe(true)
    }
  })

  test('rejects entryFeatureFlags on Entry portfolios', () => {
    const { portfolio } = nativeJevFixture(JevPurpose.Entry, at, 'account')
    const decoded = decodeJevPortfolio({ ...portfolio, entryFeatureFlags: observedOnly })
    expect(Result.isFailure(decoded)).toBe(true)
  })

  test.each([
    [
      'v2 schemaVersion',
      { schemaVersion: 'bayn.jev-entry-feature-flags.v2', xenonTripleRisk: true, xenonObservedRanking: false },
    ],
    ['retired field', { ...observedOnly, xenonWinnerHoldExtension: false }],
    ['missing xenonObservedRanking', { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true }],
    ['missing xenonTripleRisk', { schemaVersion: entryFeatureFlagsVersion, xenonObservedRanking: true }],
    ['unversioned object', { xenonTripleRisk: false, xenonObservedRanking: true }],
    ['non-boolean field', { ...observedOnly, xenonObservedRanking: 'true' }],
    ['null', null],
    ['undefined', undefined],
  ] as const)('rejects invalid entryFeatureFlags shape: %s', (_label, invalidFlags) => {
    const { portfolio } = nativeJevFixture(JevPurpose.Manage, at, 'account')
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const decoded = decodeJevPortfolio({ ...portfolio, entryFeatureFlags: invalidFlags })
    expect(Result.isFailure(decoded)).toBe(true)
  })
})
