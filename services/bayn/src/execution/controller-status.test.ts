import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { getNextSnapshot, initialTransition, type EventFrom } from 'xstate'

import { canonicalHashV1Result } from '../hash'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  type ExitAdviceStepDispatch,
} from '../jev/exit-advice'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from '../jev/protocol'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import {
  controllerStatusMachine,
  decideControllerStatusProjection,
  ExecutionControllerOutcome,
  type ExecutionControllerStatus,
} from './controller-status'

const makeExitAdviceDispatchFixture = (minuteOffset = 0): ExitAdviceStepDispatch => {
  const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
  const fillAt = '2026-09-04T14:31:00.000Z'
  const checkpointMs = Date.parse('2026-09-04T14:47:00.000Z') + minuteOffset * 60_000
  const checkpointMinuteEndAt = new Date(checkpointMs).toISOString()
  const observedAt = new Date(checkpointMs + 10_000).toISOString()
  const expiresAt = new Date(checkpointMs + 20_000).toISOString()
  const exitAt = '2026-09-04T17:00:00.000Z'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const short = isShortExitPlan(exitPlan)
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const closes = Array.from({ length: 16 + minuteOffset }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const bars: IntradayBar[] = closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    const high = Math.max(open, close) + 0.05
    const low = Math.min(open, close) - 0.05
    const eventAt = new Date(Date.parse(fillAt) + idx * 60_000).toISOString()
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt,
      ingestedAt: new Date(Date.parse(fillAt) + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high,
      low,
      close,
      volume: 1000,
      vwap: (high + low + close) / 3,
      tradeCount: '10',
    }
  })
  const lastClose = closes.at(-1)!
  const quote: IntradayQuote = {
    provider: 'alpaca',
    universeId: 'test',
    universeSymbolHash: '0'.repeat(64),
    feed: 'iex',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol,
    eventAt: observedAt,
    ingestedAt: observedAt,
    sourceTopic: 'quotes',
    sourcePartition: 0,
    sourceOffset: '1',
    schemaVersion: 1,
    bidPrice: lastClose - 0.01,
    bidSize: 500,
    askPrice: lastClose + 0.01,
    askSize: 500,
  }
  const contextSnapshotId = '9'.repeat(64)
  const contextSnapshot = {
    bars,
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: contextSnapshotId },
  } as unknown as StrategyMarketSnapshot
  const facts = Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio: native.portfolio,
      exitPlan,
      protocol: v60,
      symbol,
      observedAt,
      exitAt,
      quote,
    }),
  ).withMarketContext(contextSnapshot)
  const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
  const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
  const cycleId = '1'.repeat(64)
  const authorityGenerationHash = '2'.repeat(64)
  const snapshotId = Result.getOrThrow(
    computeJevExitAdviceSnapshotId({
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      symbol,
      checkpointMinuteEndAt,
      contextSnapshotId,
      factsHash,
    }),
  )
  const evaluation = Result.getOrThrow(
    makeJevExitAdviceEvaluationRequest({
      cycleId,
      authorityGenerationHash,
      snapshotId,
      symbol,
      observedAt,
      expiresAt,
      requestHash: built.requestHash,
      request: built.request,
    }),
  )
  return {
    schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
    cycleId,
    entryDecisionHash: native.portfolio.entryDecisionHash,
    authorityGenerationHash,
    symbol,
    checkpointMinuteEndAt,
    observedAt,
    requestId: evaluation.requestId,
    requestHash: evaluation.requestHash,
    expiresAt: evaluation.expiresAt,
    optionalCutoffAt: expiresAt,
    safetyDeadlineAt: '2026-09-04T16:59:00.000Z',
    holdValidUntil: '2026-09-04T14:55:00.000Z',
    contextSnapshotId,
    factsHash,
    policyHash: jevExitAdvicePolicyHash,
    facts,
  }
}

test('compare-and-set readback distinguishes exact replay, supersession, absence and conflicting evidence', () => {
  const candidate: ExecutionControllerStatus = {
    schemaVersion: 1,
    active: true,
    controllerKey: '1'.repeat(64),
    epoch: 4,
    nextSequence: 5,
    planHash: '2'.repeat(64),
  }
  const stored = [
    [null, 'Missing'],
    [candidate, 'Replayed'],
    [{ ...candidate, epoch: 5 }, 'Stale'],
    [{ ...candidate, nextSequence: 6 }, 'Stale'],
    [{ ...candidate, planHash: '3'.repeat(64) }, 'Conflict'],
    [{ ...candidate, nextSequence: 4 }, 'Conflict'],
    [{ ...candidate, active: false }, 'Conflict'],
  ] as const
  const initial = initialTransition(controllerStatusMachine)[0]
  const commit = { type: 'COMMITTED', status: candidate } as const
  const cases: readonly (readonly [EventFrom<typeof controllerStatusMachine>, string])[] = [
    [commit, 'Applied'],
    ...stored.map(
      ([storedStatus, state]) => [{ type: 'READ_BACK' as const, stored: storedStatus, candidate }, state] as const,
    ),
    [{ type: 'READ_BACK', stored: candidate, candidate: { ...candidate, active: false } }, 'Stale'],
  ]
  for (const [event, target] of cases) {
    const snapshot = getNextSnapshot(controllerStatusMachine, initial, event)
    expect(String(snapshot.value)).toBe(target)
    expect(snapshot.status).toBe('done')
    for (const [next] of cases) expect(getNextSnapshot(controllerStatusMachine, snapshot, next)).toBe(snapshot)
    if (event.type === 'READ_BACK') {
      const receipt = decideControllerStatusProjection(event)
      if (target === 'Replayed' || target === 'Stale') expect(Result.getOrThrow(receipt)._tag).toBe(target)
      else expect(Result.isFailure(receipt)).toBe(true)
    }
  }
})

test('compare-and-set readback treats exit-advice dispatch differences as conflicts', () => {
  const winnerDispatch = makeExitAdviceDispatchFixture(0)
  const loserDispatch = makeExitAdviceDispatchFixture(1)
  const base: ExecutionControllerStatus = {
    schemaVersion: 1,
    active: true,
    controllerKey: '1'.repeat(64),
    epoch: 4,
    nextSequence: 6,
    planHash: '2'.repeat(64),
    lastSequence: 5,
    lastOutcome: ExecutionControllerOutcome.Waiting,
    lastReceiptHash: '3'.repeat(64),
    completedAt: '2026-09-04T14:47:10.000Z',
  }
  const withWinner: ExecutionControllerStatus = {
    ...base,
    lastExitAdviceDispatches: [winnerDispatch],
  }
  const withLoser: ExecutionControllerStatus = {
    ...base,
    lastExitAdviceDispatches: [loserDispatch],
  }

  expect(
    Result.getOrThrow(
      decideControllerStatusProjection({
        type: 'READ_BACK',
        stored: withWinner,
        candidate: structuredClone(withWinner),
      }),
    )._tag,
  ).toBe('Replayed')
  expect(
    Result.isFailure(decideControllerStatusProjection({ type: 'READ_BACK', stored: withWinner, candidate: withLoser })),
  ).toBe(true)
  expect(
    Result.isFailure(decideControllerStatusProjection({ type: 'READ_BACK', stored: withWinner, candidate: base })),
  ).toBe(true)
  expect(
    Result.isFailure(decideControllerStatusProjection({ type: 'READ_BACK', stored: base, candidate: withWinner })),
  ).toBe(true)
})
