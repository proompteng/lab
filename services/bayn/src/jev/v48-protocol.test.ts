import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { loadActiveStrategyProtocol } from '../strategy'
import { replayIntradayCore } from '../strategy/deterministic-intraday-core'
import {
  candidateJevProtocolV59Document,
  decodeJevProtocol,
  defaultJevProtocolDocument,
  isJevProtocolV48,
  jevBehaviorHash,
  jevDocumentsByVersion,
  JevProtocolSchema,
  usesJevOnlyInference,
  makeV48DeterministicCoreProtocol,
  v48DeterministicCoreIdentity,
  v48DeterministicCoreProtocolDocument as document,
} from './protocol'
import {
  hasBoxChartProtocol,
  hasEquityShortProtocol,
  usesRetainedObstructionNoul,
  usesTimedAlphaFilter,
} from './protocol-features'
import { readV48ShadowDay, settleV48ShadowDay, v48Hash, v48Priors, v48Tape } from './v48-source'
import { completedHalf, priorSource, shadowHistory, stamp, v48Cut } from './v48.test-support'

test('v48 is registered for shadow and replay only, never a funded chart observation', () => {
  expect(defaultJevProtocolDocument.schemaVersion).toBe('bayn.jev.protocol.v50')
  expect(Result.getOrThrow(loadActiveStrategyProtocol())).toEqual(candidateJevProtocolV59Document)
  expect(Schema.is(JevProtocolSchema)(document)).toBe(false)
  expect(jevDocumentsByVersion['bayn.jev.protocol.v48']).toBe(document)
  const protocol = Result.getOrThrow(decodeJevProtocol(makeV48DeterministicCoreProtocol()))
  expect(isJevProtocolV48(protocol)).toBe(true)
  expect(usesJevOnlyInference(protocol)).toBe(true)
  expect(hasBoxChartProtocol(protocol)).toBe(false)
  expect(hasEquityShortProtocol(protocol)).toBe(true)
  expect(usesRetainedObstructionNoul(protocol)).toBe(false)
  expect(usesTimedAlphaFilter(protocol)).toBe(false)
  expect(protocol.sleeves).toEqual(['W81-01', 'W92-06', 'W8-2', 'W9-1'])
  expect(protocol.candidateSymbols).toHaveLength(28)
  expect(protocol.candidateSymbols).not.toContain('SPY')
  expect(protocol.candidateSymbols).not.toContain('QQQ')
  expect(protocol.universe.every((symbol) => !symbol.includes('/'))).toBe(true)
  const { schemaVersion, behaviorHash, parameterHash, protocolHash } = v48DeterministicCoreIdentity
  expect(v48DeterministicCoreIdentity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v48',
    behaviorHash: '1c898c323777165d636f8bab48e1e7f992052a4fe63daf6f501d55cf178d602e',
    parameterHash: '03d2a8ea04cb311c73cc23089d4c9e2cc19b0f69a30cf6564f77b555976777ab',
    protocolHash: 'ae63fab8fe201e1d46558505faed97cd00e13bcc380ed7c28e414fd8fbf0bf7a',
  })
  expect(behaviorHash).not.toBe(jevBehaviorHash)
  expect(parameterHash).toBe(Result.getOrThrow(canonicalHashV1Result(protocol)))
  expect(protocolHash).toBe(
    Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash,
        parameterHash,
        parameterSchemaVersion: schemaVersion,
      }),
    ),
  )
})

test('a v48 label does not admit modified market, risk, question, execution or calendar parameters', () => {
  for (const patch of [
    { ...defaultJevProtocolDocument, schemaVersion: document.schemaVersion },
    { marketProfiles: defaultJevProtocolDocument.marketProfiles },
    { risk: { ...document.risk, lookback: 14 } },
    { jev: { ...document.jev, questions: {}, minMultiplierBps: 0 } },
    { protection: { ...document.protection, limitSlippageBps: 10 } },
    { coverage: 'unverified-endpoint-intersection' },
    { corporateActions: { ...document.corporateActions, inferFromJump: true } },
    { corporateActions: { ...document.corporateActions, unknownMeansClear: true } },
    { extra: true },
    { grossCapBps: 20_001 },
    { hardFlatBeforeCloseMinutes: 0 },
  ])
    expect(Result.isFailure(decodeJevProtocol({ ...document, ...patch }))).toBe(true)
})

test('v48Tape rejects fractional or out-of-session cuts, non-IEX sources, and NaN timestamps or prices', () => {
  const { source } = v48Cut(14)
  const late = stamp(source.calendar.regularOpenAt, 16)
  expect(() => v48Tape({ ...source, observedAt: late, one: {}, preOpen: {} }, 14.5)).toThrow()
  expect(() =>
    v48Tape({ ...source, observedAt: stamp(source.calendar.regularOpenAt, 211), one: {}, five: {} }, 210),
  ).toThrow()
  expect(() => v48Tape({ ...source, feed: 'sip' as 'iex' }, 14)).toThrow()
  expect(() => v48Tape({ ...source, observedAt: 'not-a-timestamp' }, 14)).toThrow()
  expect(() => v48Tape({ ...source, previousClose: { ...source.previousClose, AMD: Number.NaN } }, 14)).toThrow()
  const badBar = { ...source.one['SPY']![0]!, open: Number.NaN }
  expect(() =>
    v48Tape({ ...source, one: { ...source.one, SPY: [badBar, ...source.one['SPY']!.slice(1)] } }, 14),
  ).toThrow()
  const badRecv = { ...source.one['SPY']![0]!, receivedAt: 'not-a-timestamp' }
  expect(() =>
    v48Tape({ ...source, one: { ...source.one, SPY: [badRecv, ...source.one['SPY']!.slice(1)] } }, 14),
  ).toThrow()
})

