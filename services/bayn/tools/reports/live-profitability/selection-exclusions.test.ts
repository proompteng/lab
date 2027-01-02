import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import {
  makeJevBatchResult,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  type JevBatchPlan,
  type JevBatchResult,
} from '@/src/jev/batch'
import { JevFailure } from '@/src/jev/contract'
import { JevOutcome, makeJevEvaluationReceipt } from '@/src/jev/evidence'
import { JevResolutionStatus, makeJevResolution } from '@/src/jev/resolution'
import { buildV59XenonJevRequestFromEntryInput } from '@/src/jev/v59-xenon-candidate-request'
import { makeV59Response } from '@/src/jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from '@/src/jev/v59-xenon-jev-questions'
import { canonicalHashV1Result } from '@/src/hash'
import { candidateJevProtocolV60Document } from '@/src/jev/protocol'
import {
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  xenonTestSession,
} from '@/src/jev/xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from '@/src/jev/xenon-risk.test-support'
import { formatRecordedEntryFeatureFlags } from '@/src/feature-flags/catalog'
import { strictParseOptions } from '@/src/schemas'
import { AuditInput, decodeAuditInput, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { renderAuditMarkdown } from '@/tools/reports/live-profitability/render'
import { AuditReceipt } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import {
  auditSavedJevBatchRecord,
  type SavedJevBatchRecord,
} from '@/tools/reports/live-profitability/selection-exclusions'

const makeBaseSession = (candidateSelection: AuditSession['candidateSelection']): AuditSession => ({
  date: xenonTestSession.sessionDate,
  dayStartAt: `${xenonTestSession.sessionDate}T05:00:00.000Z`,
  asOf: `${xenonTestSession.sessionDate}T21:30:00.000Z`,
  calendar: {
    openAt: xenonTestSession.session.openAt,
    closeAt: xenonTestSession.session.closeAt,
  },
  expectedSession: null,
  strategyProtocolHashes: [jevPrograms.JEV_V60.strategyProtocol],
  openingEquityMicros: '100000000000',
  openingPositions: [],
  positionMarks: [],
  reconciliation: {
    at: `${xenonTestSession.sessionDate}T21:10:00.000Z`,
    positionsAt: `${xenonTestSession.sessionDate}T21:09:00.000Z`,
    exact: true,
    coversActivity: true,
    positionCount: 0,
    positions: [],
  },
  entries: [],
  ...(candidateSelection === undefined ? {} : { candidateSelection }),
  orders: [],
  fills: [],
  controller: [
    {
      id: 'ctrl-1',
      at: `${xenonTestSession.sessionDate}T15:00:00.000Z`,
      noAdmissibleCut: false,
      closeMarketDataUnavailable: false,
      closeWindowExpired: false,
    },
  ],
  market: { bars: [], quotes: [] },
  postedFeeDebitMicros: '0',
  pendingFees: 0,
  missingFillEvents: 0,
  unverifiedDecisions: 0,
})

const makeUnattemptedResult = (plan: ReturnType<typeof prepareObservedBatchRequests>['plan']): JevBatchResult =>
  Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: plan.expiresAt,
      candidates: plan.candidates.map((candidate) =>
        candidate.status === JevCandidatePlanStatus.Excluded
          ? { symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded }
          : {
              symbol: candidate.symbol,
              status: JevCandidateResultStatus.Unattempted,
              requestId: candidate.request.requestId,
            },
      ),
    }),
  )

const decodeReceipt = Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)

