import { describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { sourceTimestamp } from '../broker/observations'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { Authority, KillState, OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus, makeJevBatchResult } from '../jev/batch'
import { decodeJevResponse, prepareJevRequest } from '../jev/contract'
import { decideJevEntry } from '../jev/decision'
import { entryCompletionFixture } from '../jev/entry-inference.test-support'
import { JevOutcome, makeJevEvaluationReceipt } from '../jev/evidence'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { BrokerMode, PolicySchema, StateSchema } from '../risk'
import { strictParseOptions } from '../schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { ExecutionDecisionDocumentSchema } from '../shadow-decision-contract'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { ReplayEntrySizingControlSchema, replayEntrySizingControlSchemaVersion } from './entry-sizing-control'
import {
  evaluateReplayFreshAnchor,
  extractJevEntryDefiningBar,
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  isReplayFreshAnchorGateActive,
  ReplayFreshAnchorControlSchema,
  replayFreshAnchorControlSchemaVersion,
  replayFreshAnchorEvaluationSchemaVersion,
  replayFreshAnchorStopWitnessSchemaVersion,
  resolveFreshAnchorStopWitnessFromFacts,
  type FreshAnchorDefiningBar,
  type FreshAnchorStopWitness,
  type FreshAnchorWitnessClosureFact,
  type FreshAnchorWitnessFillFact,
  type FreshAnchorWitnessOrderFact,
  type FreshAnchorWitnessProtectionCancelFact,
  type FreshAnchorWitnessQueryFacts,
  type FreshAnchorWitnessReconciliationFact,
  type JevEntryDefiningBarInput,
  type ReplayFreshAnchorControl,
} from './fresh-anchor-control'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanReason,
  TargetPlanStatus,
  type QuoteBoundTargetPlannerInput,
} from './index'

const hex = (char: string, suffix = ''): string => `${char.repeat(64 - suffix.length)}${suffix}`
const replayRunId = hex('7')
const replayAccountId = `replay-${replayRunId}`
const otherReplayAccountId = `replay-${hex('8')}`

const controlEdtEst: ReplayFreshAnchorControl = Schema.decodeUnknownSync(
  ReplayFreshAnchorControlSchema,
  strictParseOptions,
)({
  schemaVersion: replayFreshAnchorControlSchemaVersion,
  definitionSha256: frozenFreshAnchorDefinitionSha256,
  timeZone: frozenFreshAnchorTimeZone,
  effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
  sessions: ['2026-09-04', '2026-12-03', '2026-12-04'],
})

const makeDefiningBarInput = (
  setup: 'SUPPORT_RECOVERY' | 'BASE_BREAKOUT' | 'RESISTANCE_REJECTION' | 'BASE_BREAKDOWN',
  barStartAt: string,
  windowEndAt: string,
  minuteBeforeWindowEnd: number,
): JevEntryDefiningBarInput => {
  const barId = `bar_${barStartAt}`
  const source =
    setup === 'SUPPORT_RECOVERY'
      ? ({ setup, supportBarId: barId } as const)
      : setup === 'BASE_BREAKOUT'
        ? ({ setup, firstBarId: barId } as const)
        : setup === 'RESISTANCE_REJECTION'
          ? ({ setup, resistanceBarId: barId } as const)
          : ({ setup, firstBarId: barId } as const)
  return {
    selectedSymbols: ['AAPL'],
    exitPolicy: {
      plans: {
        AAPL: {
          levels: {
            symbol: 'AAPL',
            source,
            sourceStartAt: new Date(Date.parse(windowEndAt) - 10 * 60_000).toISOString(),
            sourceEndAt: windowEndAt,
          },
        },
      },
    },
    evidence: {
      batchPlan: {
        candidates: [
          {
            status: 'REQUESTED',
            symbol: 'AAPL',
            request: {
              request: {
                chartSource: {
                  symbol: 'AAPL',
                  windowEndAt,
                  bars: [{ minuteBeforeWindowEnd: 5 }, { minuteBeforeWindowEnd }, { minuteBeforeWindowEnd: 1 }],
                },
              },
            },
          },
        ],
      },
    },
  }
}

const makeWitnessFactsFixture = (
  overrides: Partial<FreshAnchorWitnessQueryFacts> = {},
): FreshAnchorWitnessQueryFacts => ({
  accountId: replayAccountId,
  symbol: 'AAPL',
  sessionDate: '2026-12-03',
  selectionAt: '2026-12-03T17:15:00.000Z', // 12:15:00 EST
  fills: [],
  orders: [],
  closures: [],
  protectionCancels: [],
  reconciliations: [],
  ...overrides,
})

const makeLongBracketCycleFacts = (options: {
  readonly accountId?: string
  readonly symbol?: string
  readonly sessionDate?: '2026-12-03' | '2026-12-04'
  readonly cycleTag?: string
  readonly entryAt: string
  readonly stopFillAt: string
  readonly stopObservedAt?: string
  readonly stopRecordedAt?: string
  readonly flatPositionObservedAt?: string
  readonly flatReconciledAt: string
  readonly entryPriceAtoms?: string
  readonly stopPriceAtoms?: string
  readonly stopPriceMicros?: string
  readonly stopLimitPriceMicros?: string
  readonly profitLimitPriceMicros?: string
  readonly feeMicros?: string
  readonly quantityAtoms?: string
  readonly closeQuantityAtoms?: string
  readonly realizedPnlMicros?: string
}) => {
  const accountId = options.accountId ?? replayAccountId
  const symbol = options.symbol ?? 'AAPL'
  const sessionDate = options.sessionDate ?? '2026-12-03'
  const tag = options.cycleTag ?? '1'
  const cycleId = hex(tag, '01')
  const intentId = hex(tag, '02')
  const parentClientId = `bayn-${intentId.slice(0, 16)}`
  const parentBrokerId = `brk-parent-${tag}`
  const stopBrokerId = `brk-stop-${tag}`
  const stopPriceMicros = options.stopPriceMicros ?? '99000000'
  const stopLimitPriceMicros = options.stopLimitPriceMicros ?? '98900000'
  const profitLimitPriceMicros = options.profitLimitPriceMicros ?? '102000000'
  const qty = options.quantityAtoms ?? '10000000000' // 10 shares
  const closeQty = options.closeQuantityAtoms ?? qty
  const entryPriceAtoms = options.entryPriceAtoms ?? '100000000000' // $100
  const stopPriceAtoms = options.stopPriceAtoms ?? '98950000000' // $98.95
  const feeMicros = options.feeMicros ?? '0'
  const realizedPnlMicros = options.realizedPnlMicros ?? '-10500000' // -$10.50
  const stopObservedAt = options.stopObservedAt ?? options.stopFillAt
  const stopRecordedAt = options.stopRecordedAt ?? stopObservedAt
  const flatPositionObservedAt = options.flatPositionObservedAt ?? stopObservedAt
  const openEventId = hex(tag, '11')
  const stopEventId = hex(tag, '12')
  const openTxId = hex(tag, '21')
  const stopTxId = hex(tag, '22')
  const openReceiptId = hex(tag, '31')
  const stopReceiptId = hex(tag, '32')
  const protection = {
    _tag: 'Bracket' as const,
    stopPriceMicros,
    stopLimitPriceMicros,
    profitLimitPriceMicros,
  }
  const fills: FreshAnchorWitnessFillFact[] = [
    {
      eventId: openEventId,
      accountId,
      symbol,
      side: 'BUY',
      brokerOrderId: parentBrokerId,
      clientOrderId: parentClientId,
      intentId,
      cycleId,
      cycleSessionDate: sessionDate,
      intentQuantityAtoms: qty,
      intentSide: 'BUY',
      intentClientOrderId: parentClientId,
      intentLimitPriceMicros: '100000000',
      intentProtection: protection,
      quantityAtoms: qty,
      priceAtoms: entryPriceAtoms,
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(options.entryAt)),
      occurredAt: options.entryAt,
      observedAt: options.entryAt,
      accountingTransaction: {
        transactionId: openTxId,
        schemaVersion: 'bayn.accounting-transaction.v2',
        brokerEventId: openEventId,
        intentId,
        accountId,
        symbol,
        side: 'BUY',
        quantityAtoms: qty,
        priceAtoms: entryPriceAtoms,
        feeMicros: '0',
        realizedPnlMicros: '0',
        quantityDeltaAtoms: qty,
        occurredAt: options.entryAt,
      },
      accountingReceipt: {
        receiptId: openReceiptId,
        brokerEventId: openEventId,
        intentId,
        debitMicros: '1000000000',
        creditMicros: '1000000000',
        recordedAt: options.entryAt,
      },
    },
    {
      eventId: stopEventId,
      accountId,
      symbol,
      side: 'SELL',
      brokerOrderId: stopBrokerId,
      clientOrderId: `${parentClientId}-stop`,
      intentId,
      cycleId,
      cycleSessionDate: sessionDate,
      intentQuantityAtoms: qty,
      intentSide: 'BUY',
      intentClientOrderId: parentClientId,
      intentLimitPriceMicros: '100000000',
      intentProtection: protection,
      quantityAtoms: closeQty,
      priceAtoms: stopPriceAtoms,
      feeMicros,
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(options.stopFillAt)),
      occurredAt: options.stopFillAt,
      observedAt: stopObservedAt,
      accountingTransaction: {
        transactionId: stopTxId,
        schemaVersion: 'bayn.accounting-transaction.v2',
        brokerEventId: stopEventId,
        intentId,
        accountId,
        symbol,
        side: 'SELL',
        quantityAtoms: closeQty,
        priceAtoms: stopPriceAtoms,
        feeMicros,
        realizedPnlMicros,
        quantityDeltaAtoms: `-${closeQty}`,
        occurredAt: options.stopFillAt,
      },
      accountingReceipt: {
        receiptId: stopReceiptId,
        brokerEventId: stopEventId,
        intentId,
        debitMicros: '1000000000',
        creditMicros: '1000000000',
        recordedAt: stopRecordedAt,
      },
    },
  ]
  const orders: FreshAnchorWitnessOrderFact[] = [
    {
      eventId: hex(tag, '41'),
      accountId,
      brokerOrderId: parentBrokerId,
      clientOrderId: parentClientId,
      parentBrokerOrderId: null,
      intentId,
      symbol,
      side: 'BUY',
      orderType: 'LIMIT',
      timeInForce: 'DAY',
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      limitPriceMicros: '100000000',
      stopPriceMicros: null,
      occurredAt: options.entryAt,
      observedAt: options.entryAt,
    },
    {
      eventId: hex(tag, '42'),
      accountId,
      brokerOrderId: stopBrokerId,
      clientOrderId: `${parentClientId}-stop`,
      parentBrokerOrderId: parentBrokerId,
      intentId,
      symbol,
      side: 'SELL',
      orderType: 'STOP_LIMIT',
      timeInForce: 'DAY',
      quantityAtoms: qty,
      filledQuantityAtoms: closeQty,
      limitPriceMicros: stopLimitPriceMicros,
      stopPriceMicros,
      occurredAt: options.stopFillAt,
      observedAt: stopObservedAt,
    },
  ]
  const recHash = hex(tag, '51')
  const reconciliations: FreshAnchorWitnessReconciliationFact[] = [
    {
      reconciliationId: hex(tag, '52'),
      accountId,
      expectedHash: recHash,
      observedHash: recHash,
      contentHash: hex(tag, '53'),
      status: 'EXACT',
      discrepancyCount: 0,
      reconciledAt: options.flatReconciledAt,
      positionSnapshotId: hex(tag, '54'),
      positionSnapshotObservedAt: flatPositionObservedAt,
      positionCount: 0,
      openPositionRowCount: 0,
      symbolQuantityAtoms: '0',
    },
  ]
  return { cycleId, intentId, stopEventId, stopTxId, stopReceiptId, fills, orders, reconciliations }
}

