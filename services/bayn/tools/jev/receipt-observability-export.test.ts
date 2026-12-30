import { NodeFileSystem } from '@effect/platform-node'
import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Sink, Stdio } from 'effect'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  candidateJevProtocolV58Identity,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV60OrderFlowIdentity,
  jevBehaviorHash,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
} from '@/src/jev/protocol'
import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import {
  morningV59EquityPolicyHash,
  retainedRollingV59EquityPolicyHash,
  retainedVetoV59EquityPolicyHash,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
} from '@/src/jev/protocol-schema'
import {
  buildV59XenonJevRequest,
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonOrderTag,
} from '@/src/jev/v59-xenon-jev-questions'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import {
  computeAccountBindingHash,
  extractCycleWithoutRequestRows,
  extractJevReceiptObservabilityRow,
  observabilityTsvColumns,
  readJevReceiptObservabilityExport,
  renderJevReceiptObservabilityJson,
  renderJevReceiptObservabilityTsv,
  runJevReceiptObservabilityExport,
} from '@/tools/jev/receipt-observability-export'
import { resolveProtocolIdentity } from '@/tools/jev/receipt-observability-pairing'

const proposalId = 'a'.repeat(64)
const shortProposalId = 'b'.repeat(64)
const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const protocolHashFor = (doc: { readonly schemaVersion: string }) =>
  Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: Result.getOrThrow(canonicalHashV1Result(doc)),
      parameterSchemaVersion: doc.schemaVersion,
    }),
  )

const makeRequestPayload = (overrides?: {
  readonly displayedBidQuantityAtoms?: string
  readonly includeTradeAnchored?: boolean
  readonly includeMacro?: boolean
}) => ({
  schemaVersion: 'bayn.jev-evaluation-request.v3',
  requestId: '1'.repeat(64),
  cycleId: '2'.repeat(64),
  symbol: 'MSFT',
  observedAt: '2026-12-18T14:40:03.000Z',
  request: {
    protocol: { schemaVersion: 'bayn.jev.protocol.v53' },
    funding: {
      bidMicros: '451000000',
      askMicros: '451100000',
      capitalMicros: '92905770000',
      ...(overrides?.displayedBidQuantityAtoms === undefined
        ? {}
        : { displayedBidQuantityAtoms: overrides.displayedBidQuantityAtoms }),
      ...(overrides?.includeTradeAnchored === true
        ? {
            tradeAnchoredContext: {
              feed: 'iex',
              freshTrade: { priceMicros: '451050000' },
            },
          }
        : {}),
    },
    numericalState: {
      session: { feed: 'iex', observedAt: '2026-12-18T14:40:03.000Z' },
      candidate: { quote: { ageMs: 250 } },
      ...(overrides?.includeMacro === true
        ? {
            macro: {
              long: { regime: 'MILD_HEADWIND', multiplierBps: 7500 },
              short: { regime: 'MILD_TAILWIND', multiplierBps: 10000 },
            },
          }
        : {}),
    },
  },
})

const makeReceiptPayload = (includeComposite: boolean) => ({
  schemaVersion: 'bayn.jev-evaluation-receipt.v3',
  requestId: '1'.repeat(64),
  startedAt: '2026-12-18T14:40:03.100Z',
  completedAt: '2026-12-18T14:40:04.200Z',
  outcome: {
    status: 'COMPLETED',
    completion: {
      completedAt: '2026-12-18T14:40:04.200Z',
      handoff: {
        disposition: {
          status: 'READY',
          evaluation: {
            proposals: [
              { proposalId, source: { setup: 'SUPPORT_RECOVERY' } },
              { proposalId: shortProposalId, positionSide: 'SHORT', source: { setup: 'RESISTANCE_REJECTION' } },
            ],
          },
          jevRequest: {
            state: includeComposite
              ? {
                  schemaVersion: 'bayn.jev-proposal-evidence.v3',
                  proposals: {
                    [proposalId]: {
                      stopBeyondStructure: true,
                      stopTouchedSinceStructure: false,
                      deterministicTargetObstruction: 'ABSENT',
                    },
                    [shortProposalId]: {
                      stopBeyondStructure: false,
                      stopTouchedSinceStructure: true,
                      deterministicTargetObstruction: 'PRESENT',
                    },
                  },
                }
              : { schemaVersion: 'bayn.jev-proposal-evidence.v2' },
          },
        },
      },
      jev: {
        status: 'RECEIVED',
        inference: {
          startedAt: '2026-12-18T14:40:03.200Z',
          completedAt: '2026-12-18T14:40:04.100Z',
          response: {
            model: 'jev-1.14.0',
            answers: { equity_support_recovery_confirmed: { type: 'noul', noul: 0.72 } },
          },
        },
      },
    },
  },
})

const makeV59BuiltRequest = (opts: {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: 'LONG' | 'SHORT'
}) =>
  Result.getOrThrow(
    buildV59XenonJevRequest({
      features: {
        symbol: opts.symbol,
        tag: opts.tag,
        side: opts.side,
        rawSignalValue: 18.5,
        atr10Bps: 210,
        volScale: 1.0,
        dvol10Usd: 500_000_000,
        tobUsd: 60_000,
        spreadBps: 1.1,
        wideRecovered: false,
        stopBps: 120,
      },
      pngBase64: SYNTHETIC_PNG_BASE64,
    }),
  )

// Real Dec 24 NVDA answers from cycle b2569334... (redacted, zero private IDs).
const makeRealDec24NvdaResponse = (overrides?: {
  readonly model?: string
  readonly exhaustionChase?: number
  readonly chartIdentifiable?: number
  readonly climacticExhaustion?: number
  readonly directionalConvictionProbs?: Readonly<Record<string, number>>
  readonly directionalConvictionScore?: number
}): V59XenonJevResponse => ({
  model: (overrides?.model ?? V59_XENON_JEV_MODEL) as typeof V59_XENON_JEV_MODEL,
  answers: {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.76 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: (overrides?.climacticExhaustion ?? 0) >= 0.65 ? 'climactic_exhaustion' : 'tight_compression',
      confidence: 0.8,
      probabilities:
        (overrides?.climacticExhaustion ?? 0) >= 0.65
          ? {
              erratic_whipsaw: 0.05,
              tight_compression: 0.1,
              orderly_directional: 0.05,
              climactic_exhaustion: overrides?.climacticExhaustion ?? 0.8,
            }
          : {
              erratic_whipsaw: 0,
              tight_compression: 0.85,
              orderly_directional: 0.15,
              climactic_exhaustion: overrides?.climacticExhaustion ?? 0,
            },
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: 0.97 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: 'aligned_favorable',
      confidence: 1,
      probabilities: { pinned_neutral: 0, aligned_adverse: 0, slicing_whipsaw: 0, aligned_favorable: 1 },
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: 0.42 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: 0.7 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.04 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: 0.05 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: 0.04 },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      score: overrides?.directionalConvictionScore ?? 2.02,
      confidence: 0.75,
      probabilities: overrides?.directionalConvictionProbs ?? { '0': 0, '1': 0.14, '2': 0.7, '3': 0.16, '4': 0 },
    },
    [V59_XENON_QUESTION_NAMES.corridorClarity]: {
      type: 'score',
      score: 2.92,
      confidence: 0.12,
      probabilities: { '0': 0.02, '1': 0.14, '2': 0.16, '3': 0.24, '4': 0.44 },
    },
    [V59_XENON_QUESTION_NAMES.tapeQuality]: {
      type: 'score',
      score: 2.75,
      confidence: 0.68,
      probabilities: { '0': 0, '1': 0.01, '2': 0.29, '3': 0.63, '4': 0.07 },
    },
  },
  usage: { input_tokens: 1100, output_tokens: 80 },
})

