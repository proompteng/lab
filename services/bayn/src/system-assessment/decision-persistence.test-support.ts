import { Effect, Result } from 'effect'

import { jevObservationForSnapshot, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { matchedCommittedTargetFixture } from '../intraday-replay/matched-entry.test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { decideJevEntry } from '../jev/decision'
import { JevPurpose } from '../jev/portfolio'
import { cryptoMarketFixture } from '../testing/crypto-market-fixture'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { continuousExecutionPolicy, continuousMarketHours, tradingWindow } from '../market-hours'
import { makeStrategyProtocolHashResult } from '../contracts'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  defaultJevProtocolDocument,
  jevBehaviorHash,
} from '../jev/protocol'
import { xenonEntryFixture } from '../jev/xenon-entry.test-support'
import { isJevProtocolV55OrNewer } from '../jev/protocol-features'
import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import { canonicalHashV1Result } from '../hash'
import { makeJevObservation } from '../jev/observation'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'

export const makePersistenceDocumentFixture = (
  accountId: string,
  authorityVersion = 1,
  short = false,
  protocolDocument: unknown = defaultJevProtocolDocument,
) =>
  Effect.gen(function* () {
    const isV55 =
      typeof protocolDocument === 'object' &&
      protocolDocument !== null &&
      'schemaVersion' in protocolDocument &&
      typeof protocolDocument.schemaVersion === 'string' &&
      isJevProtocolV55OrNewer({ schemaVersion: protocolDocument.schemaVersion })
    const v55Returns = isV55
      ? Object.fromEntries(v52CandidateSymbols.map((sym) => [sym, short ? -0.002 : 0.002]))
      : undefined
    const xenon =
      protocolDocument === candidateJevProtocolV58Document ||
      protocolDocument === candidateJevProtocolV59Document ||
      protocolDocument === candidateJevProtocolV60Document
    const shortFixture =
      short && !xenon ? Result.getOrThrow(shortNativeEntryFixture(accountId, protocolDocument)) : undefined
    const native = xenon
      ? xenonEntryFixture(short, 1, 1000, accountId)
      : shortFixture === undefined
        ? nativeJevFixture(JevPurpose.Entry, undefined, accountId, protocolDocument, undefined, v55Returns)
        : {
            ...shortFixture,
            observation: {
              payload: shortFixture.observation,
              contentHash: Result.getOrThrow(canonicalHashV1Result(shortFixture.observation)),
            },
          }
    const evidence = shortFixture?.evidence ?? nativeJevDecisionEvidence(native)
    const target = Result.getOrThrow(decideJevEntry(evidence))
    const {
      candidateEvidencePolicy: _candidates,
      candidateSymbols: _symbols,
      benchmarkEvidencePolicy: _benchPolicy,
      benchmarkSymbols: _benchSymbols,
      ...query
    } = native.query
    const pricing = streamingFixtureFromRaw(native.snapshot, {
      ...query,
      rangeStartAt: new Date(Date.parse(query.rangeEndAt) - 60_000).toISOString(),
      observedAt: target.decidedAt,
      symbols: target.selectedSymbols,
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }).snapshot
    return yield* matchedCommittedTargetFixture(native, target, '100000000000', pricing, 3, authorityVersion)
  })

export const persistenceDocumentFixture = makePersistenceDocumentFixture('jev-native-test')

export const cryptoPersistenceDocumentFixture = Effect.gen(function* () {
  const { cut, query, snapshot } = cryptoMarketFixture('BTC/USD', {
    quoteAskSize: 0.8,
    observedPriceChoices: true,
  })
  const { protocol, portfolio, authorityGenerationHash, observedAt } = Result.getOrThrow(
    jevObservationForSnapshot(snapshot),
  ).payload
  const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(protocol.executionModel))
  const lease = Result.getOrThrow(
    tradingWindow(continuousMarketHours, observedAt, { ...continuousExecutionPolicy, sessionEntryCutoffMs: 0 }),
  )
  if (lease === null) return yield* Effect.die('Expected an active continuous-market lease')
  const draft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: 'a'.repeat(64),
        strategyName: 'jev',
        strategyProtocolHash: Result.getOrThrow(
          makeStrategyProtocolHashResult({
            name: 'jev',
            behaviorHash: jevBehaviorHash,
            parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
            parameterSchemaVersion: protocol.schemaVersion,
          }),
        ),
        accountId: portfolio.brokerState.account.accountId,
        executionPolicy,
      },
      continuousMarketHours,
      lease,
    ),
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash,
      protocol,
      portfolio,
      snapshot,
    }),
  )
  const native = { protocol, portfolio, draft, observation, snapshot }
  const evidence = nativeJevDecisionEvidence(native)
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...pricingQuery } = query
  const pricing = Result.getOrThrow(
    constructStreamingSnapshot(cut, {
      ...pricingQuery,
      observedAt: evidence.decidedAt,
      symbols: ['BTC/USD'],
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }),
  )
  return yield* matchedCommittedTargetFixture(
    native,
    Result.getOrThrow(decideJevEntry(evidence)),
    '100000000000',
    pricing,
    3,
  )
})