const makeShortBracketCycleFacts = (options: {
  readonly accountId?: string
  readonly symbol?: string
  readonly sessionDate?: '2026-12-03' | '2026-12-04'
  readonly cycleTag?: string
  readonly entryAt: string
  readonly stopFillAt: string
  readonly flatReconciledAt: string
  readonly realizedPnlMicros?: string
  readonly standaloneStopLimit?: boolean
}) => {
  const accountId = options.accountId ?? replayAccountId
  const symbol = options.symbol ?? 'AAPL'
  const sessionDate = options.sessionDate ?? '2026-12-03'
  const tag = options.cycleTag ?? '2'
  const cycleId = hex(tag, '01')
  const openIntentId = hex(tag, '02')
  const stopIntentId = options.standaloneStopLimit ? hex(tag, '03') : openIntentId
  const openClientId = `bayn-${openIntentId.slice(0, 16)}`
  const stopClientId = options.standaloneStopLimit ? `bayn-${stopIntentId.slice(0, 16)}` : `${openClientId}-stop`
  const parentBrokerId = `brk-short-parent-${tag}`
  const stopBrokerId = `brk-short-stop-${tag}`
  const qty = '10000000000'
  const stopPriceMicros = '101000000'
  const stopLimitPriceMicros = '101100000'
  const profitLimitPriceMicros = '98000000'
  const realizedPnlMicros = options.realizedPnlMicros ?? '-10500000'
  const openProtection = options.standaloneStopLimit
    ? null
    : {
        _tag: 'EquityShortBracket' as const,
        stopPriceMicros,
        stopLimitPriceMicros,
        profitLimitPriceMicros,
      }
  const stopProtection = options.standaloneStopLimit
    ? { _tag: 'EquityShortStopLimit' as const, stopPriceMicros }
    : openProtection
  const openEventId = hex(tag, '11')
  const stopEventId = hex(tag, '12')
  const openTxId = hex(tag, '21')
  const stopTxId = hex(tag, '22')
  const openReceiptId = hex(tag, '31')
  const stopReceiptId = hex(tag, '32')
  const fills: FreshAnchorWitnessFillFact[] = [
    {
      eventId: openEventId,
      accountId,
      symbol,
      side: 'SELL',
      brokerOrderId: parentBrokerId,
      clientOrderId: openClientId,
      intentId: openIntentId,
      cycleId,
      cycleSessionDate: sessionDate,
      intentQuantityAtoms: qty,
      intentSide: 'SELL',
      intentClientOrderId: openClientId,
      intentLimitPriceMicros: '100000000',
      intentProtection: openProtection,
      quantityAtoms: qty,
      priceAtoms: '100000000000',
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(options.entryAt)),
      occurredAt: options.entryAt,
      observedAt: options.entryAt,
      accountingTransaction: {
        transactionId: openTxId,
        schemaVersion: 'bayn.equity-short-accounting-transaction.v1',
        brokerEventId: openEventId,
        intentId: openIntentId,
        accountId,
        symbol,
        side: 'SELL',
        quantityAtoms: qty,
        priceAtoms: '100000000000',
        feeMicros: '0',
        realizedPnlMicros: '0',
        quantityDeltaAtoms: `-${qty}`,
        occurredAt: options.entryAt,
      },
      accountingReceipt: {
        receiptId: openReceiptId,
        brokerEventId: openEventId,
        intentId: openIntentId,
        debitMicros: '1000000000',
        creditMicros: '1000000000',
        recordedAt: options.entryAt,
      },
    },
    {
      eventId: stopEventId,
      accountId,
      symbol,
      side: 'BUY',
      brokerOrderId: stopBrokerId,
      clientOrderId: stopClientId,
      intentId: stopIntentId,
      cycleId,
      cycleSessionDate: sessionDate,
      intentQuantityAtoms: qty,
      intentSide: options.standaloneStopLimit ? 'BUY' : 'SELL',
      intentClientOrderId: options.standaloneStopLimit ? stopClientId : openClientId,
      intentLimitPriceMicros: options.standaloneStopLimit ? stopLimitPriceMicros : '100000000',
      intentProtection: stopProtection,
      quantityAtoms: qty,
      priceAtoms: '101050000000',
      feeMicros: '0',
      sourceTimestamp: Result.getOrThrow(sourceTimestamp(options.stopFillAt)),
      occurredAt: options.stopFillAt,
      observedAt: options.stopFillAt,
      accountingTransaction: {
        transactionId: stopTxId,
        schemaVersion: 'bayn.equity-short-accounting-transaction.v1',
        brokerEventId: stopEventId,
        intentId: stopIntentId,
        accountId,
        symbol,
        side: 'BUY',
        quantityAtoms: qty,
        priceAtoms: '101050000000',
        feeMicros: '0',
        realizedPnlMicros,
        quantityDeltaAtoms: qty,
        occurredAt: options.stopFillAt,
      },
      accountingReceipt: {
        receiptId: stopReceiptId,
        brokerEventId: stopEventId,
        intentId: stopIntentId,
        debitMicros: '1010500000',
        creditMicros: '1010500000',
        recordedAt: options.stopFillAt,
      },
    },
  ]
  const orders: FreshAnchorWitnessOrderFact[] = [
    ...(options.standaloneStopLimit
      ? []
      : [
          {
            eventId: hex(tag, '41'),
            accountId,
            brokerOrderId: parentBrokerId,
            clientOrderId: openClientId,
            parentBrokerOrderId: null,
            intentId: openIntentId,
            symbol,
            side: 'SELL' as const,
            orderType: 'LIMIT' as const,
            timeInForce: 'DAY' as const,
            quantityAtoms: qty,
            filledQuantityAtoms: qty,
            limitPriceMicros: '100000000',
            stopPriceMicros: null,
            occurredAt: options.entryAt,
            observedAt: options.entryAt,
          },
        ]),
    {
      eventId: hex(tag, '42'),
      accountId,
      brokerOrderId: stopBrokerId,
      clientOrderId: stopClientId,
      parentBrokerOrderId: options.standaloneStopLimit ? null : parentBrokerId,
      intentId: stopIntentId,
      symbol,
      side: 'BUY',
      orderType: 'STOP_LIMIT',
      timeInForce: 'DAY',
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      limitPriceMicros: stopLimitPriceMicros,
      stopPriceMicros,
      occurredAt: options.stopFillAt,
      observedAt: options.stopFillAt,
    },
  ]
  const recHash = hex(tag, '51')
  const reconciliations: FreshAnchorWitnessReconciliationFact[] = [
    {
      reconciliationId: hex(tag, '52'),
      accountId,
      expectedHash: recHash,
      observedHash: recHash,
      contentHash: hex(tag, '53'),
      status: 'EXACT',
      discrepancyCount: 0,
      reconciledAt: options.flatReconciledAt,
      positionSnapshotId: hex(tag, '54'),
      positionSnapshotObservedAt: options.stopFillAt,
      positionCount: 0,
      openPositionRowCount: 0,
      symbolQuantityAtoms: '0',
    },
  ]
  return { cycleId, stopEventId, stopTxId, stopReceiptId, fills, orders, reconciliations }
}