test('v48 shadow history seals enforce daily panels, warmup returns, and causal priorHashes lineage', () => {
  const days = shadowHistory()
  const today = v48Cut(14).source
  const base = priorSource(0)

  // Empty daily shadow panels fail closed even when the content digest matches.
  const emptyDoc = {
    protocolHash: v48DeterministicCoreIdentity.protocolHash,
    source: { ...base, one: {}, five: {}, preOpen: {} },
    roundTripBps: 2 as const,
    returns: [0, 0, 0, 0],
    priorHashes: [] as string[],
  }
  expect(() => readV48ShadowDay(emptyDoc, v48Hash(emptyDoc))).toThrow('Incomplete daily shadow panels')

  // Warmup days (<14 priors for opening, <40 for catch-up) cannot carry fabricated non-zero returns.
  const forgedWarmup = { ...days[0]!.document, returns: [0, 0, 0.02, 0] }
  expect(() => readV48ShadowDay(forgedWarmup, v48Hash(forgedWarmup))).toThrow('warmup returns')
  const forgedCatchup = { ...days[20]!.document, returns: [0.01, 0, 0, 0] }
  expect(() => readV48ShadowDay(forgedCatchup, v48Hash(forgedCatchup))).toThrow('warmup returns')

  // Dropped intermediate day, substituted prior day, and future/self hash contamination fail lineage checks.
  expect(() => v48Priors([days[0]!, days[2]!], today)).toThrow('lineage')
  const alt0 = Result.getOrThrow(settleV48ShadowDay({ ...base, previousClose: { ...base.previousClose, AMD: 99 } }, []))
  expect(() => v48Priors([alt0, days[1]!], today)).toThrow('lineage')
  const futureRefDoc = { ...days[0]!.document, priorHashes: [days[1]!.hash] }
  const futureRefDay = readV48ShadowDay(futureRefDoc, v48Hash(futureRefDoc))
  expect(() => v48Priors([futureRefDay, days[1]!], today)).toThrow('lineage')

  // Rolling windows (dropping oldest session) and legitimate late-observed exclusions remain valid.
  expect(v48Priors(days.slice(1), today).hashes).toHaveLength(39)
  const late0Source = { ...priorSource(0), observedAt: priorSource(1).calendar.regularOpenAt }
  const late0 = Result.getOrThrow(settleV48ShadowDay(late0Source, []))
  const clean1 = Result.getOrThrow(settleV48ShadowDay(priorSource(1), []))
  const clean2 = Result.getOrThrow(settleV48ShadowDay(priorSource(2), [late0, clean1]))
  expect(v48Priors([late0, clean1, clean2], today).hashes).toEqual([late0.hash, clean1.hash, clean2.hash])

  // A session that illegally includes a late-observed prior (observedAt >= regularOpenAt) fails lineage checks.
  const noncausal1Doc = { ...clean1.document, priorHashes: [late0.hash] }
  const noncausal1 = readV48ShadowDay(noncausal1Doc, v48Hash(noncausal1Doc))
  expect(() => v48Priors([late0, noncausal1], today)).toThrow('lineage')
})

test('causal v48Tape prefixes at hard-flat mid-bar minutes do not falsely throw while missing closed hard-flat bars still fail', () => {
  const days = shadowHistory()
  const priorTapes = days.map((day) => day.tape)
  const halfDay = completedHalf()
  const lateShock = (series: (typeof halfDay.five)['SMH']) =>
    series!.slice(0, 41).map((b, i) => ({
      ...b!,
      open: 100,
      close: i === 37 ? 100.32 : 100,
      high: i === 37 ? 100.37 : 100.05,
      low: 99.95,
      vwap: i === 37 ? 100.16 : 100,
    }))
  const five = Object.fromEntries(Object.entries(halfDay.five).map(([symbol, series]) => [symbol, series.slice(0, 41)]))
  five['SMH'] = lateShock(halfDay.five['SMH'])
  five['NVDA'] = lateShock(halfDay.five['NVDA'])
  const source205 = {
    ...halfDay,
    observedAt: stamp(halfDay.calendar.regularOpenAt, 206, 2),
    one: Object.fromEntries(
      Object.entries(halfDay.one).map(([symbol, series]) => [
        symbol,
        Array.from({ length: 206 }, (_, i) => series[i] ?? null),
      ]),
    ),
    five,
  }
  const causalTape = v48Tape(source205, 205)
  const replayed = replayIntradayCore(causalTape, priorTapes, 205)
  expect(replayed.attempts.some((order) => order.candidate.sleeve === 'W81-01' && order.entryFillMinute === 190)).toBe(
    true,
  )
  // Once the final 5-minute bucket closes (minute 209), a missing hard-flat liquidation print must still fail closed.
  const closedMissing = {
    ...causalTape,
    core: Object.fromEntries(Object.entries(causalTape.core).map(([k, v]) => [k, [...v!, null]])),
    sectors: Object.fromEntries(Object.entries(causalTape.sectors).map(([k, v]) => [k, [...v!, null]])),
  }
  expect(() => replayIntradayCore(closedMissing, priorTapes, 209)).toThrow('hard flat')
})