const makeV59RequestPayload = (opts: {
  readonly requestId: string
  readonly cycleId: string
  readonly snapshotId?: string
  readonly authorityGenerationHash?: string
  readonly symbol: string
  readonly equityPolicyHash: string
  readonly tag: XenonOrderTag
  readonly side: 'LONG' | 'SHORT'
  readonly originatingMinute?: number
  readonly signalMinute?: number
  readonly observedAt?: string
  readonly expiresAt?: string
  readonly extraFunding?: Record<string, unknown>
}) => ({
  schemaVersion: 'bayn.jev-evaluation-request.v3',
  requestId: opts.requestId,
  cycleId: opts.cycleId,
  authorityGenerationHash: opts.authorityGenerationHash ?? '3'.repeat(64),
  snapshotId: opts.snapshotId ?? '4'.repeat(64),
  symbol: opts.symbol,
  observedAt: opts.observedAt ?? '2026-12-24T15:16:02.312Z',
  expiresAt: opts.expiresAt ?? '2026-12-24T15:16:12.312Z',
  request: {
    protocol: {
      schemaVersion: 'bayn.jev.protocol.v59',
      equityPolicyHash: opts.equityPolicyHash,
    },
    funding: {
      bidMicros: '135000000',
      askMicros: '135020000',
      capitalMicros: '93574900000',
      ...opts.extraFunding,
    },
    numericalState: {
      session: { feed: 'iex', observedAt: opts.observedAt ?? '2026-12-24T15:16:02.312Z' },
      candidate: { quote: { ageMs: 120 } },
      xenonCandidate: {
        schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
        tag: opts.tag,
        side: opts.side,
        stopBps: 120,
        entryPriceMicros: '135010000',
        stopPriceMicros: '133390000',
        lookbackStartMinute: 35,
        lookbackEndMinute: opts.signalMinute ?? 45,
        originatingMinute: opts.originatingMinute ?? 45,
        signalMinute: opts.signalMinute ?? 45,
        originatingBarCloseMicros: '135010000',
        visibleSessionVwap: [134.8],
        featureInputs: {
          symbol: opts.symbol,
          tag: opts.tag,
          side: opts.side,
          rawSignalValue: 18.5,
          atr10Bps: 210,
          volScale: 1.0,
          dvol10Usd: 500_000_000,
          tobUsd: 60_000,
          spreadBps: 1.1,
          wideRecovered: false,
          stopBps: 120,
        },
      },
    },
  },
})

const makeV59ReceiptPayload = (opts: {
  readonly requestId: string
  readonly receiptHash?: string
  readonly jevRequest: V59XenonJevRequest | Record<string, unknown>
  readonly jevRequestHash?: string
  readonly jevStatus?: 'RECEIVED' | 'FAILED' | 'NOT_DISPATCHED'
  readonly response?: unknown
  readonly startedAt?: string
  readonly completedAt?: string
  readonly handoffRecordedAt?: string
}) => ({
  schemaVersion: 'bayn.jev-evaluation-receipt.v3',
  requestId: opts.requestId,
  receiptHash: opts.receiptHash ?? '5'.repeat(64),
  startedAt: opts.startedAt ?? '2026-12-24T15:16:02.594Z',
  completedAt: opts.completedAt ?? '2026-12-24T15:16:03.136Z',
  outcome: {
    status: 'COMPLETED',
    completion: {
      completedAt: opts.completedAt ?? '2026-12-24T15:16:03.136Z',
      handoff: {
        schemaVersion: 'bayn.entry-handoff.v6',
        requestId: opts.requestId,
        recordedAt: opts.handoffRecordedAt ?? '2026-12-24T15:16:02.594Z',
        disposition: {
          status: 'READY',
          jevRequest: opts.jevRequest,
          jevRequestHash: opts.jevRequestHash ?? '6'.repeat(64),
        },
      },
      jev:
        (opts.jevStatus ?? 'RECEIVED') === 'RECEIVED'
          ? {
              status: 'RECEIVED',
              inference: {
                startedAt: opts.startedAt ?? '2026-12-24T15:16:02.594Z',
                completedAt: opts.completedAt ?? '2026-12-24T15:16:03.136Z',
                response: opts.response,
              },
            }
          : { status: opts.jevStatus },
    },
  },
})

const validBatch = {
  batchId: '9'.repeat(64),
  expiresAt: '2026-12-24T15:16:12.312Z',
  completedAt: '2026-12-24T15:16:03.143Z',
  resultHash: 'a'.repeat(64),
  candidateStatus: 'RESOLVED',
  candidateResolutionStatus: 'RECORDED',
  candidateResolutionReceiptHash: '5'.repeat(64),
  candidateReceiptHash: '5'.repeat(64),
}

const validDecision = (overrides?: Record<string, unknown>) => ({
  schemaVersion: 'bayn.paper-cycle-decision.v2',
  decisionHash: 'f'.repeat(64),
  strategyDecisionHash: 'e'.repeat(64),
  recordedAt: '2026-12-24T15:16:04.061Z',
  observedAt: '2026-12-24T15:16:02.312Z',
  decidedAt: '2026-12-24T15:16:04.008Z',
  snapshotId: '4'.repeat(64),
  authorityGenerationHash: '3'.repeat(64),
  selectedSymbols: ['NVDA'],
  entryPlanRejections: {},
  targetWeights: { NVDA: 0.25 },
  orderedIntentIds: ['d'.repeat(64)],
  batchRequestedCandidates: [{ symbol: 'NVDA', requestId: '1'.repeat(64) }],
  batchId: '9'.repeat(64),
  batchExpiresAt: '2026-12-24T15:16:12.312Z',
  batchCompletedAt: '2026-12-24T15:16:03.143Z',
  batchResultHash: 'a'.repeat(64),
  targetPlanStatus: 'PLANNED',
  ...overrides,
})

const validExecution = (overrides?: Record<string, unknown>) => ({
  entryIntentId: 'd'.repeat(64),
  entryIntentDecisionHash: 'e'.repeat(64),
  entryIntentSymbol: 'NVDA',
  entryIntentSide: 'BUY',
  entryIntentState: 'TERMINAL',
  entryIntentTerminalOutcome: 'FILLED',
  entryPlannedQuantityAtoms: '100000000000',
  entryFilledQuantityAtoms: '100000000000',
  entryFillCount: 1,
  entryFillNotionalQtyPriceSum: '13500000000000000000000',
  firstFillAt: '2026-12-24T15:16:04.500Z',
  lastFillAt: '2026-12-24T15:16:04.500Z',
  ...overrides,
})