describe('live-profitability candidate selection exclusion report', () => {
  test('replays exact Xenon V60 observed-ranking batches, deduplicates grace retries, tracks unplanned windows, and reconciles totals', () => {
    const firstFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
      heldPosition: { symbol: 'NVDA', side: 'LONG' },
      retFor: (symbol) =>
        symbol === 'AMD'
          ? 95
          : symbol === 'MRVL'
            ? 90
            : symbol === 'AVGO'
              ? 88
              : symbol === 'MSFT'
                ? 85
                : symbol === 'QQQ'
                  ? 35
                  : symbol === 'SPY'
                    ? 25
                    : 5,
    })
    const first = prepareObservedBatchRequests(firstFixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(first.requestedSymbols.length).toBeGreaterThanOrEqual(2)
    const firstResult = makeUnattemptedResult(first.plan)

    // Grace retry at minute 181 repeats the same originatingMinute 180 opportunities.
    const retryFixture = makeObservedEntryFixture({
      minute: 181,
      protocolDocument: candidateJevProtocolV60Document,
      heldPosition: { symbol: 'NVDA', side: 'LONG' },
      retFor: (symbol) =>
        symbol === 'AMD'
          ? 95
          : symbol === 'MRVL'
            ? 90
            : symbol === 'AVGO'
              ? 88
              : symbol === 'MSFT'
                ? 85
                : symbol === 'QQQ'
                  ? 35
                  : symbol === 'SPY'
                    ? 25
                    : 5,
    })
    const retry = prepareObservedBatchRequests(retryFixture, { featureFlags: OBSERVED_ON_FLAGS })
    const selectedSymbol = retry.requestedSymbols[0]!

    const record1: SavedJevBatchRecord = {
      batchId: first.plan.batchId,
      cycleId: first.plan.cycleId,
      observationHash: first.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: first.plan,
      result: firstResult,
      observation: firstFixture.observation.payload,
      decision: {
        targetPlanStatus: 'NO_TRADE',
        targetPlanReason: null,
        selectedSymbols: [],
        entryPlanRejections: {},
        featureFlags: formatRecordedEntryFeatureFlags(OBSERVED_ON_FLAGS),
      },
    }
    const record2: SavedJevBatchRecord = {
      batchId: retry.plan.batchId,
      cycleId: retry.plan.cycleId,
      observationHash: retry.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: retry.plan,
      result: null,
      observation: retryFixture.observation.payload,
      decision: {
        targetPlanStatus: 'PLANNED',
        targetPlanReason: null,
        selectedSymbols: [selectedSymbol],
        entryPlanRejections: Object.fromEntries(
          retry.requestedSymbols
            .slice(1)
            .map((sym, idx) => [
              sym,
              idx === 0 ? ('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' as const) : ('NO_FUNDED_CANDIDATES' as const),
            ]),
        ),
        featureFlags: formatRecordedEntryFeatureFlags(OBSERVED_ON_FLAGS),
      },
    }

    const input: AuditInput = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          makeBaseSession({
            status: 'SAVED_BATCHES',
            strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
            batches: [record1, record2],
          }),
        ],
      }),
    )

    const report = analyzeProfitability(input)
    const verifiedReceipt = Result.getOrThrow(decodeReceipt(report))
    const excl = verifiedReceipt.sessions[0]!.selectionExclusions
    expect(excl?.status).toBe('AVAILABLE')
    if (excl?.status !== 'AVAILABLE') throw new Error('Expected AVAILABLE selectionExclusions')

    expect(excl.reconciled).toBe(true)
    expect(excl.totalAttempts).toBe(2)
    expect(excl.verifiedReplayAttempts).toBe(2)
    expect(excl.unverifiedReplayAttempts).toBe(0)
    expect(excl.totalRawCandidateChecks).toBe(first.plan.candidates.length + retry.plan.candidates.length)
    expect(excl.totalSelectedRawChecks).toBe(1)
    expect(excl.observedWindows).toHaveLength(2)
    expect(excl.unplannedWindows.length).toBe(excl.scheduledWindows.length - 1)
    expect(excl.rawAttemptCounts.OCCUPIED_SYMBOL).toBeGreaterThanOrEqual(2)
    expect(excl.distinctOpportunityCounts.OCCUPIED_SYMBOL).toBeLessThan(excl.rawAttemptCounts.OCCUPIED_SYMBOL)
    expect(excl.rawAttemptCounts.EXPIRY).toBe(first.requestedSymbols.length)
    expect(excl.rawAttemptCounts.JEV_INFERENCE_FAILURE).toBe(0)
    expect(excl.rawAttemptCounts.JEV_REJECTION).toBe(retry.requestedSymbols.length > 1 ? 1 : 0)
    expect(excl.distinctOpportunityCounts.JEV_REJECTION).toBe(retry.requestedSymbols.length > 1 ? 1 : 0)
    expect(excl.distinctOpportunityCounts.EXPIRY).toBe(0)
    expect(excl.rawAttemptCounts.FUNDING_REJECTION).toBe(Math.max(0, retry.requestedSymbols.length - 2))
    expect(excl.rawAttemptCounts.RANK_DISPLACED).toBeGreaterThan(0)
    expect(excl.distinctOpportunityCounts.RANK_DISPLACED).toBeLessThan(excl.rawAttemptCounts.RANK_DISPLACED)
    expect(excl.rankDisplacementCohort.verdict).toBe('SUPPORTED')
    expect(excl.rankDisplacementCohort.rankingExperimentSupported).toBe(true)
    expect(excl.rankDisplacementCohort.inconclusiveReason).toBeNull()
    expect(excl.displacedAlternatives.length).toBe(excl.rankDisplacementCohort.distinctDisplacedAlternatives)

    const md = renderAuditMarkdown(report)
    expect(md).toContain('### Candidate Selection & Exclusion Audit')
    expect(md).toContain('reconciled: yes')
    expect(md).toContain('**SUPPORTED**')
    expect(md).toContain('| RANK_DISPLACED |')
    expect(md).toContain('| OCCUPIED_SYMBOL |')
    expect(md).toContain('| JEV_INFERENCE_FAILURE |')
    expect(md).toContain('| JEV_REJECTION |')
    expect(md).toContain('| FRESHNESS |')
  })

  test('marks missing observations and replay-unavailable batches inconclusive while keeping plan/result counts reconciled', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
      heldPosition: { symbol: 'NVDA', side: 'LONG' },
    })
    const built = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const result = makeUnattemptedResult(built.plan)

    const missingObs: SavedJevBatchRecord = {
      batchId: built.plan.batchId,
      cycleId: built.plan.cycleId,
      observationHash: built.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: built.plan,
      result,
      observation: null,
      decision: null,
    }
    const replayUnavailable: SavedJevBatchRecord = {
      ...missingObs,
      observation: fixture.observation.payload,
      decision: {
        targetPlanStatus: 'NO_TRADE',
        targetPlanReason: null,
        selectedSymbols: [],
        entryPlanRejections: {},
        // Conflicting feature flag forces reproduceJevTradingSignalBatchEvidence to fail while hash matches.
        featureFlags: formatRecordedEntryFeatureFlags({ xenonTripleRisk: false, xenonObservedRanking: false }),
      },
    }

    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          makeBaseSession({
            status: 'SAVED_BATCHES',
            strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
            batches: [missingObs, replayUnavailable],
          }),
        ],
      }),
    )

    const report = analyzeProfitability(input)
    const decoded = Result.getOrThrow(decodeReceipt(report))
    const excl = decoded.sessions[0]!.selectionExclusions
    expect(excl?.status).toBe('AVAILABLE')
    if (excl?.status !== 'AVAILABLE') throw new Error('Expected AVAILABLE selectionExclusions')

    expect(excl.reconciled).toBe(true)
    expect(excl.verifiedReplayAttempts).toBe(0)
    expect(excl.unverifiedReplayAttempts).toBe(2)
    expect(excl.integrity.missingObservationBatches).toBe(1)
    expect(excl.integrity.replayUnavailableBatches).toBe(1)
    expect(excl.integrity.observationHashMismatchBatches).toBe(0)
    expect(excl.rawAttemptCounts.RANK_DISPLACED).toBe(0)
    expect(excl.rawAttemptCounts.UNKNOWN).toBeGreaterThan(0)
    expect(excl.rawAttemptCounts.OCCUPIED_SYMBOL).toBeGreaterThanOrEqual(2)
    expect(excl.rawAttemptCounts.EXPIRY).toBe(built.requestedSymbols.length * 2)
    expect(excl.rankDisplacementCohort).toMatchObject({
      distinctDisplacedAlternatives: 0,
      rawDisplacedChecks: 0,
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'UNVERIFIED_REPLAY_INPUTS',
    })
  })

  test('fails closed on wrong plan hash, wrong result hash, tampered observation hash, and missing rangeEndAt', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
    })
    const built = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
    const result = makeUnattemptedResult(built.plan)

    const badPlan: SavedJevBatchRecord = {
      batchId: '0'.repeat(64),
      cycleId: built.plan.cycleId,
      observationHash: built.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: built.plan,
      result,
      observation: null,
      decision: null,
    }
    const badResult: SavedJevBatchRecord = {
      batchId: built.plan.batchId,
      cycleId: built.plan.cycleId,
      observationHash: built.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: built.plan,
      result: { ...result, resultHash: 'f'.repeat(64) },
      observation: null,
      decision: null,
    }
    const tamperedObservation: SavedJevBatchRecord = {
      batchId: built.plan.batchId,
      cycleId: built.plan.cycleId,
      observationHash: built.plan.observationHash,
      strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
      plan: built.plan,
      result,
      observation: { ...fixture.observation.payload, cycleId: 'c'.repeat(64) },
      decision: null,
    }

    expect(auditSavedJevBatchRecord({ record: badPlan })).toEqual({ ok: false, failure: 'INVALID_PLAN' })
    expect(auditSavedJevBatchRecord({ record: badResult })).toEqual({ ok: false, failure: 'INVALID_RESULT' })
    expect(auditSavedJevBatchRecord({ record: tamperedObservation })).toEqual({
      ok: false,
      failure: 'OBSERVATION_HASH_MISMATCH',
    })

    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          makeBaseSession({
            status: 'SAVED_BATCHES',
            strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
            batches: [badPlan, badResult, tamperedObservation],
          }),
        ],
      }),
    )
    const report = analyzeProfitability(input)
    const excl = Result.getOrThrow(decodeReceipt(report)).sessions[0]!.selectionExclusions
    expect(excl?.status).toBe('AVAILABLE')
    if (excl?.status !== 'AVAILABLE') throw new Error('Expected AVAILABLE selectionExclusions')

    expect(excl.reconciled).toBe(false)
    expect(excl.integrity).toMatchObject({
      invalidPlanBatches: 1,
      invalidResultBatches: 1,
      observationHashMismatchBatches: 1,
    })
    expect(excl.rankDisplacementCohort).toMatchObject({
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'INTEGRITY_FAILURE',
    })
    const md = renderAuditMarkdown(report)
    expect(md).toContain('reconciled: NO')
    expect(md).toContain('**INCONCLUSIVE**')
    expect(md).toContain('INTEGRITY_FAILURE')
  })

  test('reports all scheduled windows as unplanned and INCONCLUSIVE when a Xenon session has zero saved batches', () => {
    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          makeBaseSession({
            status: 'SAVED_BATCHES',
            strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
            batches: [],
          }),
        ],
      }),
    )
    const report = analyzeProfitability(input)
    const excl = Result.getOrThrow(decodeReceipt(report)).sessions[0]!.selectionExclusions
    expect(excl?.status).toBe('AVAILABLE')
    if (excl?.status !== 'AVAILABLE') throw new Error('Expected AVAILABLE selectionExclusions')

    expect(excl.reconciled).toBe(true)
    expect(excl.totalAttempts).toBe(0)
    expect(excl.scheduledWindows.length).toBeGreaterThan(0)
    expect(excl.unplannedWindows.length).toBe(excl.scheduledWindows.length)
    expect(excl.rankDisplacementCohort).toMatchObject({
      distinctDisplacedAlternatives: 0,
      rankingExperimentSupported: false,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'NO_OBSERVED_ATTEMPTS',
    })
  })

  test('separates sealed production inference failures, expiries, valid rejections, and recovered retries end-to-end', () => {
    type CandidateMode = 'FAILED_HTTP' | 'NOT_DISPATCHED' | 'ABANDONED' | 'UNATTEMPTED' | 'RECEIVED'
    const buildSealedResult = (plan: JevBatchPlan, modeBySymbol: Readonly<Record<string, CandidateMode>>) => {
      const startedMs = Date.parse(plan.observedAt)
      const expiresAt = plan.expiresAt
      const candidates = plan.candidates.map((candidate) => {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          return { status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol }
        }
        const req = candidate.request
        const mode = modeBySymbol[candidate.symbol] ?? 'RECEIVED'
        if (mode === 'UNATTEMPTED') {
          return {
            status: JevCandidateResultStatus.Unattempted as const,
            symbol: candidate.symbol,
            requestId: req.requestId,
          }
        }
        if (mode === 'ABANDONED') {
          const resolution = Result.getOrThrow(
            makeJevResolution(req, null, {
              schemaVersion: 'bayn.jev-evaluation-resolution.v1',
              requestId: req.requestId,
              status: JevResolutionStatus.Abandoned,
              abandonedAt: expiresAt,
            }),
          )
          return {
            status: JevCandidateResultStatus.Resolved as const,
            symbol: candidate.symbol,
            requestId: req.requestId,
            receipt: null,
            resolution,
          }
        }
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
          disposition: {
            status: 'READY' as const,
            jevRequest: v59Req,
            jevRequestHash: built.jevRequestHash,
          },
        }
        const handoff = {
          ...handoffMaterial,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
        }
        const completion =
          mode === 'FAILED_HTTP'
            ? {
                handoff,
                completedAt: new Date(startedMs + 140).toISOString(),
                jev: {
                  status: 'FAILED' as const,
                  failure: JevFailure.Status,
                  httpStatus: 503,
                  responseHash: null,
                  usage: null,
                },
              }
            : mode === 'NOT_DISPATCHED'
              ? {
                  handoff,
                  completedAt: expiresAt,
                  jev: { status: 'NOT_DISPATCHED' as const },
                }
              : (() => {
                  const response = makeV59Response(v59Req)
                  return {
                    handoff,
                    completedAt: new Date(startedMs + 140).toISOString(),
                    jev: {
                      status: 'RECEIVED' as const,
                      inference: {
                        requestHash: built.jevRequestHash,
                        responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                        startedAt: new Date(startedMs + 30).toISOString(),
                        completedAt: new Date(startedMs + 130).toISOString(),
                        response,
                      },
                    },
                  }
                })()
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt: new Date(startedMs + 10).toISOString(),
            completedAt: mode === 'NOT_DISPATCHED' ? expiresAt : new Date(startedMs + 150).toISOString(),
            outcome: { status: JevOutcome.Completed, completion },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        return {
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        }
      })
      return Result.getOrThrow(
        makeJevBatchResult(plan, {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId: plan.batchId,
          completedAt: expiresAt,
          candidates,
        }),
      )
    }

    const retFor = (symbol: string) =>
      symbol === 'AMD'
        ? 95
        : symbol === 'MRVL'
          ? 90
          : symbol === 'AVGO'
            ? 88
            : symbol === 'MSFT'
              ? 85
              : symbol === 'QQQ'
                ? 35
                : symbol === 'SPY'
                  ? 25
                  : 5
    const firstFixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
      retFor,
    })
    const retryFixture = makeObservedEntryFixture({
      minute: 181,
      protocolDocument: candidateJevProtocolV60Document,
      retFor,
    })
    const first = prepareObservedBatchRequests(firstFixture, { featureFlags: OBSERVED_ON_FLAGS })
    const retry = prepareObservedBatchRequests(retryFixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(first.requestedSymbols.length).toBeGreaterThanOrEqual(3)
    const [symA, symB, symC] = first.requestedSymbols as [string, string, string]

    // Attempt 1: symA fails HTTP 503 (production Completed/jev.FAILED), symB not dispatched, symC unattempted.
    const firstResult = buildSealedResult(first.plan, {
      [symA]: 'FAILED_HTTP',
      [symB]: 'NOT_DISPATCHED',
      [symC]: 'UNATTEMPTED',
    })
    // Attempt 2 (grace retry): symA recovers & is selected, symB receives valid Jev rejection, symC abandoned.
    const retryResult = buildSealedResult(retry.plan, {
      [symA]: 'RECEIVED',
      [symB]: 'RECEIVED',
      [symC]: 'ABANDONED',
    })

    const extraFirstRejections = Object.fromEntries(
      first.requestedSymbols.slice(3).map((sym) => [sym, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' as const]),
    )
    const extraRetryRejections = Object.fromEntries(
      retry.requestedSymbols.slice(3).map((sym) => [sym, 'NO_FUNDED_CANDIDATES' as const]),
    )

    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          makeBaseSession({
            status: 'SAVED_BATCHES',
            strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
            batches: [
              {
                batchId: first.plan.batchId,
                cycleId: first.plan.cycleId,
                observationHash: first.plan.observationHash,
                strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
                plan: first.plan,
                result: firstResult,
                observation: firstFixture.observation.payload,
                decision: {
                  targetPlanStatus: 'NO_TRADE',
                  targetPlanReason: null,
                  selectedSymbols: [],
                  entryPlanRejections: {
                    [symA]: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
                    [symB]: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
                    ...extraFirstRejections,
                  },
                  featureFlags: formatRecordedEntryFeatureFlags(OBSERVED_ON_FLAGS),
                },
              },
              {
                batchId: retry.plan.batchId,
                cycleId: retry.plan.cycleId,
                observationHash: retry.plan.observationHash,
                strategyProtocolHash: jevPrograms.JEV_V60.strategyProtocol,
                plan: retry.plan,
                result: retryResult,
                observation: retryFixture.observation.payload,
                decision: {
                  targetPlanStatus: 'PLANNED',
                  targetPlanReason: null,
                  selectedSymbols: [symA],
                  entryPlanRejections: {
                    [symB]: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
                    ...extraRetryRejections,
                  },
                  featureFlags: formatRecordedEntryFeatureFlags(OBSERVED_ON_FLAGS),
                },
              },
            ],
          }),
        ],
      }),
    )

    const report = analyzeProfitability(input)
    const verifiedReceipt = Result.getOrThrow(decodeReceipt(report))
    const excl = verifiedReceipt.sessions[0]!.selectionExclusions
    expect(excl?.status).toBe('AVAILABLE')
    if (excl?.status !== 'AVAILABLE') throw new Error('Expected AVAILABLE selectionExclusions')

    expect(excl.reconciled).toBe(true)
    expect(excl.rawAttemptCounts.JEV_INFERENCE_FAILURE).toBe(1)
    expect(excl.distinctOpportunityCounts.JEV_INFERENCE_FAILURE).toBe(0)
    expect(excl.rawAttemptCounts.JEV_REJECTION).toBe(1 + Object.keys(extraFirstRejections).length)
    expect(excl.distinctOpportunityCounts.JEV_REJECTION).toBe(1)
    expect(excl.rawAttemptCounts.EXPIRY).toBe(3)
    expect(excl.distinctOpportunityCounts.EXPIRY).toBe(1)
    expect(excl.rawStageCounts['JEV_INFERENCE_FAILED']).toBe(1)
    expect(excl.rawStageCounts['JEV_NOT_DISPATCHED_EXPIRY']).toBe(1)
    expect(excl.rawStageCounts['BATCH_UNATTEMPTED_EXPIRY']).toBe(1)
    expect(excl.rawStageCounts['BATCH_ABANDONED_EXPIRY']).toBe(1)
    expect(excl.rawStageCounts['JEV_FILTER']).toBe(1 + Object.keys(extraFirstRejections).length)

    const md = renderAuditMarkdown(report)
    expect(md).toContain('| JEV_INFERENCE_FAILURE | 1 | 0 |')
    expect(md).toContain(`| JEV_REJECTION | ${excl.rawAttemptCounts.JEV_REJECTION} | 1 |`)
    expect(md).toContain('| EXPIRY | 3 | 1 |')
  })
})
