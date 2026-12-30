import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { formatRecordedEntryFeatureFlags, type BaynFeatureFlags } from '../feature-flags/catalog'
import { parseJevStudyExportArgs } from '../jev-study-export-command'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, makeJevBatchPlan } from './batch'
import {
  nativeJevCycleDraft,
  nativeJevDecisionEvidence,
  nativeJevFixture,
  nativeJevMarketInputs,
  xenonOpeningPortfolioAt,
} from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { verifyJevStudyExportRow } from './study-export'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const entry = nativeJevDecisionEvidence()
const rowFor = (evidence: typeof entry) => ({
  batchId: evidence.batchPlan.batchId,
  cycleId: evidence.batchPlan.cycleId,
  observationHash: evidence.batchPlan.observationHash,
  observation: evidence.observation,
  plan: evidence.batchPlan,
  result: evidence.batchResult,
})
const sessionDate = entry.observation.manifest.sessionDate
const accountId = entry.observation.portfolio.brokerState.account.accountId

describe('retained Jev study evidence', () => {
  test('reproduces complete native entry evidence and rejects model management', () => {
    const row = rowFor(entry)
    expect(Result.getOrThrow(verifyJevStudyExportRow(row, sessionDate, accountId))).toEqual({
      ...row,
      purpose: JevPurpose.Entry,
    })
    expect(() => nativeJevDecisionEvidence(nativeJevFixture(JevPurpose.Manage), false)).toThrow(
      'restricted to flat entry',
    )
  })

  test('retains pending results and abstentions rather than dropping them', () => {
    expect(
      Result.getOrThrow(verifyJevStudyExportRow({ ...rowFor(entry), result: null }, sessionDate, accountId)).result,
    ).toBeNull()
    const waiting = rowFor(nativeJevDecisionEvidence(undefined, false))
    expect(Result.getOrThrow(verifyJevStudyExportRow(waiting, sessionDate, accountId)).result).toEqual(waiting.result)
  })

  test('rejects missing, forged and substituted evidence', () => {
    const row = rowFor(entry)
    for (const changed of [
      { ...row, observation: null },
      { ...row, observationHash: 'a'.repeat(64) },
      { ...row, batchId: 'b'.repeat(64) },
      { ...row, cycleId: 'c'.repeat(64) },
      { ...row, plan: { ...entry.batchPlan, observedAt: '2026-09-18T15:31:02.000Z' } },
      { ...row, result: { ...entry.batchResult, resultHash: 'd'.repeat(64) } },
    ])
      expect(Result.isFailure(verifyJevStudyExportRow(changed, sessionDate, accountId))).toBe(true)
    expect(Result.isFailure(verifyJevStudyExportRow(row, '2026-09-19', accountId))).toBe(true)
    expect(Result.isFailure(verifyJevStudyExportRow(row, sessionDate, 'foreign-account'))).toBe(true)
  })

  test('requires one exact session and a new output destination', () => {
    expect(Result.getOrThrow(parseJevStudyExportArgs(['--help']))._tag).toBe('Help')
    expect(Result.getOrThrow(parseJevStudyExportArgs(['--session', '2026-10-06', '--output', '/tmp/new']))).toEqual({
      _tag: 'Export',
      sessionDate: '2026-10-06',
      outputPath: '/tmp/new',
    })
    for (const args of [
      [],
      ['--session', '2026-02-30', '--output', '/tmp/new'],
      ['--session', '2026-10-06', '--output', ' '],
      ['--session', '2026-10-06', '--output', '--help'],
      ['--session', '2026-10-06', '--output', '/tmp/new', '--live'],
    ])
      expect(Result.isFailure(parseJevStudyExportArgs(args))).toBe(true)
  })

  test('verifies V60 recorded entry flags, reentry, empty batches, historical plans, and rejects mismatched or corrupt flags', () => {
    const minute = 90
    const document = candidateJevProtocolV60Document
    const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
    const { calendar, sessionDate: v60Date } = streamingFixtureRequest()
    const openMs = Date.parse(regularEquitySessions(calendar).find((e) => e.date === v60Date)!.openAt)
    const observedAt = new Date(openMs + (minute + 1) * 60_000 + 2_000).toISOString()
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const v60AccountId = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
        })),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      v60AccountId,
      observedAt,
      openMs,
      true,
      true,
    )
    const draft = nativeJevCycleDraft(protocol, calendar, v60AccountId, 'a'.repeat(64))
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(observation.payload))
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(owned.verified, { graceMinutes: 2 }))
    const enterOrder = baseline.orders.find((o) => o.action === 'ENTER')!
    const closedAt = new Date(Date.parse(snapshot.manifest.rangeEndAt) - 5 * 60_000).toISOString()
    const flags: BaynFeatureFlags = { xenonTripleRisk: true, xenonObservedRanking: true }
    const recordedFlags = formatRecordedEntryFeatureFlags(flags)

    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: flags,
        sessionClosedRoundTrips: [
          { symbol: enterOrder.symbol, side: enterOrder.side, netPnlMicros: '-1000000', closedAt },
        ],
      }),
    )
    const v60Row = {
      batchId: prepared.plan.batchId,
      cycleId: prepared.plan.cycleId,
      observationHash: prepared.plan.observationHash,
      observation: observation.payload,
      plan: prepared.plan,
      result: null,
    }
    const verifiedNew = Result.getOrThrow(verifyJevStudyExportRow(v60Row, v60Date, v60AccountId))
    expect(verifiedNew.featureFlags).toEqual(recordedFlags)
    expect(verifiedNew.purpose).toBe(JevPurpose.Entry)

    // Historical pre-PR plan without plan.featureFlags verifies when row.featureFlags is supplied.
    const { batchId: _id, featureFlags: _omit, ...legacyMaterial } = prepared.plan
    const legacyPlan = Result.getOrThrow(makeJevBatchPlan(legacyMaterial))
    const legacyRow = {
      batchId: legacyPlan.batchId,
      cycleId: legacyPlan.cycleId,
      observationHash: legacyPlan.observationHash,
      observation: observation.payload,
      plan: legacyPlan,
      result: null,
    }
    expect(Result.isFailure(verifyJevStudyExportRow(legacyRow, v60Date, v60AccountId))).toBe(true)
    const verifiedLegacy = Result.getOrThrow(
      verifyJevStudyExportRow({ ...legacyRow, featureFlags: recordedFlags }, v60Date, v60AccountId),
    )
    expect(verifiedLegacy.featureFlags).toEqual(recordedFlags)

    // Conflicting and corrupt featureFlags fail closed.
    const conflictingFlags = formatRecordedEntryFeatureFlags({ xenonTripleRisk: false, xenonObservedRanking: true })
    expect(
      Result.isFailure(verifyJevStudyExportRow({ ...v60Row, featureFlags: conflictingFlags }, v60Date, v60AccountId)),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevStudyExportRow({ ...legacyRow, featureFlags: { schemaVersion: 'bad' } }, v60Date, v60AccountId),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevStudyExportRow(
          { ...legacyRow, batchId: 'f'.repeat(64), featureFlags: recordedFlags },
          v60Date,
          v60AccountId,
        ),
      ),
    ).toBe(true)

    // Empty/all-excluded batch with flags ON reproduces cleanly.
    const emptyBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: flags,
        sessionClosedRoundTrips: query.candidateSymbols.flatMap((symbol) => [
          { symbol, side: 'LONG' as const, netPnlMicros: '-1000000', closedAt },
          { symbol, side: 'SHORT' as const, netPnlMicros: '-1000000', closedAt },
        ]),
      }),
    )
    expect(emptyBatch.plan.candidates.every((c) => c.status === JevCandidatePlanStatus.Excluded)).toBe(true)
    const verifiedEmpty = Result.getOrThrow(
      verifyJevStudyExportRow(
        {
          batchId: emptyBatch.plan.batchId,
          cycleId: emptyBatch.plan.cycleId,
          observationHash: emptyBatch.plan.observationHash,
          observation: observation.payload,
          plan: emptyBatch.plan,
          result: null,
        },
        v60Date,
        v60AccountId,
      ),
    )
    expect(verifiedEmpty.featureFlags).toEqual(recordedFlags)
  })
})