describe('frozen replay fresh-anchor candidate control (SHA-256 45e08ae2)', () => {
  test('pins frozen definition SHA-256, America/New_York 12:00 cutoff and rejects mutations', () => {
    expect(controlEdtEst.definitionSha256).toBe('45e08ae2b321db71cb33af510b19bc4036a43da1ec4d3e4bbe6ba4fa94be9446')
    expect(controlEdtEst.timeZone).toBe('America/New_York')
    expect(controlEdtEst.effectiveFromLocalTime).toBe('12:00:00.000')

    // Reject altered definition SHA-256, non-noon cutoff, wrong timezone, duplicates, unsorted dates.
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          ReplayFreshAnchorControlSchema,
          strictParseOptions,
        )({
          ...controlEdtEst,
          definitionSha256: hex('9'),
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          ReplayFreshAnchorControlSchema,
          strictParseOptions,
        )({
          ...controlEdtEst,
          effectiveFromLocalTime: '11:59:59.000',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          ReplayFreshAnchorControlSchema,
          strictParseOptions,
        )({
          ...controlEdtEst,
          timeZone: 'UTC',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          ReplayFreshAnchorControlSchema,
          strictParseOptions,
        )({
          ...controlEdtEst,
          sessions: ['2026-12-04', '2026-12-03'],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          ReplayFreshAnchorControlSchema,
          strictParseOptions,
        )({
          ...controlEdtEst,
          sessions: ['2026-12-03', '2026-12-03'],
        }),
      ),
    ).toBe(true)
  })

  test('enforces exact inclusive 12:00 America/New_York gate across EDT (16:00Z) and EST (17:00Z)', () => {
    // EDT: 2026-09-04 noon is 16:00:00.000Z
    expect(isReplayFreshAnchorGateActive(controlEdtEst, '2026-09-04', '2026-09-04T15:59:59.999Z')).toEqual({
      active: false,
      cutoffAt: '2026-09-04T16:00:00.000Z',
    })
    expect(isReplayFreshAnchorGateActive(controlEdtEst, '2026-09-04', '2026-09-04T16:00:00.000Z')).toEqual({
      active: true,
      cutoffAt: '2026-09-04T16:00:00.000Z',
    })
    // EST: 2026-12-03 noon is 17:00:00.000Z
    expect(isReplayFreshAnchorGateActive(controlEdtEst, '2026-12-03', '2026-12-03T16:59:59.999Z')).toEqual({
      active: false,
      cutoffAt: '2026-12-03T17:00:00.000Z',
    })
    expect(isReplayFreshAnchorGateActive(controlEdtEst, '2026-12-03', '2026-12-03T17:00:00.000Z')).toEqual({
      active: true,
      cutoffAt: '2026-12-03T17:00:00.000Z',
    })
    // Unregistered date remains inactive
    expect(isReplayFreshAnchorGateActive(controlEdtEst, '2026-12-02', '2026-12-02T17:30:00.000Z')).toEqual({
      active: false,
      cutoffAt: null,
    })
  })

  test.each([
    { setup: 'BASE_BREAKDOWN' as const, expectedKey: 'BASE_BREAKDOWN.firstBarId' as const },
    { setup: 'BASE_BREAKOUT' as const, expectedKey: 'BASE_BREAKOUT.firstBarId' as const },
    { setup: 'RESISTANCE_REJECTION' as const, expectedKey: 'RESISTANCE_REJECTION.resistanceBarId' as const },
    { setup: 'SUPPORT_RECOVERY' as const, expectedKey: 'SUPPORT_RECOVERY.supportBarId' as const },
  ])(
    'extracts exact defining bar start for $setup ($expectedKey) and verifies snapshot.bars',
    ({ setup, expectedKey }) => {
      const windowEndAt = '2026-12-03T17:15:00.000Z'
      const barStartAt = '2026-12-03T17:12:00.000Z'
      const input = makeDefiningBarInput(setup, barStartAt, windowEndAt, 3)
      const extracted = Result.getOrThrow(extractJevEntryDefiningBar(input, [{ symbol: 'AAPL', eventAt: barStartAt }]))
      expect(extracted).toEqual({
        symbol: 'AAPL',
        setup,
        barKey: expectedKey,
        barId: `bar_${barStartAt}`,
        barStartAt,
      })

      // Missing from snapshot.bars fails closed.
      expect(
        Result.isFailure(extractJevEntryDefiningBar(input, [{ symbol: 'AAPL', eventAt: '2026-12-03T17:13:00.000Z' }])),
      ).toBe(true)
      // Missing from chartSource fails closed.
      const missingFromChart = makeDefiningBarInput(setup, '2026-12-03T17:11:00.000Z', windowEndAt, 3)
      expect(Result.isFailure(extractJevEntryDefiningBar(missingFromChart))).toBe(true)
    },
  )

  test('resolves long & short losing protective stops, strict ties, partial/multiple fills, late fills, isolation and session reset', () => {
    // 1. Morning long losing stop (11:30 EST) creates witness for afternoon selection (12:15 EST).
    const morningLong = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z', // 11:30 EST
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
    })
    const longWitness = Result.getOrThrow(
      resolveFreshAnchorStopWitnessFromFacts(
        makeWitnessFactsFixture({
          fills: morningLong.fills,
          orders: morningLong.orders,
          reconciliations: morningLong.reconciliations,
        }),
      ),
    )
    expect(longWitness).toMatchObject({
      schemaVersion: replayFreshAnchorStopWitnessSchemaVersion,
      accountId: replayAccountId,
      symbol: 'AAPL',
      sessionDate: '2026-12-03',
      cycleId: morningLong.cycleId,
      stopSource: 'NATIVE_STOP_LIMIT',
      lastStopFillAt: '2026-12-03T16:30:00.000000000Z',
      netRealizedPnlMicros: '-10500000',
    })

    // Strict tie: definingBar.barStartAt === lastStopFillAt -> STALE_ANCHOR_SKIPPED
    const tieBar: FreshAnchorDefiningBar = {
      symbol: 'AAPL',
      setup: 'SUPPORT_RECOVERY',
      barKey: 'SUPPORT_RECOVERY.supportBarId',
      barId: 'bar_2026-12-03T16:30:00.000Z',
      barStartAt: '2026-12-03T16:30:00.000Z',
    }
    expect(
      Result.getOrThrow(
        evaluateReplayFreshAnchor({
          control: controlEdtEst,
          sessionDate: '2026-12-03',
          selectionAt: '2026-12-03T17:15:00.000Z',
          definingBar: tieBar,
          stopWitness: longWitness,
        }),
      ).outcome,
    ).toBe('STALE_ANCHOR_SKIPPED')

    // Strictly after witness: definingBar.barStartAt > lastStopFillAt -> FRESH_ANCHOR_ALLOWED
    const freshBar: FreshAnchorDefiningBar = {
      symbol: 'AAPL',
      setup: 'BASE_BREAKOUT',
      barKey: 'BASE_BREAKOUT.firstBarId',
      barId: 'bar_2026-12-03T16:31:00.000Z',
      barStartAt: '2026-12-03T16:31:00.000Z',
    }
    expect(
      Result.getOrThrow(
        evaluateReplayFreshAnchor({
          control: controlEdtEst,
          sessionDate: '2026-12-03',
          selectionAt: '2026-12-03T17:15:00.000Z',
          definingBar: freshBar,
          stopWitness: longWitness,
        }),
      ).outcome,
    ).toBe('FRESH_ANCHOR_ALLOWED')

    // 2. Short losing stops (both EquityShortBracket and standalone EquityShortStopLimit).
    for (const standaloneStopLimit of [false, true]) {
      const shortStop = makeShortBracketCycleFacts({
        cycleTag: standaloneStopLimit ? '3' : '2',
        entryAt: '2026-12-03T16:20:00.000Z',
        stopFillAt: '2026-12-03T16:40:00.000Z',
        flatReconciledAt: '2026-12-03T16:40:02.000Z',
        standaloneStopLimit,
      })
      const witness = Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: shortStop.fills,
            orders: shortStop.orders,
            reconciliations: shortStop.reconciliations,
          }),
        ),
      )
      expect(witness).toMatchObject({
        cycleId: shortStop.cycleId,
        stopSource: 'NATIVE_STOP_LIMIT',
        lastStopFillAt: '2026-12-03T16:40:00.000000000Z',
        netRealizedPnlMicros: '-10500000',
      })
    }

    // 3. Same-pass ticking-clock reconciliation where positionsSnapshotObservedAt < fillObservedAt <= reconciledAt < selectionAt.
    const samePassStop = makeLongBracketCycleFacts({
      cycleTag: '4',
      entryAt: '2026-12-03T16:00:00.000Z',
      stopFillAt: '2026-12-03T16:25:00.000Z',
      flatPositionObservedAt: '2026-12-03T16:25:00.100Z',
      stopObservedAt: '2026-12-03T16:25:00.200Z',
      stopRecordedAt: '2026-12-03T16:25:00.250Z',
      flatReconciledAt: '2026-12-03T16:25:00.300Z',
    })
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: samePassStop.fills,
            orders: samePassStop.orders,
            reconciliations: samePassStop.reconciliations,
          }),
        ),
      )?.cycleId,
    ).toBe(samePassStop.cycleId)

    // 4. Session boundary reset: Dec 3 losing stop creates NO witness on Dec 4.
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            sessionDate: '2026-12-04',
            selectionAt: '2026-12-04T17:15:00.000Z',
            fills: morningLong.fills,
            orders: morningLong.orders,
            reconciliations: morningLong.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    // 5. Account and symbol isolation: stop on another account or MSFT creates NO witness for (replayAccountId, AAPL).
    const otherAccountStop = makeLongBracketCycleFacts({
      accountId: otherReplayAccountId,
      cycleTag: '5',
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
    })
    const otherSymbolStop = makeLongBracketCycleFacts({
      symbol: 'MSFT',
      cycleTag: '6',
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
    })
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: [...otherAccountStop.fills, ...otherSymbolStop.fills],
            orders: [...otherAccountStop.orders, ...otherSymbolStop.orders],
            reconciliations: [...otherAccountStop.reconciliations, ...otherSymbolStop.reconciliations],
          }),
        ),
      ),
    ).toBeNull()

    // 6. Late fill / strict tie at selectionAt: observedAt === selectionAt or reconciledAt === selectionAt is causally invisible.
    const tiedObserved = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T17:14:59.000Z',
      stopObservedAt: '2026-12-03T17:15:00.000Z',
      flatReconciledAt: '2026-12-03T17:15:00.000Z',
    })
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: tiedObserved.fills,
            orders: tiedObserved.orders,
            reconciliations: tiedObserved.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    const tiedReconciled = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T17:14:58.000Z',
      stopObservedAt: '2026-12-03T17:14:59.000Z',
      flatReconciledAt: '2026-12-03T17:15:00.000Z',
    })
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: tiedReconciled.fills,
            orders: tiedReconciled.orders,
            reconciliations: tiedReconciled.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    // 7. Non-witnesses: breakeven / profitable stop, canceled unfilled stop order, and non-stop exits.
    const profitableStop = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
      stopPriceAtoms: '100000000000',
      realizedPnlMicros: '0',
    })
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: profitableStop.fills,
            orders: profitableStop.orders,
            reconciliations: profitableStop.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    // Canceled zero-fill stop order (no fills) creates no witness.
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            orders: morningLong.orders.map((order) => ({ ...order, filledQuantityAtoms: '0' })),
            reconciliations: morningLong.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    // 8. Partial / multiple stop fills: open partial creates no witness; second fill completing flat creates witness at latest fill.
    const partialOnly = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
      quantityAtoms: '10000000000',
      closeQuantityAtoms: '4000000000',
      realizedPnlMicros: '-4200000',
    })
    // While position is still open (6 shares left) -> no flat rec yet -> null.
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: partialOnly.fills,
            orders: partialOnly.orders,
            reconciliations: partialOnly.reconciliations.map((rec) => ({
              ...rec,
              positionCount: 1,
              openPositionRowCount: 1,
              symbolQuantityAtoms: '6000000000',
            })),
          }),
        ),
      ),
    ).toBeNull()

    // Add second stop fill (6 shares) + exact flat rec -> witness carries BOTH fills and latest timestamp!
    const secondStopEventId = hex('1', '13')
    const secondStopTxId = hex('1', '23')
    const secondStopReceiptId = hex('1', '33')
    const firstStopFill = partialOnly.fills[1]
    if (
      firstStopFill === undefined ||
      firstStopFill.accountingTransaction === null ||
      firstStopFill.accountingReceipt === null
    ) {
      throw new Error('Expected first partial stop fill')
    }
    const secondStopFill: FreshAnchorWitnessFillFact = {
      ...firstStopFill,
      eventId: secondStopEventId,
      quantityAtoms: '6000000000',
      sourceTimestamp: '2026-12-03T16:31:00.000000000Z',
      occurredAt: '2026-12-03T16:31:00.000Z',
      observedAt: '2026-12-03T16:31:00.000Z',
      accountingTransaction: {
        ...firstStopFill.accountingTransaction,
        transactionId: secondStopTxId,
        brokerEventId: secondStopEventId,
        quantityAtoms: '6000000000',
        realizedPnlMicros: '-6300000',
        quantityDeltaAtoms: '-6000000000',
        occurredAt: '2026-12-03T16:31:00.000Z',
      },
      accountingReceipt: {
        ...firstStopFill.accountingReceipt,
        receiptId: secondStopReceiptId,
        brokerEventId: secondStopEventId,
        recordedAt: '2026-12-03T16:31:00.000Z',
      },
    }
    const multiFillWitness = Result.getOrThrow(
      resolveFreshAnchorStopWitnessFromFacts(
        makeWitnessFactsFixture({
          fills: [...partialOnly.fills, secondStopFill],
          orders: partialOnly.orders.map((order) =>
            order.orderType === 'STOP_LIMIT' ? { ...order, filledQuantityAtoms: '10000000000' } : order,
          ),
          reconciliations: partialOnly.reconciliations.map((rec) => ({
            ...rec,
            reconciledAt: '2026-12-03T16:31:05.000Z',
            positionSnapshotObservedAt: '2026-12-03T16:31:00.000Z',
          })),
        }),
      ),
    )
    expect(multiFillWitness).toMatchObject({
      lastStopFillAt: '2026-12-03T16:31:00.000000000Z',
      fillEventIds: [firstStopFill.eventId, secondStopEventId].toSorted(),
      netRealizedPnlMicros: '-10500000',
    })

    // 9. Controller PROTECTIVE_STOP and PROTECTION_RELEASED (after PROTECTIVE_STOP vs PROFIT_TARGET cancel).
    const closeCycleId = hex('9', '01')
    const closeEntryIntentId = hex('9', '02')
    const closeExitIntentId = hex('9', '03')
    const controllerFills: FreshAnchorWitnessFillFact[] = [
      {
        ...morningLong.fills[0]!,
        eventId: hex('9', '11'),
        intentId: closeEntryIntentId,
        cycleId: closeCycleId,
        intentProtection: null,
        accountingTransaction: {
          ...morningLong.fills[0]!.accountingTransaction!,
          transactionId: hex('9', '21'),
          brokerEventId: hex('9', '11'),
          intentId: closeEntryIntentId,
        },
        accountingReceipt: {
          ...morningLong.fills[0]!.accountingReceipt!,
          receiptId: hex('9', '31'),
          brokerEventId: hex('9', '11'),
          intentId: closeEntryIntentId,
        },
      },
      {
        ...morningLong.fills[1]!,
        eventId: hex('9', '12'),
        intentId: closeExitIntentId,
        cycleId: closeCycleId,
        intentProtection: null,
        accountingTransaction: {
          ...morningLong.fills[1]!.accountingTransaction!,
          transactionId: hex('9', '22'),
          brokerEventId: hex('9', '12'),
          intentId: closeExitIntentId,
        },
        accountingReceipt: {
          ...morningLong.fills[1]!.accountingReceipt!,
          receiptId: hex('9', '32'),
          brokerEventId: hex('9', '12'),
          intentId: closeExitIntentId,
        },
      },
    ]
    const stopClosure: FreshAnchorWitnessClosureFact = {
      cycleId: closeCycleId,
      decisionHash: hex('9', '61'),
      orderedIntentIds: [closeExitIntentId],
      strategySchemaVersion: 'bayn.jev-exit-target.v5',
      exitReason: 'PROTECTIVE_STOP',
    }
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: controllerFills,
            closures: [stopClosure],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      )?.stopSource,
    ).toBe('PROTECTIVE_STOP_CLOSURE')

    // PROFIT_TARGET closure is NOT a stop witness even if realized PnL is negative.
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: controllerFills,
            closures: [{ ...stopClosure, exitReason: 'PROFIT_TARGET' }],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      ),
    ).toBeNull()

    // PROTECTION_RELEASED after PROTECTIVE_STOP cancel IS a witness; after PROFIT_TARGET cancel is NOT.
    const releaseCancel: FreshAnchorWitnessProtectionCancelFact = {
      cycleId: closeCycleId,
      accountId: replayAccountId,
      symbol: 'AAPL',
      intentId: closeEntryIntentId,
      reanchor: false,
      requestedAt: '2026-12-03T16:29:50.000Z',
      exitTargetReason: 'PROTECTIVE_STOP',
    }
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: controllerFills,
            closures: [{ ...stopClosure, exitReason: 'PROTECTION_RELEASED' }],
            protectionCancels: [releaseCancel],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      )?.stopSource,
    ).toBe('PROTECTION_RELEASED_AFTER_STOP')
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: controllerFills,
            closures: [{ ...stopClosure, exitReason: 'PROTECTION_RELEASED' }],
            protectionCancels: [{ ...releaseCancel, exitTargetReason: 'PROFIT_TARGET' }],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      ),
    ).toBeNull()
  })

  test('fails closed on missing or contradictory evidence', () => {
    const base = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
    })

    // Non-replay account rejected.
    expect(
      Result.isFailure(resolveFreshAnchorStopWitnessFromFacts(makeWitnessFactsFixture({ accountId: 'live-123' }))),
    ).toBe(true)

    // Contradictory EXACT reconciliation with discrepancies > 0.
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: base.fills,
            orders: base.orders,
            reconciliations: base.reconciliations.map((rec) => ({ ...rec, discrepancyCount: 1 })),
          }),
        ),
      ),
    ).toBe(true)

    // Contradictory position_count vs openPositionRowCount.
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: base.fills,
            orders: base.orders,
            reconciliations: base.reconciliations.map((rec) => ({ ...rec, positionCount: 1, openPositionRowCount: 0 })),
          }),
        ),
      ),
    ).toBe(true)

    // Missing accounting receipt despite subsequent EXACT flat reconciliation.
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: [base.fills[0]!, { ...base.fills[1]!, accountingReceipt: null }],
            orders: base.orders,
            reconciliations: base.reconciliations,
          }),
        ),
      ),
    ).toBe(true)

    // Claimed EXACT flat reconciliation while accounted cycle net quantity is non-zero.
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: [
              base.fills[0]!,
              {
                ...base.fills[1]!,
                quantityAtoms: '4000000000',
                accountingTransaction: {
                  ...base.fills[1]!.accountingTransaction!,
                  quantityAtoms: '4000000000',
                  quantityDeltaAtoms: '-4000000000',
                },
              },
            ],
            orders: base.orders,
            reconciliations: base.reconciliations,
          }),
        ),
      ),
    ).toBe(true)

    // Unproven native protection closing fill (no matching STOP_LIMIT order).
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: base.fills,
            orders: [base.orders[0]!],
            reconciliations: base.reconciliations,
          }),
        ),
      ),
    ).toBe(true)
  })

  test('binds native LONG and SHORT ExecutionDecisionDocuments (unchanged on fresh/no-witness, sealed NO_TRADE on stale skip, rejects observe/live/mix)', async () => {
    const calendar = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          { date: '2026-12-03', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
          { date: '2026-12-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
        ],
        { start: '2026-12-03', end: '2026-12-04' },
      ),
    )

    const runNativeDecisionCase = async (direction: 'long' | 'short') => {
      const atNoon = '2026-12-03T17:15:00.000Z' // 12:15:00 EST
      const native = nativeJevFixture(
        JevPurpose.Entry,
        atNoon,
        replayAccountId,
        defaultJevProtocolDocument,
        hex('8'),
        { AAPL: 0.02, AMZN: 0.01 },
        calendar,
        true,
        true,
        direction === 'short',
      )
      const simulatedSource = (query: Parameters<typeof constructSimulatedSnapshot>[2]) =>
        ({
          runId: replayRunId,
          sourceManifestHash: hex('c'),
          marketSources: [
            {
              universeId: query.universeId,
              universeSymbolHash: query.universeSymbolHash,
              symbols: query.universe,
              topics: { ...query.sourceTopics, features: equityMarketProfile.streamingInput.featureTopic },
            },
          ] as const,
          deliveryModel: {
            schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
            description: 'Deterministic replay fixture arrivals',
            tieBreak: 'availability-topic-partition-offset' as const,
          },
        }) as const
      const toSimulated = (
        cut: ReturnType<typeof streamingFixtureFromRaw>['cut'],
        query: Parameters<typeof constructSimulatedSnapshot>[2],
      ) => {
        const source = simulatedSource(query)
        return Result.getOrThrow(
          constructSimulatedSnapshot(
            {
              runId: replayRunId,
              source,
              marketSources: source.marketSources,
              projection: { ...cut.projection, epoch: `historical-${replayRunId}`, availabilityMode: 'simulated' },
              processedRecords: cut.projection.sequence,
              suppliedOffsets: cut.projection.offsets,
              lastArrival: null,
            },
            source,
            query,
          ),
        )
      }

      const decisionCapture = streamingFixtureFromRaw(native.snapshot, native.query)
      const decisionSnapshot = toSimulated(decisionCapture.cut, decisionCapture.query)
      const observation = Result.getOrThrow(
        makeJevObservation({
          ...native.input,
          snapshot: decisionSnapshot,
          ...(direction === 'short'
            ? { equityShortEligibility: { AAPL: shortEligibilityFixture(replayAccountId, 'AAPL', atNoon) } }
            : {}),
        }),
      )
      const decidedAt = atNoon
      const evidence = (() => {
        if (direction === 'long') {
          const baseEvidence = nativeJevDecisionEvidence({ protocol: native.protocol, observation }, true)
          return {
            ...baseEvidence,
            decidedAt,
            batchResult: nativeJevBatchResult(baseEvidence.batchPlan, decidedAt, (symbol) => symbol === 'AAPL'),
          }
        }
        const batchPlan = Result.getOrThrow(
          makeJevTradingSignalBatch({
            observation: observation.payload,
            expiresAt: new Date(Date.parse(atNoon) + native.protocol.inferenceValidityMs).toISOString(),
            planVersion: JevBatchPlanVersion.V8,
          }),
        )
        const initial = nativeJevBatchResult(batchPlan, decidedAt, (symbol) => symbol === 'AAPL')
        const candidates = initial.candidates.map((candidate) => {
          if (
            candidate.symbol !== 'AAPL' ||
            candidate.status !== 'RESOLVED' ||
            candidate.receipt?.outcome.status !== JevOutcome.Completed
          )
            return candidate
          const request = batchPlan.candidates.find((row) => row.symbol === candidate.symbol)
          if (request?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing short request')
          const completion = entryCompletionFixture(request.request, decidedAt)
          const disposition = completion.handoff.disposition
          if (disposition.status !== 'READY' || completion.jev.status !== 'RECEIVED')
            throw new Error('Missing short proposals')
          const prepared = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
          const response = Result.getOrThrow(
            decodeJevResponse(prepared.request, {
              model: prepared.request.model,
              answers: Object.fromEntries(
                Object.keys(prepared.request.questions).map((name) => [
                  name,
                  {
                    type: 'noul',
                    noul:
                      (name.includes('resistance_rejection') || name.includes('base_breakdown')) &&
                      !name.endsWith('_target_obstructed')
                        ? 0.9
                        : 0.1,
                  },
                ]),
              ),
              usage: { input_tokens: 200, output_tokens: 0 },
            }),
          )
          const receipt = Result.getOrThrow(
            makeJevEvaluationReceipt(request.request, {
              schemaVersion: 'bayn.jev-evaluation-receipt.v3',
              requestId: request.request.requestId,
              startedAt: decidedAt,
              completedAt: decidedAt,
              outcome: {
                status: JevOutcome.Completed,
                completion: {
                  ...completion,
                  jev: {
                    status: 'RECEIVED',
                    inference: {
                      ...completion.jev.inference,
                      response,
                      responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                    },
                  },
                },
              },
            }),
          )
          const resolution = { ...candidate.resolution, receiptHash: receipt.receiptHash }
          const { resolutionHash: _old, ...resMaterial } = resolution
          return {
            ...candidate,
            receipt,
            resolution: { ...resMaterial, resolutionHash: Result.getOrThrow(canonicalHashV1Result(resMaterial)) },
          }
        })
        const batchResult = Result.getOrThrow(
          makeJevBatchResult(batchPlan, {
            schemaVersion: 'bayn.jev-batch-result.v1',
            batchId: batchPlan.batchId,
            completedAt: decidedAt,
            candidates,
          }),
        )
        return { observation: observation.payload, batchPlan, batchResult, decidedAt }
      })()
      const decision = Result.getOrThrow(decideJevEntry(evidence))
      expect(decision.selectedSymbols).toEqual(['AAPL'])
      if (direction === 'short') {
        expect(decision.targetWeights['AAPL']).toBeLessThan(0)
      } else {
        expect(decision.targetWeights['AAPL']).toBeGreaterThan(0)
      }
      const definingBar = Result.getOrThrow(extractJevEntryDefiningBar(decision, decisionSnapshot.bars))
      expect(definingBar.symbol).toBe('AAPL')

      const {
        candidateEvidencePolicy: _candidates,
        candidateSymbols: _symbols,
        ...pricingQueryBase
      } = decisionCapture.query
      const pricingSnapshot = toSimulated(decisionCapture.cut, {
        ...pricingQueryBase,
        observedAt: decision.decidedAt,
        symbols: decision.selectedSymbols,
        purpose: IntradaySnapshotPurpose.EntryPricing,
      })
      const compiled = Result.getOrThrow(compileJevEntry(decision, decisionSnapshot, pricingSnapshot))
      const broker = observation.payload.portfolio.brokerState
      const cycle = {
        ...makeInitialCycle(native.draft, observation.payload.observedAt),
        state: CycleState.Active,
      }
      const market = compiled.executionMarketData
      const execPolicy = Schema.decodeUnknownSync(PolicySchema)({
        schemaVersion: 'bayn.execution-risk-policy.v4',
        accountId: replayAccountId,
        brokerMode: BrokerMode.Execution,
        allowedSymbols: native.protocol.candidateSymbols,
        allowedOrderTypes: [OrderType.Limit],
        allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
        maxOrderNotionalMicros: '100000000000',
        maxSymbolExposureMicros: '100000000000',
        maxGrossExposureMicros: '100000000000',
        maxNetExposureMicros: '100000000000',
        maxDailyTradedNotionalMicros: '200000000000',
        maxDailyLossMicros: '1000000000',
        maxDrawdownMicros: '1000000000',
        maxIntentAgeMs: 120_000,
        maxBrokerStateAgeMs: 120_000,
        maxMarketDataAgeMs: 120_000,
        maxAdverseSlippageBps: 100,
        maxOpenOrders: 5,
        decisionTtlMs: 120_000,
      })
      const prices = {
        schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
        signalDate: decisionSnapshot.manifest.sessionDate,
        observedAt: market.observedAt,
        snapshotId: market.snapshotId,
        snapshotContentHash: market.contentHash,
        priceReference: 'verified-adverse-quote-boundary' as const,
        priceMicros: compiled.priceMicros,
        bidPriceMicros: compiled.bidPriceMicros,
        askPriceMicros: compiled.askPriceMicros,
      }
      const executionSession = Result.getOrThrow(
        bindCycleExecutionSession({
          cycle,
          executionSessionDate: decisionSnapshot.manifest.sessionDate,
          planningBrokerState: { observedAt: atNoon, contentHash: broker.reconciliation.observedHash },
          calendar: decisionSnapshot.manifest.calendar,
          executionModel: native.protocol.executionModel,
        }),
      )
      const incumbentPlannerInput: QuoteBoundTargetPlannerInput = {
        schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
        strategyName: 'jev',
        cycleId: cycle.identity.cycleId,
        decisionHash: Result.getOrThrow(canonicalHashV1Result(decision)),
        policyHash: Result.getOrThrow(canonicalHashV1Result(execPolicy)),
        accountId: replayAccountId,
        signalDate: decisionSnapshot.manifest.sessionDate,
        targetWeights: compiled.planningTargetWeights,
        referencePrices: { ...prices, contentHash: Result.getOrThrow(canonicalHashV1Result(prices)) },
        brokerState: broker,
        precision: { ...native.protocol.executionModel.precision, quantityIncrementAtoms: '1' },
        allocationCapitalMicros: broker.account.equityMicros,
        executionTerms: {
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          priceReference: 'verified-adverse-quote-boundary',
          snapshotId: market.snapshotId,
          snapshotContentHash: market.contentHash,
          maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
          maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
          ...(direction === 'short'
            ? { equityShortEntries: { AAPL: shortEligibilityFixture(replayAccountId, 'AAPL', atNoon) } }
            : {}),
        },
        maximumInputAgeMs: 120_000,
        submissionCutoffAt: cycle.window.submissionCutoffAt,
        observedAt: decidedAt,
      }
      const incumbentPlan = Result.getOrThrow(planTargets(incumbentPlannerInput))
      expect(incumbentPlan.status).toBe(TargetPlanStatus.Planned)

      // 1) Fresh witness strictly BEFORE definingBar.barStartAt -> FRESH_ANCHOR_ALLOWED preserves exact incumbent plan.
      const earlierStopAt = new Date(Date.parse(definingBar.barStartAt) - 60_000).toISOString()
      const freshWitness: FreshAnchorStopWitness = {
        schemaVersion: replayFreshAnchorStopWitnessSchemaVersion,
        accountId: replayAccountId,
        symbol: 'AAPL',
        sessionDate: '2026-12-03',
        cycleId: hex('c', '01'),
        stopSource: 'NATIVE_STOP_LIMIT',
        fillEventIds: [hex('c', '11')],
        accountingTransactionIds: [hex('c', '21')],
        accountingReceiptIds: [hex('c', '31')],
        lastStopFillAt: Result.getOrThrow(sourceTimestamp(earlierStopAt)),
        lastFillObservedAt: earlierStopAt,
        lastAccountingRecordedAt: earlierStopAt,
        flatReconciliationId: hex('c', '41'),
        flatReconciliationContentHash: hex('c', '42'),
        flatPositionSnapshotId: hex('c', '43'),
        flatPositionObservedAt: earlierStopAt,
        flatReconciledAt: new Date(Date.parse(earlierStopAt) + 1_000).toISOString(),
        grossRealizedPnlMicros: '-10000000',
        feeMicros: '0',
        netRealizedPnlMicros: '-10000000',
      }
      const freshEval = Result.getOrThrow(
        evaluateReplayFreshAnchor({
          control: controlEdtEst,
          sessionDate: '2026-12-03',
          selectionAt: decidedAt,
          definingBar,
          stopWitness: freshWitness,
        }),
      )
      expect(freshEval.outcome).toBe('FRESH_ANCHOR_ALLOWED')
      const freshPlan = Result.getOrThrow(
        planTargets({
          ...incumbentPlannerInput,
          freshAnchorControl: controlEdtEst,
          freshAnchorEvaluation: freshEval,
        }),
      )
      expect(freshPlan.status).toBe(TargetPlanStatus.Planned)
      expect(freshPlan.intentTargets).toEqual(incumbentPlan.intentTargets)
      expect(freshPlan.targets).toEqual(incumbentPlan.targets)

      // 2) Stale witness AT OR AFTER definingBar.barStartAt -> STALE_ANCHOR_SKIPPED produces sealed NO_TRADE ExecutionDecisionDocument.
      const staleStopAt = definingBar.barStartAt
      const staleWitness: FreshAnchorStopWitness = {
        ...freshWitness,
        lastStopFillAt: Result.getOrThrow(sourceTimestamp(staleStopAt)),
        lastFillObservedAt: staleStopAt,
        lastAccountingRecordedAt: staleStopAt,
        flatPositionObservedAt: staleStopAt,
        flatReconciledAt: new Date(Date.parse(staleStopAt) + 1_000).toISOString(),
      }
      const staleEval = Result.getOrThrow(
        evaluateReplayFreshAnchor({
          control: controlEdtEst,
          sessionDate: '2026-12-03',
          selectionAt: decidedAt,
          definingBar,
          stopWitness: staleWitness,
        }),
      )
      expect(staleEval.outcome).toBe('STALE_ANCHOR_SKIPPED')
      const stalePlannerInput: QuoteBoundTargetPlannerInput = {
        ...incumbentPlannerInput,
        freshAnchorControl: controlEdtEst,
        freshAnchorEvaluation: staleEval,
      }
      const stalePlan = Result.getOrThrow(planTargets(stalePlannerInput))
      expect(stalePlan).toMatchObject({
        status: TargetPlanStatus.NoTrade,
        reason: TargetPlanReason.TargetsSatisfied,
        intentTargets: [],
      })
      const riskContext = {
        authority: {
          schemaVersion: 'bayn.paper-authority.v1' as const,
          generationHash: observation.payload.authorityGenerationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: decidedAt,
        },
        authorityObservedAt: decidedAt,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: broker.account.equityMicros,
        peakEquityMicros: broker.account.equityMicros,
      }
      const noTradeDocument = await Effect.runPromise(
        constructExecutionDecision({
          cycle,
          snapshot: {
            snapshotId: decisionSnapshot.manifest.snapshotId,
            contentHash: decisionSnapshot.manifest.contentHash,
            finalizedAt: decisionSnapshot.manifest.observedAt,
          },
          compiledDecision: decision,
          ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
          ...(compiled.executionMarketDataRows === undefined
            ? {}
            : { executionMarketDataRows: compiled.executionMarketDataRows }),
          executionMarketData: market,
          plannerInput: stalePlannerInput,
          targetPlan: stalePlan,
          policy: execPolicy,
          riskInputs: [],
          entryLimitSlippageBps: 5,
          authorityGenerationHash: observation.payload.authorityGenerationHash,
          executionSession,
          riskContext,
        }),
      )
      expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(noTradeDocument))).toBe(true)
      expect(noTradeDocument).toMatchObject({
        orderedIntentIds: [],
        deltaRisk: [],
        targetPlan: { status: TargetPlanStatus.NoTrade, reason: TargetPlanReason.TargetsSatisfied, intentTargets: [] },
        plannerInput: {
          freshAnchorControl: controlEdtEst,
          freshAnchorEvaluation: {
            schemaVersion: replayFreshAnchorEvaluationSchemaVersion,
            outcome: 'STALE_ANCHOR_SKIPPED',
            definingBar,
          },
        },
      })

      // 3) Rejects OBSERVE shadow decision binding freshAnchorControl.
      const observeAttempt = await Effect.runPromise(
        constructObserveShadowDecision({
          cycle,
          snapshot: {
            snapshotId: decisionSnapshot.manifest.snapshotId,
            contentHash: decisionSnapshot.manifest.contentHash,
            finalizedAt: decisionSnapshot.manifest.observedAt,
          },
          compiledDecision: decision,
          ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
          executionMarketData: market,
          plannerInput: stalePlannerInput,
          targetPlan: stalePlan,
          policy: execPolicy,
          riskInputs: [],
        }).pipe(Effect.result),
      )
      expect(Result.isFailure(observeAttempt)).toBe(true)

      // 4) Rejects mixing freshAnchorControl with entrySizingControl (845829 ppm comparator remains untouched and separate).
      const sizeControl = Schema.decodeUnknownSync(
        ReplayEntrySizingControlSchema,
        strictParseOptions,
      )({
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [{ sessionDate: '2026-12-03', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
      })
      expect(
        Result.isFailure(
          planTargets({
            ...stalePlannerInput,
            entrySizingControl: sizeControl,
          }),
        ),
      ).toBe(true)

      // 5) Rejects tampered evaluation outcome against witness timestamps.
      expect(
        Result.isFailure(
          planTargets({
            ...stalePlannerInput,
            freshAnchorEvaluation: {
              ...staleEval,
              outcome: 'FRESH_ANCHOR_ALLOWED',
            },
          }),
        ),
      ).toBe(true)

      // 6) Verify fresh-allowed ExecutionDecisionDocument also decodes with real risk input & native protection.
      const planned = freshPlan.targets.find((item) => item.symbol === 'AAPL')
      const intentTarget = freshPlan.intentTargets[0]
      if (planned === undefined || intentTarget === undefined) throw new Error('Expected planned target')
      const pricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          ...intentTarget,
          quantityAtoms: BigInt(intentTarget.quantityAtoms),
          referencePriceMicros: BigInt(planned.referencePriceMicros),
          limitSlippageBps: 5n,
        }),
      )
      const riskState = Schema.decodeUnknownSync(StateSchema)({
        schemaVersion: 'bayn.paper-risk-state.v2',
        brokerMode: BrokerMode.Execution,
        ...broker,
        ...riskContext,
        marketDataSymbol: 'AAPL',
        marketDataHash: market.contentHash,
        executionMarketDataHash: market.contentHash,
        referencePriceMicros: planned.referencePriceMicros,
        expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
        marketDataObservedAt: market.observedAt,
        entryQuote: compiled.entryQuotes['AAPL'],
        ...(direction === 'short'
          ? { equityShortEligibility: shortEligibilityFixture(replayAccountId, 'AAPL', atNoon) }
          : {}),
        executionSession,
        reservedBuyingPowerMicros: '0',
        evaluatedAt: decidedAt,
      })
      const allowedDocument = await Effect.runPromise(
        constructExecutionDecision({
          cycle,
          snapshot: {
            snapshotId: decisionSnapshot.manifest.snapshotId,
            contentHash: decisionSnapshot.manifest.contentHash,
            finalizedAt: decisionSnapshot.manifest.observedAt,
          },
          compiledDecision: decision,
          ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
          ...(compiled.executionMarketDataRows === undefined
            ? {}
            : { executionMarketDataRows: compiled.executionMarketDataRows }),
          executionMarketData: market,
          plannerInput: {
            ...incumbentPlannerInput,
            freshAnchorControl: controlEdtEst,
            freshAnchorEvaluation: freshEval,
          },
          targetPlan: freshPlan,
          policy: execPolicy,
          riskInputs: [
            {
              symbol: 'AAPL',
              notionalLimitMicros: pricing.notionalLimitMicros.toString(),
              limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
              state: riskState,
            },
          ],
          entryLimitSlippageBps: 5,
          authorityGenerationHash: observation.payload.authorityGenerationHash,
          executionSession,
          riskContext,
        }),
      )
      expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(allowedDocument))).toBe(true)
      expect(allowedDocument.orderedIntentIds).toHaveLength(1)
      expect(allowedDocument.deltaRisk[0]?.protection?._tag).toBe(
        direction === 'short' ? 'EquityShortBracket' : 'Bracket',
      )
      expect(allowedDocument.targetPlan.intentTargets[0]?.side).toBe(
        direction === 'short' ? OrderSide.Sell : OrderSide.Buy,
      )
      // Fixture proves causal representation and contract binding only; no alpha or profitability comparison is established.
      expect(allowedDocument.strategyDecision).toEqual(decision)
      expect(noTradeDocument.strategyDecision).toEqual(decision)
    }

    await runNativeDecisionCase('long')
    await runNativeDecisionCase('short')
  }, 30_000)

  test('recognizes residual PROTECTION_RELEASED liquidations triggered by native partial stops (long + short) and enforces strict causality', () => {
    const makeMixedPartialStopReleaseFacts = (options: {
      readonly direction: 'long' | 'short'
      readonly partialStopPnlMicros: string
      readonly residualReleasePnlMicros: string
      readonly cancelReasons?: readonly (string | null)[]
      readonly partialStopObservedAt?: string
      readonly partialStopRecordedAt?: string
      readonly partialStopAt?: string
      readonly residualFillAt?: string
    }) => {
      const tag = options.direction === 'long' ? 'a' : 'b'
      const cycleId = hex(tag, '01')
      const entryIntentId = hex(tag, '02')
      const closeIntentId = hex(tag, '03')
      const entryClientId = `bayn-${entryIntentId.slice(0, 16)}`
      const closeClientId = `bayn-${closeIntentId.slice(0, 16)}`
      const isShort = options.direction === 'short'
      const openSide = isShort ? ('SELL' as const) : ('BUY' as const)
      const closeSide = isShort ? ('BUY' as const) : ('SELL' as const)
      const txSchema = isShort
        ? ('bayn.equity-short-accounting-transaction.v1' as const)
        : ('bayn.accounting-transaction.v2' as const)
      const protection = isShort
        ? {
            _tag: 'EquityShortBracket' as const,
            stopPriceMicros: '101000000',
            stopLimitPriceMicros: '101100000',
            profitLimitPriceMicros: '97000000',
          }
        : {
            _tag: 'Bracket' as const,
            stopPriceMicros: '99500000',
            stopLimitPriceMicros: '99400000',
            profitLimitPriceMicros: '103000000',
          }
      const entryAt = '2026-12-03T16:10:00.000Z'
      const partialStopAt = options.partialStopAt ?? '2026-12-03T16:30:00.000Z'
      const partialStopObservedAt = options.partialStopObservedAt ?? '2026-12-03T16:30:01.000Z'
      const partialStopRecordedAt = options.partialStopRecordedAt ?? partialStopObservedAt
      const residualFillAt = options.residualFillAt ?? '2026-12-03T16:32:00.000Z'
      const residualObservedAt = '2026-12-03T16:32:01.000Z'
      const flatReconciledAt = '2026-12-03T16:32:05.000Z'
      const openEventId = hex(tag, '11')
      const partialStopEventId = hex(tag, '12')
      const residualEventId = hex(tag, '13')
      const openTxId = hex(tag, '21')
      const partialStopTxId = hex(tag, '22')
      const residualTxId = hex(tag, '23')
      const openReceiptId = hex(tag, '31')
      const partialStopReceiptId = hex(tag, '32')
      const residualReceiptId = hex(tag, '33')
      const cancelReasons = options.cancelReasons ?? ['PROTECTION_RELEASED']

      const fills: FreshAnchorWitnessFillFact[] = [
        {
          eventId: openEventId,
          accountId: replayAccountId,
          symbol: 'AAPL',
          side: openSide,
          brokerOrderId: `brk-parent-${tag}`,
          clientOrderId: entryClientId,
          intentId: entryIntentId,
          cycleId,
          cycleSessionDate: '2026-12-03',
          intentQuantityAtoms: '10000000000',
          intentSide: openSide,
          intentClientOrderId: entryClientId,
          intentLimitPriceMicros: '100000000',
          intentProtection: protection,
          quantityAtoms: '10000000000',
          priceAtoms: '100000000000',
          feeMicros: '0',
          sourceTimestamp: Result.getOrThrow(sourceTimestamp(entryAt)),
          occurredAt: entryAt,
          observedAt: entryAt,
          accountingTransaction: {
            transactionId: openTxId,
            schemaVersion: txSchema,
            brokerEventId: openEventId,
            intentId: entryIntentId,
            accountId: replayAccountId,
            symbol: 'AAPL',
            side: openSide,
            quantityAtoms: '10000000000',
            priceAtoms: '100000000000',
            feeMicros: '0',
            realizedPnlMicros: '0',
            quantityDeltaAtoms: isShort ? '-10000000000' : '10000000000',
            occurredAt: entryAt,
          },
          accountingReceipt: {
            receiptId: openReceiptId,
            brokerEventId: openEventId,
            intentId: entryIntentId,
            debitMicros: '1000000000',
            creditMicros: '1000000000',
            recordedAt: entryAt,
          },
        },
        {
          eventId: partialStopEventId,
          accountId: replayAccountId,
          symbol: 'AAPL',
          side: closeSide,
          brokerOrderId: `brk-stop-${tag}`,
          clientOrderId: `${entryClientId}-stop`,
          intentId: entryIntentId,
          cycleId,
          cycleSessionDate: '2026-12-03',
          intentQuantityAtoms: '10000000000',
          intentSide: openSide,
          intentClientOrderId: entryClientId,
          intentLimitPriceMicros: '100000000',
          intentProtection: protection,
          quantityAtoms: '4000000000',
          priceAtoms: isShort ? '101050000000' : '99500000000',
          feeMicros: '0',
          sourceTimestamp: Result.getOrThrow(sourceTimestamp(partialStopAt)),
          occurredAt: partialStopAt,
          observedAt: partialStopObservedAt,
          accountingTransaction: {
            transactionId: partialStopTxId,
            schemaVersion: txSchema,
            brokerEventId: partialStopEventId,
            intentId: entryIntentId,
            accountId: replayAccountId,
            symbol: 'AAPL',
            side: closeSide,
            quantityAtoms: '4000000000',
            priceAtoms: isShort ? '101050000000' : '99500000000',
            feeMicros: '0',
            realizedPnlMicros: options.partialStopPnlMicros,
            quantityDeltaAtoms: isShort ? '4000000000' : '-4000000000',
            occurredAt: partialStopAt,
          },
          accountingReceipt: {
            receiptId: partialStopReceiptId,
            brokerEventId: partialStopEventId,
            intentId: entryIntentId,
            debitMicros: '400000000',
            creditMicros: '400000000',
            recordedAt: partialStopRecordedAt,
          },
        },
        {
          eventId: residualEventId,
          accountId: replayAccountId,
          symbol: 'AAPL',
          side: closeSide,
          brokerOrderId: `brk-release-${tag}`,
          clientOrderId: closeClientId,
          intentId: closeIntentId,
          cycleId,
          cycleSessionDate: '2026-12-03',
          intentQuantityAtoms: '6000000000',
          intentSide: closeSide,
          intentClientOrderId: closeClientId,
          intentLimitPriceMicros: isShort ? '102000000' : '98000000',
          intentProtection: null,
          quantityAtoms: '6000000000',
          priceAtoms: isShort ? '102000000000' : '98000000000',
          feeMicros: '0',
          sourceTimestamp: Result.getOrThrow(sourceTimestamp(residualFillAt)),
          occurredAt: residualFillAt,
          observedAt: residualObservedAt,
          accountingTransaction: {
            transactionId: residualTxId,
            schemaVersion: txSchema,
            brokerEventId: residualEventId,
            intentId: closeIntentId,
            accountId: replayAccountId,
            symbol: 'AAPL',
            side: closeSide,
            quantityAtoms: '6000000000',
            priceAtoms: isShort ? '102000000000' : '98000000000',
            feeMicros: '0',
            realizedPnlMicros: options.residualReleasePnlMicros,
            quantityDeltaAtoms: isShort ? '6000000000' : '-6000000000',
            occurredAt: residualFillAt,
          },
          accountingReceipt: {
            receiptId: residualReceiptId,
            brokerEventId: residualEventId,
            intentId: closeIntentId,
            debitMicros: '600000000',
            creditMicros: '600000000',
            recordedAt: residualObservedAt,
          },
        },
      ]
      const orders: FreshAnchorWitnessOrderFact[] = [
        {
          eventId: hex(tag, '41'),
          accountId: replayAccountId,
          brokerOrderId: `brk-parent-${tag}`,
          clientOrderId: entryClientId,
          parentBrokerOrderId: null,
          intentId: entryIntentId,
          symbol: 'AAPL',
          side: openSide,
          orderType: 'LIMIT',
          timeInForce: 'DAY',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '10000000000',
          limitPriceMicros: '100000000',
          stopPriceMicros: null,
          occurredAt: entryAt,
          observedAt: entryAt,
        },
        {
          eventId: hex(tag, '42'),
          accountId: replayAccountId,
          brokerOrderId: `brk-stop-${tag}`,
          clientOrderId: `${entryClientId}-stop`,
          parentBrokerOrderId: `brk-parent-${tag}`,
          intentId: entryIntentId,
          symbol: 'AAPL',
          side: closeSide,
          orderType: 'STOP_LIMIT',
          timeInForce: 'DAY',
          quantityAtoms: '10000000000',
          filledQuantityAtoms: '4000000000',
          limitPriceMicros: protection.stopLimitPriceMicros,
          stopPriceMicros: protection.stopPriceMicros,
          occurredAt: partialStopAt,
          observedAt: partialStopObservedAt,
        },
      ]
      const closures: FreshAnchorWitnessClosureFact[] = [
        {
          cycleId,
          decisionHash: hex(tag, '61'),
          orderedIntentIds: [closeIntentId],
          strategySchemaVersion: 'bayn.jev-exit-target.v5',
          exitReason: 'PROTECTION_RELEASED',
        },
      ]
      const protectionCancels: FreshAnchorWitnessProtectionCancelFact[] = cancelReasons.map((reason, index) => ({
        cycleId,
        accountId: replayAccountId,
        symbol: 'AAPL',
        intentId: entryIntentId,
        reanchor: false,
        requestedAt: new Date(Date.parse('2026-12-03T16:30:10.000Z') + index * 1_000).toISOString(),
        exitTargetReason: reason,
      }))
      const recHash = hex(tag, '51')
      const reconciliations: FreshAnchorWitnessReconciliationFact[] = [
        {
          reconciliationId: hex(tag, '52'),
          accountId: replayAccountId,
          expectedHash: recHash,
          observedHash: recHash,
          contentHash: hex(tag, '53'),
          status: 'EXACT',
          discrepancyCount: 0,
          reconciledAt: flatReconciledAt,
          positionSnapshotId: hex(tag, '54'),
          positionSnapshotObservedAt: residualObservedAt,
          positionCount: 0,
          openPositionRowCount: 0,
          symbolQuantityAtoms: '0',
        },
      ]
      return {
        cycleId,
        partialStopEventId,
        residualEventId,
        facts: makeWitnessFactsFixture({ fills, orders, closures, protectionCancels, reconciliations }),
      }
    }

    // 1. LONG & SHORT native partial stop -> PROTECTION_RELEASED cancel -> residual release -> MIXED_STOP_AND_RELEASE.
    for (const direction of ['long', 'short'] as const) {
      const mixed = makeMixedPartialStopReleaseFacts({
        direction,
        partialStopPnlMicros: '-2000000',
        residualReleasePnlMicros: '-12000000',
      })
      const witness = Result.getOrThrow(resolveFreshAnchorStopWitnessFromFacts(mixed.facts))
      expect(witness).toMatchObject({
        cycleId: mixed.cycleId,
        stopSource: 'MIXED_STOP_AND_RELEASE',
        lastStopFillAt: '2026-12-03T16:32:00.000000000Z',
        netRealizedPnlMicros: '-14000000',
      })
      expect(witness?.fillEventIds).toEqual([mixed.partialStopEventId, mixed.residualEventId].toSorted())

      // Intervening defining bar (16:31Z, between 16:30Z partial stop and 16:32Z residual release) is STALE.
      const interveningBar: FreshAnchorDefiningBar =
        direction === 'long'
          ? {
              symbol: 'AAPL',
              setup: 'SUPPORT_RECOVERY',
              barKey: 'SUPPORT_RECOVERY.supportBarId',
              barId: 'bar_2026-12-03T16:31:00.000Z',
              barStartAt: '2026-12-03T16:31:00.000Z',
            }
          : {
              symbol: 'AAPL',
              setup: 'RESISTANCE_REJECTION',
              barKey: 'RESISTANCE_REJECTION.resistanceBarId',
              barId: 'bar_2026-12-03T16:31:00.000Z',
              barStartAt: '2026-12-03T16:31:00.000Z',
            }
      expect(
        Result.getOrThrow(
          evaluateReplayFreshAnchor({
            control: controlEdtEst,
            sessionDate: '2026-12-03',
            selectionAt: '2026-12-03T17:15:00.000Z',
            definingBar: interveningBar,
            stopWitness: witness,
          }),
        ).outcome,
      ).toBe('STALE_ANCHOR_SKIPPED')

      // Defining bar strictly after the residual release (16:33Z) is FRESH.
      const freshBar: FreshAnchorDefiningBar = {
        ...interveningBar,
        barId: 'bar_2026-12-03T16:33:00.000Z',
        barStartAt: '2026-12-03T16:33:00.000Z',
      }
      expect(
        Result.getOrThrow(
          evaluateReplayFreshAnchor({
            control: controlEdtEst,
            sessionDate: '2026-12-03',
            selectionAt: '2026-12-03T17:15:00.000Z',
            definingBar: freshBar,
            stopWitness: witness,
          }),
        ).outcome,
      ).toBe('FRESH_ANCHOR_ALLOWED')
    }

    // 2. Combined PnL flips losing classification in both directions.
    const posPartialNegRelease = makeMixedPartialStopReleaseFacts({
      direction: 'long',
      partialStopPnlMicros: '1000000',
      residualReleasePnlMicros: '-12000000',
    })
    expect(Result.getOrThrow(resolveFreshAnchorStopWitnessFromFacts(posPartialNegRelease.facts))).toMatchObject({
      stopSource: 'MIXED_STOP_AND_RELEASE',
      netRealizedPnlMicros: '-11000000',
    })
    const negPartialPosRelease = makeMixedPartialStopReleaseFacts({
      direction: 'long',
      partialStopPnlMicros: '-2000000',
      residualReleasePnlMicros: '5000000',
    })
    expect(Result.getOrThrow(resolveFreshAnchorStopWitnessFromFacts(negPartialPosRelease.facts))).toBeNull()

    // 3. Partial native stop with no cancel command (venue already cleared open stop) still attributes residual release.
    const noCancelMixed = makeMixedPartialStopReleaseFacts({
      direction: 'short',
      partialStopPnlMicros: '-2000000',
      residualReleasePnlMicros: '-8000000',
      cancelReasons: [],
    })
    expect(Result.getOrThrow(resolveFreshAnchorStopWitnessFromFacts(noCancelMixed.facts))).toMatchObject({
      stopSource: 'MIXED_STOP_AND_RELEASE',
      netRealizedPnlMicros: '-10000000',
    })

    // 4. Explicit PROTECTIVE_STOP cancel followed by continuation PROTECTION_RELEASED cancel stays PROTECTION_RELEASED_AFTER_STOP.
    const morningLong = makeLongBracketCycleFacts({
      entryAt: '2026-12-03T16:10:00.000Z',
      stopFillAt: '2026-12-03T16:30:00.000Z',
      flatReconciledAt: '2026-12-03T16:30:05.000Z',
    })
    const closeCycleId = hex('c', '01')
    const closeEntryIntentId = hex('c', '02')
    const closeExitIntentId = hex('c', '03')
    const releaseOnlyFills: FreshAnchorWitnessFillFact[] = [
      {
        ...morningLong.fills[0]!,
        eventId: hex('c', '11'),
        intentId: closeEntryIntentId,
        cycleId: closeCycleId,
        intentProtection: null,
        accountingTransaction: {
          ...morningLong.fills[0]!.accountingTransaction!,
          transactionId: hex('c', '21'),
          brokerEventId: hex('c', '11'),
          intentId: closeEntryIntentId,
        },
        accountingReceipt: {
          ...morningLong.fills[0]!.accountingReceipt!,
          receiptId: hex('c', '31'),
          brokerEventId: hex('c', '11'),
          intentId: closeEntryIntentId,
        },
      },
      {
        ...morningLong.fills[1]!,
        eventId: hex('c', '12'),
        intentId: closeExitIntentId,
        cycleId: closeCycleId,
        intentProtection: null,
        accountingTransaction: {
          ...morningLong.fills[1]!.accountingTransaction!,
          transactionId: hex('c', '22'),
          brokerEventId: hex('c', '12'),
          intentId: closeExitIntentId,
        },
        accountingReceipt: {
          ...morningLong.fills[1]!.accountingReceipt!,
          receiptId: hex('c', '32'),
          brokerEventId: hex('c', '12'),
          intentId: closeExitIntentId,
        },
      },
    ]
    const releaseClosure: FreshAnchorWitnessClosureFact = {
      cycleId: closeCycleId,
      decisionHash: hex('c', '61'),
      orderedIntentIds: [closeExitIntentId],
      strategySchemaVersion: 'bayn.jev-exit-target.v5',
      exitReason: 'PROTECTION_RELEASED',
    }
    expect(
      Result.getOrThrow(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: releaseOnlyFills,
            closures: [releaseClosure],
            protectionCancels: [
              {
                cycleId: closeCycleId,
                accountId: replayAccountId,
                symbol: 'AAPL',
                intentId: closeEntryIntentId,
                reanchor: false,
                requestedAt: '2026-12-03T16:29:40.000Z',
                exitTargetReason: 'PROTECTIVE_STOP',
              },
              {
                cycleId: closeCycleId,
                accountId: replayAccountId,
                symbol: 'AAPL',
                intentId: closeEntryIntentId,
                reanchor: false,
                requestedAt: '2026-12-03T16:29:50.000Z',
                exitTargetReason: 'PROTECTION_RELEASED',
              },
            ],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      )?.stopSource,
    ).toBe('PROTECTION_RELEASED_AFTER_STOP')

    // 5. Fail-closed: PROTECTION_RELEASED cancel with NO preceding native stop and NO primary cancel reason.
    expect(
      Result.isFailure(
        resolveFreshAnchorStopWitnessFromFacts(
          makeWitnessFactsFixture({
            fills: releaseOnlyFills,
            closures: [releaseClosure],
            protectionCancels: [
              {
                cycleId: closeCycleId,
                accountId: replayAccountId,
                symbol: 'AAPL',
                intentId: closeEntryIntentId,
                reanchor: false,
                requestedAt: '2026-12-03T16:29:50.000Z',
                exitTargetReason: 'PROTECTION_RELEASED',
              },
            ],
            reconciliations: morningLong.reconciliations,
          }),
        ),
      ),
    ).toBe(true)

    // 6. Fail-closed: conflicting PROFIT_TARGET cancel alongside a preceding native partial stop.
    const conflictingMixed = makeMixedPartialStopReleaseFacts({
      direction: 'long',
      partialStopPnlMicros: '-2000000',
      residualReleasePnlMicros: '-12000000',
      cancelReasons: ['PROFIT_TARGET'],
    })
    expect(Result.isFailure(resolveFreshAnchorStopWitnessFromFacts(conflictingMixed.facts))).toBe(true)

    // 7. Fail-closed: non-causal native stop accounted strictly AFTER the PROTECTION_RELEASED fill cannot explain it.
    const nonCausalMixed = makeMixedPartialStopReleaseFacts({
      direction: 'long',
      partialStopPnlMicros: '-2000000',
      residualReleasePnlMicros: '-12000000',
      partialStopRecordedAt: '2026-12-03T16:32:01.000Z',
    })
    expect(Result.isFailure(resolveFreshAnchorStopWitnessFromFacts(nonCausalMixed.facts))).toBe(true)
  })
})