describe('Jev receipt observability exporter', () => {
  test('extracts displayed bid depth, spread, trade anchor, macro context, and CompositeGateEvidence strictly causally', () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload({
        displayedBidQuantityAtoms: '125000000000',
        includeTradeAnchored: true,
        includeMacro: true,
      }),
      receiptPayload: makeReceiptPayload(true),
      observationQuotes: [
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:02.000Z', bid_size: 40, ask_size: 80 },
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:05.000Z', bid_size: 999, ask_size: 999 },
      ],
      preMarketBars: [
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:28:00.000Z',
          open: 449,
          high: 452,
          low: 448.5,
          close: 450,
          volume: 1000,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:29:00.000Z',
          open: 450,
          high: 453,
          low: 449.5,
          close: 451,
          volume: 2000,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'regular',
          is_final: 1,
          event_at: '2026-12-18T14:30:00.000Z',
          open: 451,
          high: 460,
          low: 440,
          close: 455,
          volume: 99999,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:31:00.000Z',
          open: 451,
          high: 470,
          low: 430,
          close: 465,
          volume: 99999,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 0,
          event_at: '2026-12-18T14:27:00.000Z',
          open: 400,
          high: 500,
          low: 400,
          close: 450,
          volume: 50000,
        },
      ],
      priorRegularCloseMicros: '446000000',
      regularOpenAt: '2026-12-18T14:30:00.000Z',
    })

    expect(row.schemaVersion).toBe('bayn.jev-receipt-observability.v2')
    expect(row.protocolSchemaVersion).toBe('bayn.jev.protocol.v53')
    expect(row.v59PolicyProfile).toBeNull()
    expect(row.v59Filter).toBeNull()
    expect(row.jevApprovalStatus).toBe('LEGACY_UNSCORED')
    expect(row.spreadBps).toBeCloseTo(2.217049, 5)
    expect(row.displayedBidQuantityAtoms).toBe('125000000000')
    expect(row.displayedBidShares).toBe(125)
    expect(row.displayedAskShares).toBe(80)
    expect(row.quoteAgeMs).toBe(250)
    expect(row.quoteFeed).toBe('iex')
    expect(row.tradeAnchoredPriceMicros).toBe('451050000')
    expect(row.compositeEvidenceVersion).toBe('bayn.jev-proposal-evidence.v3')
    expect(row.proposalGateEvidence).toEqual([
      {
        proposalId,
        setup: 'SUPPORT_RECOVERY',
        positionSide: 'LONG',
        stopBeyondStructure: true,
        stopTouchedSinceStructure: false,
        deterministicTargetObstruction: 'ABSENT',
      },
      {
        proposalId: shortProposalId,
        setup: 'RESISTANCE_REJECTION',
        positionSide: 'SHORT',
        stopBeyondStructure: false,
        stopTouchedSinceStructure: true,
        deterministicTargetObstruction: 'PRESENT',
      },
    ])
    expect(row.allProposalsStopBeyondStructure).toBe(false)
    expect(row.anyProposalStopTouchedSinceStructure).toBe(true)
    expect(row.anyProposalDeterministicTargetObstructed).toBe(true)
    expect(row.macroLongRegime).toBe('MILD_HEADWIND')
    expect(row.macroLongMultiplierBps).toBe(7500)
    expect(row.macroShortRegime).toBe('MILD_TAILWIND')
    expect(row.macroShortMultiplierBps).toBe(10000)
    expect(row.preMarket).toEqual({
      feed: 'sip',
      barCount: 2,
      openMicros: '449000000',
      highMicros: '453000000',
      lowMicros: '448500000',
      lastCloseMicros: '451000000',
      rangeBps: 99.778271,
      volume: 3000,
      gapFromPriorCloseBps: 112.107623,
    })
  })

  test('falls back to causal observation quote bid depth and returns honest nulls when CompositeGateEvidence or pre-market bars are absent', () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload(),
      receiptPayload: makeReceiptPayload(false),
      observationQuotes: [
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:02.500Z', bid_size: 42, ask_size: 65 },
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:09.000Z', bid_size: 500, ask_size: 500 },
      ],
    })

    expect(row.displayedBidQuantityAtoms).toBe('42000000000')
    expect(row.displayedBidShares).toBe(42)
    expect(row.displayedAskShares).toBe(65)
    expect(row.compositeEvidenceVersion).toBeNull()
    expect(row.proposalGateEvidence).toEqual([])
    expect(row.allProposalsStopBeyondStructure).toBeNull()
    expect(row.anyProposalStopTouchedSinceStructure).toBeNull()
    expect(row.anyProposalDeterministicTargetObstructed).toBeNull()
    expect(row.preMarket.barCount).toBe(0)
    expect(row.preMarket.rangeBps).toBeNull()
    expect(row.preMarket.gapFromPriorCloseBps).toBeNull()
  })

  test('extracts authentic v59 bayn.entry-handoff.v6 attribution, filter verdict, lags, and policy profile distinction', () => {
    const requestId = 'c5cbb234f796bd802250c2aadac15ea480b7f1eceb63c3b8b3ba66aee1a17065'
    const cycleId = 'b256933476ae8c2c25b50d3e0d8d3c3e5f9db92f24cee8da1e8aaf3ceaa00c36'
    const built = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })
    const nvdaResponse = makeRealDec24NvdaResponse()
    const stratDecHash = '7'.repeat(64)

    const reconciledRow = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId,
        cycleId,
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        originatingMinute: 45,
        signalMinute: 46,
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId,
        jevRequest: built.request,
        jevRequestHash: built.requestHash,
        response: nvdaResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      cycle: {
        cycleId,
        sessionDate: '2026-12-24',
        strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
        state: 'COMPLETED',
        decisionHash: 'c476a68ccc8f40c7832c156d0baad0f9cb5c28a742c671adba1fcc7e6d75815f',
      },
      decision: validDecision({
        decisionHash: 'c476a68ccc8f40c7832c156d0baad0f9cb5c28a742c671adba1fcc7e6d75815f',
        strategyDecisionHash: stratDecHash,
        batchRequestedCandidates: [{ symbol: 'NVDA', requestId }],
        entryPlanRejections: { SMH: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' },
        exitPolicyPlans: { NVDA: { levels: { proposalId } } },
      }),
      execution: validExecution({
        entryIntentDecisionHash: stratDecHash,
        entryFillCount: 2,
        entryFillNotionalQtyPriceSum: '13501500000000000000000',
        lastFillAt: '2026-12-24T15:16:04.750Z',
      }),
    })

    expect(reconciledRow.v59PolicyProfile).toBe('RECONCILED_BASKET_VETO_ONLY')
    expect(reconciledRow.v59AdmissionMode).toBe('VETO_ONLY')
    expect(reconciledRow.handoffSchemaVersion).toBe('bayn.entry-handoff.v6')
    expect(reconciledRow.v59Candidate?.tag).toBe('P2_MID_SEMI')
    expect(reconciledRow.v59Candidate?.sleeveFamily).toBe('MIDDAY_CONTINUATION_BASKET')
    expect(reconciledRow.v59Candidate?.isGraceContinuation).toBe(true)
    expect(reconciledRow.v59Filter?.status).toBe('EVALUATED')
    expect(reconciledRow.v59Filter?.admitted).toBe(true)
    expect(reconciledRow.v59Filter?.rejectionReason).toBeNull()
    expect(reconciledRow.v59Filter?.catalystBand).toBe('UNCERTAIN')
    expect(reconciledRow.v59Filter?.excursionBand).toBe('YES')
    expect(reconciledRow.jevApprovalStatus).toBe('APPROVED')
    expect(reconciledRow.decisionSelected).toBe(true)
    expect(reconciledRow.proposalId).toBe(proposalId)
    expect(reconciledRow.executionOutcome).toBe('FILLED')
    expect(reconciledRow.entryFillVwapPriceAtoms).toBe('135015000000')
    expect(reconciledRow.pairingOutcome).toBe('APPROVED_FILLED')
    expect(reconciledRow.inferenceLatencyMs).toBe(542)
    expect(reconciledRow.availabilityLagMs).toBe(831)
    expect(reconciledRow.decisionLagMs).toBe(1696)

    // Same real Dec 24 NVDA response under ROLLING_CONVICTION must be VETOED.
    const convictionRow = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId,
        cycleId,
        symbol: 'NVDA',
        equityPolicyHash: retainedRollingV59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId,
        jevRequest: built.request,
        jevRequestHash: built.requestHash,
        response: nvdaResponse,
      }),
    })
    expect(convictionRow.v59PolicyProfile).toBe('ROLLING_CONVICTION')
    expect(convictionRow.v59AdmissionMode).toBe('CONVICTION')
    expect(convictionRow.v59Filter?.admitted).toBe(false)
    expect(convictionRow.v59Filter?.rejectionReason).toBe('MIDDLE_BAND_UNCERTAIN')
    expect(convictionRow.jevApprovalStatus).toBe('VETOED')
    expect(convictionRow.pairingOutcome).toBe('VETOED_JEV')

    const morningRow = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId,
        cycleId,
        symbol: 'NVDA',
        equityPolicyHash: morningV59EquityPolicyHash,
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }),
      receiptPayload: null,
    })
    expect(morningRow.v59PolicyProfile).toBe('MORNING_CONVICTION')
    expect(morningRow.v59AdmissionMode).toBe('CONVICTION')
    expect(morningRow.pairingOutcome).toBe('MISSING_RECEIPT')
  })

  test('pairs all lifecycle outcomes and enforces selectedSymbols precedence over provisional entryPlanRejections', () => {
    const builtNvda = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })
    const builtQqq = makeV59BuiltRequest({ symbol: 'QQQ', tag: 'P2_MID_ETF', side: 'LONG' })
    const baseResponse = makeRealDec24NvdaResponse()

    const deferred = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'QQQ',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_ETF',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtQqq.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision({ batchRequestedCandidates: [{ symbol: 'QQQ', requestId: '1'.repeat(64) }] }),
      execution: { entryIntentId: null },
    })
    expect(deferred.pairingOutcome).toBe('APPROVED_DEFERRED_OTHER_LEG')

    const canceled = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtNvda.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution({
        entryIntentTerminalOutcome: 'CANCELED',
        entryFillCount: 0,
        entryFilledQuantityAtoms: '0',
        entryFillNotionalQtyPriceSum: '0',
        firstFillAt: null,
        lastFillAt: null,
      }),
    })
    expect(canceled.executionOutcome).toBe('UNFILLED_CANCELED')
    expect(canceled.pairingOutcome).toBe('APPROVED_UNFILLED')

    const expired = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtNvda.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      cycle: { cycleId: '2'.repeat(64), state: 'BLOCKED', terminalReason: 'BLOCKED_RISK' },
      decision: validDecision(),
      execution: validExecution({
        entryIntentTerminalOutcome: 'EXPIRED',
        entryFillCount: 0,
        entryFilledQuantityAtoms: '0',
        entryFillNotionalQtyPriceSum: '0',
        firstFillAt: null,
        lastFillAt: null,
      }),
    })
    expect(expired.executionOutcome).toBe('UNFILLED_EXPIRED')
    expect(expired.pairingOutcome).toBe('APPROVED_UNFILLED')

    for (const [overrides, expectedReason] of [
      [{ exhaustionChase: 0.85 }, 'RED_FLAG_VETO'],
      [{ chartIdentifiable: 0.2 }, 'UNREADABLE_CHART'],
      [{ climacticExhaustion: 0.8 }, 'REGIME_EXHAUSTION'],
      [
        {
          directionalConvictionProbs: { '0': 0.25, '1': 0.2, '2': 0.1, '3': 0.25, '4': 0.2 },
          directionalConvictionScore: 1.95,
        },
        'BIMODAL_SCORE_RISK',
      ],
    ] as const) {
      const vetoed = extractJevReceiptObservabilityRow({
        requestPayload: makeV59RequestPayload({
          requestId: '1'.repeat(64),
          cycleId: '2'.repeat(64),
          symbol: 'NVDA',
          equityPolicyHash: v59EquityPolicyHash,
          tag: 'P2_MID_SEMI',
          side: 'LONG',
        }),
        receiptPayload: makeV59ReceiptPayload({
          requestId: '1'.repeat(64),
          jevRequest: builtNvda.request,
          response: makeRealDec24NvdaResponse(overrides),
        }),
      })
      expect(vetoed.v59Filter?.admitted).toBe(false)
      expect(vetoed.v59Filter?.rejectionReason).toBe(expectedReason)
      expect(vetoed.pairingOutcome).toBe('VETOED_JEV')
    }

    const basketVeto = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'QQQ',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_ETF',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtQqq.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision({
        batchRequestedCandidates: [{ symbol: 'QQQ', requestId: '1'.repeat(64) }],
        entryPlanRejections: { QQQ: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' },
      }),
    })
    expect(basketVeto.pairingOutcome).toBe('VETOED_BASKET_OR_POLICY')

    const unfunded = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'QQQ',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_ETF',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtQqq.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision({
        batchRequestedCandidates: [{ symbol: 'QQQ', requestId: '1'.repeat(64) }],
        entryPlanRejections: { QQQ: 'NO_FUNDED_CANDIDATES' },
      }),
    })
    expect(unfunded.pairingOutcome).toBe('REJECTED_UNFUNDED')

    const selectedWins = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: 'fd9981b9f86b06519b202d250b4357b7eec5722262ba4c1fd6265339e245eae8',
        symbol: 'NVDA',
        equityPolicyHash: retainedVetoV59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: builtNvda.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision({ entryPlanRejections: { NVDA: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' } }),
      execution: validExecution({
        entryPlannedQuantityAtoms: '50000000000',
        entryFilledQuantityAtoms: '50000000000',
        entryFillNotionalQtyPriceSum: '6750000000000000000000',
      }),
    })
    expect(selectedWins.v59PolicyProfile).toBe('ROLLING_VETO_ONLY')
    expect(selectedWins.decisionSelected).toBe(true)
    expect(selectedWins.decisionRejectionReason).toBeNull()
    expect(selectedWins.pairingOutcome).toBe('APPROVED_FILLED')

    for (const status of ['FAILED', 'NOT_DISPATCHED'] as const) {
      const unavailable = extractJevReceiptObservabilityRow({
        requestPayload: makeV59RequestPayload({
          requestId: '1'.repeat(64),
          cycleId: '2'.repeat(64),
          symbol: 'NVDA',
          equityPolicyHash: v59EquityPolicyHash,
          tag: 'P2_MID_SEMI',
          side: 'LONG',
        }),
        receiptPayload: makeV59ReceiptPayload({
          requestId: '1'.repeat(64),
          jevRequest: builtNvda.request,
          jevStatus: status,
        }),
      })
      expect(unavailable.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
      expect(unavailable.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')
    }
  })

  test('enforces batch binding, validity window, resolution, side matching, missing decision, and no-request identities', () => {
    const builtNvda = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })
    const baseResponse = makeRealDec24NvdaResponse()
    const baseReq = makeV59RequestPayload({
      requestId: '1'.repeat(64),
      cycleId: '2'.repeat(64),
      symbol: 'NVDA',
      equityPolicyHash: v59EquityPolicyHash,
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    const baseRec = makeV59ReceiptPayload({
      requestId: '1'.repeat(64),
      jevRequest: builtNvda.request,
      response: baseResponse,
    })

    // 1. Two distinct snapshots in same cycle & symbol: only the bound snapshot gets APPROVED_FILLED.
    const unbound = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: 'e'.repeat(64),
        cycleId: '2'.repeat(64),
        snapshotId: '8'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: 'e'.repeat(64),
        receiptHash: '7'.repeat(64),
        jevRequest: builtNvda.request,
        response: baseResponse,
      }),
      resolution: { status: 'RECORDED', resolutionHash: '6'.repeat(64), receiptHash: '7'.repeat(64) },
      batch: {
        ...validBatch,
        batchId: 'b'.repeat(64),
        resultHash: 'c'.repeat(64),
        candidateReceiptHash: '7'.repeat(64),
        candidateResolutionReceiptHash: '7'.repeat(64),
      },
      decision: validDecision(),
      execution: validExecution(),
    })
    expect(unbound.jevApprovalStatus).toBe('UNBOUND_TO_DECISION')
    expect(unbound.decisionSelected).toBe(false)
    expect(unbound.decisionSelectionStatus).toBe('UNBOUND_BATCH')
    expect(unbound.pairingOutcome).toBe('UNBOUND_SNAPSHOT')
    expect(unbound.entryIntentId).toBeNull()
    expect(unbound.entryFilledQuantityAtoms).toBeNull()
    expect(unbound.decidedAt).toBeNull()
    expect(unbound.decisionLagMs).toBeNull()

    // 2. Decision before batch completion and before receipt completion.
    for (const badDecidedAt of ['2026-12-24T15:16:03.140Z', '2026-12-24T15:16:03.000Z']) {
      const early = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
        batch: validBatch,
        decision: validDecision({ decidedAt: badDecidedAt }),
        execution: validExecution(),
      })
      expect(early.jevApprovalStatus).toBe('OUTSIDE_VALIDITY_WINDOW')
      expect(early.decisionSelectionStatus).toBe('INVALID_DECISION_WINDOW')
      expect(early.pairingOutcome).toBe('INVALID_DECISION_WINDOW')
      expect(early.entryIntentId).toBeNull()
      expect(early.decisionLagMs).toBeNull()
    }

    // 3. Decision at exact expiry and after expiry.
    for (const badDecidedAt of ['2026-12-24T15:16:12.312Z', '2026-12-24T15:16:12.313Z']) {
      const expiredDecision = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
        batch: validBatch,
        decision: validDecision({ decidedAt: badDecidedAt }),
        execution: validExecution(),
      })
      expect(expiredDecision.jevApprovalStatus).toBe('OUTSIDE_VALIDITY_WINDOW')
      expect(expiredDecision.pairingOutcome).toBe('INVALID_DECISION_WINDOW')
      expect(expiredDecision.entryIntentId).toBeNull()
    }

    // 4. Abandoned / unresolved / mismatched receiptHash / unattempted batch candidate.
    for (const [resolution, batch] of [
      [{ status: 'ABANDONED', abandonedAt: '2026-12-24T15:16:12.500Z' }, validBatch],
      [{ status: null }, validBatch],
      [{ status: 'RECORDED', receiptHash: '0'.repeat(64) }, validBatch],
      [
        { status: 'RECORDED', receiptHash: '5'.repeat(64) },
        { ...validBatch, candidateStatus: 'UNATTEMPTED' },
      ],
      [
        { status: 'RECORDED', receiptHash: '5'.repeat(64) },
        { ...validBatch, candidateResolutionStatus: 'ABANDONED' },
      ],
    ] as const) {
      const bad = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution,
        batch,
        decision: validDecision(),
        execution: validExecution(),
      })
      expect(bad.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
      expect(bad.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')
      expect(bad.entryIntentId).toBeNull()
    }

    // 5. Opposite-side intent, missing side, negative targetWeight, missing decisionHash, intent not in orderedIntentIds.
    for (const [decOverrides, execOverrides] of [
      [{}, { entryIntentSide: 'SELL' }],
      [{}, { entryIntentSide: null }],
      [{}, { entryIntentDecisionHash: null }],
      [{ orderedIntentIds: ['0'.repeat(64)] }, {}],
    ] as const) {
      const badExec = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
        batch: validBatch,
        decision: validDecision(decOverrides),
        execution: validExecution(execOverrides),
      })
      expect(badExec.pairingOutcome).not.toBe('APPROVED_FILLED')
      expect(badExec.entryIntentId).toBeNull()
      expect(badExec.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
    }
    const oppositeWeight = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision({ targetWeights: { NVDA: -0.25 } }),
      execution: validExecution({ entryIntentSide: 'SELL' }),
    })
    expect(oppositeWeight.decisionSelected).toBe(false)
    expect(oppositeWeight.pairingOutcome).not.toBe('APPROVED_FILLED')
    expect(oppositeWeight.entryIntentId).toBeNull()

    // 6. Missing decision NEVER carries jevApprovalStatus === 'APPROVED'.
    const missingDecision = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      cycle: {
        cycleId: '2'.repeat(64),
        sessionDate: '2026-12-24',
        strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
        state: 'BLOCKED',
        terminalReason: 'BLOCKED_UNUSED_ENTRY_EXPIRED',
        decisionHash: null,
      },
    })
    expect(missingDecision.decisionPresent).toBe(false)
    expect(missingDecision.jevApprovalStatus).toBe('MISSING_DECISION')
    expect(missingDecision.pairingOutcome).toBe('MISSING_DECISION')

    // 7. No-request v59 cycles retain identity for all 4 v59 equity policy hashes.
    for (const [doc, expectedProfile, expectedMode, expectedEquityHash] of [
      [retainedMorningV59Document, 'MORNING_CONVICTION', 'CONVICTION', morningV59EquityPolicyHash],
      [retainedRollingV59Document, 'ROLLING_CONVICTION', 'CONVICTION', retainedRollingV59EquityPolicyHash],
      [retainedVetoV59Document, 'ROLLING_VETO_ONLY', 'VETO_ONLY', retainedVetoV59EquityPolicyHash],
      [
        {
          schemaVersion: 'bayn.jev.protocol.v59',
          strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
        },
        'RECONCILED_BASKET_VETO_ONLY',
        'VETO_ONLY',
        v59EquityPolicyHash,
      ],
    ] as const) {
      const strategyProtocolHash = 'strategyProtocolHash' in doc ? doc.strategyProtocolHash : protocolHashFor(doc)
      const noReq = extractCycleWithoutRequestRows({
        cycle: {
          cycleId: '2f401c9519d4cd3c91199f50a6fe93f69f48c3e6eb82c49605f4b4de4cebadef',
          sessionDate: '2026-12-24',
          strategyProtocolHash,
          state: 'BLOCKED',
          terminalReason: 'BLOCKED_UNUSED_ENTRY_EXPIRED',
          decisionHash: null,
        },
      })[0]!
      expect(noReq.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
      expect(noReq.equityPolicyHash).toBe(expectedEquityHash)
      expect(noReq.v59PolicyProfile).toBe(expectedProfile)
      expect(noReq.v59AdmissionMode).toBe(expectedMode)
      expect(noReq.jevApprovalStatus).toBe('MISSING_DECISION')
      expect(noReq.pairingOutcome).toBe('MISSING_DECISION')
    }

    // 8. No-request v58 deterministic selection preserves symbol, selection, and filled entry.
    const v58Rows = extractCycleWithoutRequestRows({
      cycle: {
        cycleId: 'c8a61682372c072eedea5ca2268c98daf50e06d3c332a5af896c1756248db658',
        sessionDate: '2026-12-24',
        strategyProtocolHash: candidateJevProtocolV58Identity.protocolHash,
        state: 'COMPLETED',
        decisionHash: 'f'.repeat(64),
      },
      decision: validDecision({
        selectedSymbols: ['AAPL'],
        targetWeights: { AAPL: 0.25 },
        exitPolicyPlans: { AAPL: { levels: { proposalId } } },
        batchRequestedCandidates: [],
      }),
      execution: validExecution({
        entryIntentSymbol: 'AAPL',
        entryIntentSide: 'BUY',
      }),
    })
    expect(v58Rows).toHaveLength(1)
    expect(v58Rows[0]).toMatchObject({
      protocolSchemaVersion: 'bayn.jev.protocol.v58',
      symbol: 'AAPL',
      decisionSelected: true,
      proposalId,
      jevApprovalStatus: 'DETERMINISTIC_NO_INFERENCE',
      executionOutcome: 'FILLED',
      pairingOutcome: 'DETERMINISTIC_FILLED',
      entryFilledQuantityAtoms: '100000000000',
    })
  })

  test('negative controls: redacts private IDs, fails closed on bad v59 inputs, rejects negative lags, and isolates exit intents', () => {
    const canaries = [
      'CANARY_ACCOUNT_UUID_1234',
      'CANARY_CLIENT_ORDER_ID_5678',
      'CANARY_BROKER_ORDER_ID_9012',
      'CANARY_FILL_ID_3456',
    ] as const
    const built = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })

    const taintedResponse = {
      ...makeRealDec24NvdaResponse(),
      answers: {
        ...makeRealDec24NvdaResponse().answers,
        accountId: canaries[0],
        client_order_id: canaries[1],
        broker_order_id: canaries[2],
        fill_id: canaries[3],
      },
    }

    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
        extraFunding: {
          accountId: canaries[0],
          equityShortEligibility: { accountId: canaries[0], clientOrderId: canaries[1] },
        },
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: built.request,
        response: taintedResponse,
        startedAt: '2026-12-24T15:16:05.000Z',
        completedAt: '2026-12-24T15:16:03.000Z',
      }),
      decision: validDecision({ decidedAt: '2026-12-24T15:16:01.000Z' }),
      execution: validExecution({ entryIntentDecisionHash: '0'.repeat(64) }),
    })

    const json = renderJevReceiptObservabilityJson([row])
    const tsv = renderJevReceiptObservabilityTsv([row])
    for (const canary of canaries) {
      expect(json).not.toContain(canary)
      expect(tsv).not.toContain(canary)
    }
    expect(row.inferenceLatencyMs).toBeNull()
    expect(row.decisionLagMs).toBeNull()
    expect(row.entryIntentId).toBeNull()
    expect(row.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
    expect(row.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
    expect(row.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')

    // Clean v59 response with mismatched closure/exit intent decisionHash must NOT pair.
    const cleanMismatchRow = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: built.request,
        response: makeRealDec24NvdaResponse(),
      }),
      resolution: { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) },
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution({ entryIntentDecisionHash: '0'.repeat(64) }),
    })
    expect(cleanMismatchRow.entryIntentId).toBeNull()
    expect(cleanMismatchRow.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
    expect(cleanMismatchRow.pairingOutcome).toBe('APPROVED_EXECUTION_UNAVAILABLE')

    // Fail-closed: malformed jevRequest, wrong model (jev-1.14.0).
    const badReq = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: { broken: true },
        response: makeRealDec24NvdaResponse(),
      }),
    })
    expect(badReq.v59Filter?.status).toBe('INVALID_REQUEST')
    expect(badReq.v59Filter?.admitted).toBe(false)
    expect(badReq.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
    expect(badReq.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')

    const wrongModel = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: v59EquityPolicyHash,
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: makeV59ReceiptPayload({
        requestId: '1'.repeat(64),
        jevRequest: built.request,
        response: makeRealDec24NvdaResponse({ model: 'jev-1.14.0' }),
      }),
    })
    expect(wrongModel.v59Filter?.admitted).toBe(false)
    expect(wrongModel.v59Filter?.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')
    expect(wrongModel.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
    expect(wrongModel.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')
  })

  test('enforces execution settlement, fill causality, Plan.createdAt allowance, batch membership, policy identity, and omitted v59 requests', () => {
    const builtNvda = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })
    const baseResponse = makeRealDec24NvdaResponse()
    const baseReq = makeV59RequestPayload({
      requestId: '1'.repeat(64),
      cycleId: '2'.repeat(64),
      symbol: 'NVDA',
      equityPolicyHash: v59EquityPolicyHash,
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    const baseRec = makeV59ReceiptPayload({
      requestId: '1'.repeat(64),
      jevRequest: builtNvda.request,
      response: baseResponse,
    })
    const baseRes = { status: 'RECORDED', resolutionHash: '8'.repeat(64), receiptHash: '5'.repeat(64) }

    // 1. Open ACKNOWLEDGED (and PLANNED / APPROVED / IO_STARTED) intents -> PENDING_OR_OPEN, NOT APPROVED_UNFILLED, coverage incomplete.
    for (const openState of ['PLANNED', 'APPROVED', 'IO_STARTED', 'ACKNOWLEDGED'] as const) {
      const openRow = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: baseRes,
        batch: validBatch,
        decision: validDecision(),
        execution: validExecution({
          entryIntentState: openState,
          entryIntentTerminalOutcome: null,
          entryFilledQuantityAtoms: '0',
          entryFillCount: 0,
          entryFillNotionalQtyPriceSum: '0',
          firstFillAt: null,
          lastFillAt: null,
        }),
      })
      expect(openRow.executionOutcome).toBe('PENDING_OR_OPEN')
      expect(openRow.pairingOutcome).toBe('APPROVED_PENDING_OR_OPEN')
      expect(JSON.parse(renderJevReceiptObservabilityJson([openRow])).coverage.executionCoverageComplete).toBe(false)
    }

    // 2. Terminal FILLED with 0/100, 1/100, overfill 101/100, CANCELED 100/100, REJECTED with fills, TERMINAL null outcome -> EXECUTION_UNAVAILABLE.
    for (const badExec of [
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'FILLED',
        entryFilledQuantityAtoms: '0',
        entryFillCount: 0,
        entryFillNotionalQtyPriceSum: '0',
        firstFillAt: null,
        lastFillAt: null,
      },
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'FILLED',
        entryFilledQuantityAtoms: '1000000000',
        entryFillCount: 1,
      },
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'FILLED',
        entryFilledQuantityAtoms: '101000000000',
        entryFillCount: 1,
      },
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'CANCELED',
        entryFilledQuantityAtoms: '100000000000',
        entryFillCount: 1,
      },
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'REJECTED',
        entryFilledQuantityAtoms: '1000000000',
        entryFillCount: 1,
      },
      {
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: null,
        entryFilledQuantityAtoms: '0',
        entryFillCount: 0,
        entryFillNotionalQtyPriceSum: '0',
        firstFillAt: null,
        lastFillAt: null,
      },
    ]) {
      const badRow = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: baseRes,
        batch: validBatch,
        decision: validDecision(),
        execution: validExecution(badExec),
      })
      expect(badRow.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
      expect(badRow.pairingOutcome).toBe('APPROVED_EXECUTION_UNAVAILABLE')
      expect(badRow.entryIntentId).toBeNull()
    }

    // 3. Valid terminal CANCELED with 1/100 partial fill -> PARTIALLY_FILLED / APPROVED_PARTIALLY_FILLED, coverage complete.
    const partialCanceled = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution({
        entryIntentState: 'TERMINAL',
        entryIntentTerminalOutcome: 'CANCELED',
        entryFilledQuantityAtoms: '1000000000',
        entryFillCount: 1,
      }),
    })
    expect(partialCanceled.executionOutcome).toBe('PARTIALLY_FILLED')
    expect(partialCanceled.pairingOutcome).toBe('APPROVED_PARTIALLY_FILLED')
    expect(JSON.parse(renderJevReceiptObservabilityJson([partialCanceled])).coverage.executionCoverageComplete).toBe(
      true,
    )

    // 4. Fill before decision (decidedAt or recordedAt) rejected; Plan.createdAt preceding decision with fill after decision accepted.
    for (const badFillAt of ['2026-12-24T15:16:04.000Z', '2026-12-24T15:16:04.050Z']) {
      const earlyFill = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: baseRes,
        batch: validBatch,
        decision: validDecision(),
        execution: validExecution({ firstFillAt: badFillAt, lastFillAt: badFillAt }),
      })
      expect(earlyFill.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
      expect(earlyFill.pairingOutcome).toBe('APPROVED_EXECUTION_UNAVAILABLE')
    }
    const planBeforeDecision = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution({
        entryIntentCreatedAt: '2026-12-24T15:16:03.500Z',
        entryIntentUpdatedAt: '2026-12-24T15:16:04.500Z',
        firstFillAt: '2026-12-24T15:16:04.500Z',
        lastFillAt: '2026-12-24T15:16:04.500Z',
      }),
    })
    expect(planBeforeDecision.executionOutcome).toBe('FILLED')
    expect(planBeforeDecision.pairingOutcome).toBe('APPROVED_FILLED')

    // 5. Jev completion after batch completion -> INFERENCE_UNAVAILABLE.
    const jevAfterBatch = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: {
        ...baseRec,
        outcome: {
          ...baseRec.outcome,
          completion: {
            ...baseRec.outcome.completion,
            jev: {
              status: 'RECEIVED',
              inference: {
                startedAt: '2026-12-24T15:16:02.594Z',
                completedAt: '2026-12-24T15:16:03.500Z',
                response: baseResponse,
              },
            },
          },
        },
      },
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution(),
    })
    expect(jevAfterBatch.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
    expect(jevAfterBatch.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')
    expect(jevAfterBatch.entryIntentId).toBeNull()
    expect(jevAfterBatch.decisionSelected).toBe(true)
    expect(jevAfterBatch.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
    expect(JSON.parse(renderJevReceiptObservabilityJson([jevAfterBatch])).coverage.executionCoverageComplete).toBe(
      false,
    )

    // 6. Missing batch membership & missing orderedIntentIds fail closed.
    const missingBatch = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: { batchId: null },
      decision: validDecision({ batchId: null, batchResultHash: null, batchRequestedCandidates: null }),
      execution: validExecution(),
    })
    expect(missingBatch.jevApprovalStatus).toBe('INFERENCE_UNAVAILABLE')
    expect(missingBatch.pairingOutcome).toBe('INFERENCE_UNAVAILABLE')
    expect(missingBatch.entryIntentId).toBeNull()

    const candidate = { symbol: 'NVDA', requestId: '1'.repeat(64) }
    for (const batchRequestedCandidates of [null, [{ ...candidate, symbol: 'QQQ' }], [candidate, candidate]]) {
      const unbound = extractJevReceiptObservabilityRow({
        requestPayload: baseReq,
        receiptPayload: baseRec,
        resolution: baseRes,
        batch: validBatch,
        decision: validDecision({ batchRequestedCandidates }),
        execution: validExecution(),
      })
      expect(unbound.jevApprovalStatus).toBe('UNBOUND_TO_DECISION')
      expect(unbound.pairingOutcome).toBe('UNBOUND_SNAPSHOT')
      expect(unbound.entryIntentId).toBeNull()
    }

    const missingOrderedIds = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision({ orderedIntentIds: null }),
      execution: validExecution(),
    })
    expect(missingOrderedIds.executionOutcome).toBe('EXECUTION_UNAVAILABLE')
    expect(missingOrderedIds.pairingOutcome).toBe('APPROVED_EXECUTION_UNAVAILABLE')
    expect(missingOrderedIds.entryIntentId).toBeNull()

    // 7. Unknown v59 policy identity never defaults to CONVICTION or emits VETOED_JEV.
    const unknownPolicy = extractJevReceiptObservabilityRow({
      requestPayload: makeV59RequestPayload({
        requestId: '1'.repeat(64),
        cycleId: '2'.repeat(64),
        symbol: 'NVDA',
        equityPolicyHash: '0'.repeat(64),
        tag: 'P2_MID_SEMI',
        side: 'LONG',
      }),
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision(),
      execution: validExecution(),
    })
    expect(unknownPolicy.v59PolicyProfile).toBe('UNKNOWN_V59_POLICY')
    expect(unknownPolicy.v59AdmissionMode).toBeNull()
    expect(unknownPolicy.jevApprovalStatus).toBe('UNKNOWN_POLICY')
    expect(unknownPolicy.pairingOutcome).toBe('UNKNOWN_POLICY')
    expect(unknownPolicy.entryIntentId).toBeNull()

    // 8. Omitted v59 request on a decided cycle -> MISSING_REQUEST (never DETERMINISTIC_FILLED).
    const omittedV59 = extractCycleWithoutRequestRows({
      cycle: {
        cycleId: '2'.repeat(64),
        sessionDate: '2026-12-24',
        strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
        state: 'COMPLETED',
        decisionHash: 'f'.repeat(64),
      },
      decision: validDecision(),
      execution: validExecution(),
    })
    expect(omittedV59).toHaveLength(1)
    expect(omittedV59[0]).toMatchObject({
      jevApprovalStatus: 'MISSING_REQUEST',
      pairingOutcome: 'MISSING_REQUEST',
      executionOutcome: 'EXECUTION_UNAVAILABLE',
      entryIntentId: null,
    })
    expect(JSON.parse(renderJevReceiptObservabilityJson(omittedV59)).coverage.executionCoverageComplete).toBe(false)

    // 9. Genuine APPROVED_NOT_PLANNED (targetPlanStatus: BLOCKED, orderedIntentIds: []).
    const genuinelyNotPlanned = extractJevReceiptObservabilityRow({
      requestPayload: baseReq,
      receiptPayload: baseRec,
      resolution: baseRes,
      batch: validBatch,
      decision: validDecision({ targetPlanStatus: 'BLOCKED', orderedIntentIds: [] }),
      execution: {},
    })
    expect(genuinelyNotPlanned.executionOutcome).toBe('NO_INTENT')
    expect(genuinelyNotPlanned.pairingOutcome).toBe('APPROVED_NOT_PLANNED')
  })

  test('TSV and CLI expose the receipt observations and coverage', async () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload({ displayedBidQuantityAtoms: '50000000000' }),
      receiptPayload: makeReceiptPayload(true),
    })
    const tsv = renderJevReceiptObservabilityTsv([row])
    const [header, body] = tsv.split('\n')
    expect(header?.split('\t')).toEqual([...observabilityTsvColumns])
    expect(body?.split('\t')).toHaveLength(observabilityTsvColumns.length)
    expect(JSON.parse(renderJevReceiptObservabilityJson([row]))).toMatchObject({
      schemaVersion: 'bayn.jev-receipt-observability-export.v2',
      rowCount: 1,
      coverage: { source: 'ROWS_ONLY', totalRows: 1, requestRowCount: 1, privateIdsRedacted: true },
    })

    const dir = await mkdtemp(join(tmpdir(), 'bayn-jev-obs-export-'))
    try {
      const fixturePath = join(dir, 'fixture.json')
      await writeFile(
        fixturePath,
        JSON.stringify({
          sessionDate: '2026-12-24',
          rows: [
            {
              requestPayload: makeRequestPayload({ displayedBidQuantityAtoms: '50000000000' }),
              receiptPayload: makeReceiptPayload(true),
            },
          ],
          cycles: [
            {
              cycleId: '9'.repeat(64),
              sessionDate: '2026-12-24',
              strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
              state: 'BLOCKED',
              terminalReason: 'BLOCKED_UNUSED_ENTRY_EXPIRED',
              decisionHash: null,
            },
          ],
        }),
      )
      const tsvOut: string[] = []
      const jsonOut: string[] = []
      const makeLayer = (buf: string[]) =>
        Layer.mergeAll(
          NodeFileSystem.layer,
          Stdio.layerTest({
            stdout: () => Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => void buf.push(String(chunk)))),
          }),
        )
      await Effect.runPromise(
        runJevReceiptObservabilityExport(['--fixture', fixturePath, '--format', 'tsv']).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- CLI fixture test
          Effect.provide(makeLayer(tsvOut)),
        ),
      )
      expect(
        tsvOut
          .join('')
          .split('\n')
          .filter((line) => line.length > 0),
      ).toHaveLength(3)
      await Effect.runPromise(
        runJevReceiptObservabilityExport(['--fixture', fixturePath, '--format', 'json']).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- CLI fixture test
          Effect.provide(makeLayer(jsonOut)),
        ),
      )
      const parsed = JSON.parse(jsonOut.join(''))
      expect(parsed.coverage).toMatchObject({
        source: 'FIXTURE',
        totalRows: 2,
        requestRowCount: 1,
        cycleWithoutRequestRowCount: 1,
        cyclesWithMissingDecision: 1,
        v59PolicyProfileCounts: { RECONCILED_BASKET_VETO_ONLY: 1 },
        privateIdsRedacted: true,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('readJevReceiptObservabilityExport runs 3 read-only queries with strict fill/batch joins and zero private IDs in SELECT', async () => {
    const queries: string[] = []
    const builtNvda = makeV59BuiltRequest({ symbol: 'NVDA', tag: 'P2_MID_SEMI', side: 'LONG' })
    const secretAccount = 'CANARY_PG_ACCOUNT_UUID_SECRET'
    const stratHash = 'c'.repeat(64)
    const filledCycleId = 'b'.repeat(64)
    const missingCycleId = 'd'.repeat(64)
    const decisionHash = 'e'.repeat(64)

    let plannedSymbol = 'NVDA'
    const sql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray) => {
          const statement = parts.join('?').trimStart()
          queries.push(statement)
          if (statement.startsWith('SET ')) return Effect.succeed([])
          if (statement.includes('intraday_candidate_observations')) {
            return Effect.succeed([
              {
                requestPayload: makeV59RequestPayload({
                  requestId: '1'.repeat(64),
                  cycleId: filledCycleId,
                  symbol: 'NVDA',
                  equityPolicyHash: v59EquityPolicyHash,
                  tag: 'P2_MID_SEMI',
                  side: 'LONG',
                }),
                receiptPayload: makeV59ReceiptPayload({
                  requestId: '1'.repeat(64),
                  jevRequest: builtNvda.request,
                  response: makeRealDec24NvdaResponse(),
                }),
                receiptHash: '5'.repeat(64),
                resolutionStatus: 'RECORDED',
                resolutionHash: '8'.repeat(64),
                resolutionReceiptHash: '5'.repeat(64),
                resolutionAbandonedAt: null,
                batchId: '9'.repeat(64),
                batchExpiresAt: '2026-12-24T15:16:12.312Z',
                batchCompletedAt: '2026-12-24T15:16:03.143Z',
                batchResultHash: 'a'.repeat(64),
                batchCandidateStatus: 'RESOLVED',
                batchCandidateResolutionStatus: 'RECORDED',
                batchCandidateResolutionReceiptHash: '5'.repeat(64),
                batchCandidateReceiptHash: '5'.repeat(64),
                observationQuotes: [
                  { symbol: 'NVDA', feed: 'iex', event_at: '2026-12-24T15:16:02.000Z', bid_size: 75, ask_size: 90 },
                ],
                preMarketBars: [],
              },
            ])
          }
          if (statement.includes('autonomous_cycle_shadow_decisions')) {
            return Effect.succeed([
              {
                cycleId: filledCycleId,
                sessionDate: '2026-12-24',
                strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
                state: 'COMPLETED',
                terminalReason: null,
                cycleDecisionHash: decisionHash,
                createdAt: '2026-12-24T15:16:01.580Z',
                terminalAt: '2026-12-24T17:45:42.114Z',
                decisionSchemaVersion: 'bayn.paper-cycle-decision.v2',
                decisionHash,
                strategyDecisionHash: stratHash,
                decisionRecordedAt: '2026-12-24T15:16:04.061Z',
                observedAt: '2026-12-24T15:16:02.312Z',
                decidedAt: '2026-12-24T15:16:04.008Z',
                snapshotId: '4'.repeat(64),
                authorityGenerationHash: '3'.repeat(64),
                protocolSchemaVersion: 'bayn.jev.protocol.v59',
                equityPolicyHash: v59EquityPolicyHash,
                selectedSymbols: ['NVDA'],
                entryPlanRejections: {},
                targetWeights: { NVDA: 0.25 },
                exitPolicyPlans: { NVDA: { levels: { proposalId } } },
                orderedIntentIds: ['7'.repeat(64)],
                batchRequestedCandidates: [{ symbol: plannedSymbol, requestId: '1'.repeat(64) }],
                targetPlanStatus: 'PLANNED',
                targetPlanReason: null,
                batchId: '9'.repeat(64),
                batchExpiresAt: '2026-12-24T15:16:12.312Z',
                batchCompletedAt: '2026-12-24T15:16:03.143Z',
                batchResultHash: 'a'.repeat(64),
              },
              {
                cycleId: missingCycleId,
                sessionDate: '2026-12-24',
                strategyProtocolHash: candidateJevProtocolV59Identity.protocolHash,
                state: 'BLOCKED',
                terminalReason: 'BLOCKED_UNUSED_ENTRY_EXPIRED',
                cycleDecisionHash: null,
                createdAt: '2026-12-24T15:17:48.423Z',
                terminalAt: '2026-12-24T15:18:49.727Z',
                decisionSchemaVersion: null,
                decisionHash: null,
                strategyDecisionHash: null,
                decisionRecordedAt: null,
                observedAt: null,
                decidedAt: null,
                snapshotId: null,
                authorityGenerationHash: null,
                protocolSchemaVersion: null,
                equityPolicyHash: null,
                selectedSymbols: null,
                entryPlanRejections: null,
                targetWeights: null,
                exitPolicyPlans: null,
                orderedIntentIds: null,
                batchRequestedCandidates: null,
                targetPlanStatus: null,
                targetPlanReason: null,
                batchId: null,
                batchExpiresAt: null,
                batchCompletedAt: null,
                batchResultHash: null,
              },
            ])
          }
          return Effect.succeed([
            {
              cycleId: filledCycleId,
              intentId: '7'.repeat(64),
              decisionHash: stratHash,
              symbol: 'NVDA',
              side: 'BUY',
              plannedQuantityAtoms: '100000000000',
              state: 'TERMINAL',
              terminalOutcome: 'FILLED',
              createdAt: '2026-12-24T15:16:04.100Z',
              updatedAt: '2026-12-24T15:16:05.000Z',
              fillCount: 1,
              filledQuantityAtoms: '100000000000',
              fillNotionalQtyPriceSum: '13500000000000000000000',
              firstFillAt: '2026-12-24T15:16:04.500Z',
              lastFillAt: '2026-12-24T15:16:04.500Z',
            },
          ])
        },
        { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
      ),
    )

    const exported = await Effect.runPromise(readJevReceiptObservabilityExport(sql, secretAccount, '2026-12-24'))
    expect(queries[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    expect(queries[3]).toContain("cand->'request'->>'requestId' = req.request_id")
    expect(queries[5]).toContain('AND i.account_id = c.account_id')
    expect(queries[5]).toContain('AND f.account_id = i.account_id')
    expect(queries[5]).toContain('AND f.symbol = i.symbol')
    expect(queries[5]).toContain('AND f.side = i.side')
    expect(queries[5]).toContain('AND f.client_order_id = i.client_order_id')
    expect(queries[5]).toContain('AND be.account_id = f.account_id')

    for (const q of [queries[3], queries[4], queries[5]]) {
      const selectClause = q?.split('FROM')[0] ?? ''
      expect(selectClause).not.toContain('account_id')
      expect(selectClause).not.toContain('client_order_id')
      expect(selectClause).not.toContain('broker_order_id')
      expect(selectClause).not.toContain('fill_id')
    }
    expect(exported.accountBindingHash).toBe(computeAccountBindingHash(secretAccount))
    expect(JSON.stringify(exported)).not.toContain(secretAccount)
    expect(renderJevReceiptObservabilityTsv(exported.rows)).not.toContain(secretAccount)
    expect(exported.coverage).toMatchObject({
      source: 'POSTGRES_REPEATABLE_READ',
      totalRows: 2,
      requestRowCount: 1,
      cycleWithoutRequestRowCount: 1,
      totalCycles: 2,
      cyclesWithDecision: 1,
      cyclesWithMissingDecision: 1,
      cyclesWithRequests: 1,
      cyclesWithoutRequests: 1,
      receiptsPresentCount: 1,
      receiptsMissingCount: 0,
      v59PolicyProfileCounts: { RECONCILED_BASKET_VETO_ONLY: 2 },
      pairingOutcomeCounts: { APPROVED_FILLED: 1, MISSING_DECISION: 1 },
      decisionCoverageComplete: true,
      executionCoverageComplete: true,
      privateIdsRedacted: true,
    })

    plannedSymbol = 'QQQ'
    const mismatch = await Effect.runPromise(readJevReceiptObservabilityExport(sql, secretAccount, '2026-12-24'))
    expect(mismatch.coverage.executionCoverageComplete).toBe(false)
    expect(mismatch.rows.every((row) => row.entryIntentId === null)).toBe(true)
    expect(mismatch.rows.find((row) => row.symbol === 'NVDA')?.pairingOutcome).toBe('UNBOUND_SNAPSHOT')
  })

  test('resolveProtocolIdentity accepts both v60 equity policy hashes with or without strategyProtocolHash', () => {
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v60OrderFlowEquityPolicyHash,
        strategyProtocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
      }).policyIdentityKnown,
    ).toBe(true)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v60EquityPolicyHash,
        strategyProtocolHash: candidateJevProtocolV60Identity.protocolHash,
      }).policyIdentityKnown,
    ).toBe(true)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v60OrderFlowEquityPolicyHash,
      }).policyIdentityKnown,
    ).toBe(true)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v60EquityPolicyHash,
      }).policyIdentityKnown,
    ).toBe(true)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v59EquityPolicyHash,
      }).policyIdentityKnown,
    ).toBe(false)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: 'f'.repeat(64),
      }).policyIdentityKnown,
    ).toBe(false)
    expect(
      resolveProtocolIdentity({
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        equityPolicyHash: v60EquityPolicyHash,
        strategyProtocolHash: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
      }).policyIdentityKnown,
    ).toBe(false)
  })
})
