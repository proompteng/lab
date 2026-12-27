import { Cause, Chunk, Clock, Effect, Ref, Result, Schema, SynchronizedRef } from 'effect'

import { AssetClass, OrderCollection, type AssetObservation, type ReadResult } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { alpacaTimeInForceToContract, contractOrderStatusToAlpaca } from '../../broker/alpaca/wire-adapters'
import { compareCodePoint } from '../../compare'
import { OrderStatus, TimeInForce } from '../../execution/contracts'
import { instrumentMarket, MarketKind } from '../../instruments'
import type { IntradayQuote } from '../../market-data/intraday/model'
import type { ObservedMarketValue } from '../../market-data/streaming/projection'
import { Sha256Schema, strictParseOptions } from '../../schemas'
import { newYorkDateFromEpochMillis, utcInstantFromEpochMillis } from '../../time'
import {
  executeReplayQuote,
  makeReplayBrokerCheckpoint,
  replayBrokerQuoteProtocol,
  restoreReplayBrokerCheckpoint,
} from '../broker-checkpoint'
import { replayQuoteRejection, ReplayQuoteRejection } from '../broker-execution-evidence'
import { createReplayLedger } from '../ledger'
import { makeBrokerMutationPort } from './mutation-port'
import { reconcileProtectionGroups } from './protection-groups'
import { makeBrokerReadPort } from './read-port'
import { makeBrokerSettlementOps } from './settlement'
import {
  ReplayBrokerFailure,
  brokerEvidenceHash,
  isWorkingOrder,
  toBrokerState,
  type ExecuteBrokerQuote,
  type ReplayBrokerConfig,
  type ReplayBrokerEnv,
  type ReplayBrokerFill,
  type ReplayBrokerPassState,
  type ReplayOrder,
} from './types'
import { makeBrokerValuationOps } from './valuation'

/** No HTTP client or credentials are acquired. Both ports operate on the same simulated broker state. */
export const makeReplayBroker = (config: ReplayBrokerConfig) =>
  Effect.gen(function* () {
    const acquiredAtMs = yield* Clock.currentTimeMillis
    const equityTape = config.equityExecutionTape
    const usesEquityTape = (symbol: string) =>
      equityTape !== undefined && instrumentMarket(symbol) === MarketKind.Equity
    const quoteProtocol = (symbol: string) => replayBrokerQuoteProtocol(config, symbol)
    const quoteAt: ReplayBrokerConfig['quoteAt'] = (symbol, atMs, source) =>
      usesEquityTape(symbol)
        ? Effect.sync(() => equityTape?.quoteAt(symbol, atMs, source))
        : config.quoteAt(symbol, atMs, source)
    yield* Effect.fromResult(Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(config.runId))
    if (!Number.isSafeInteger(config.assumptions.latencyMs) || config.assumptions.latencyMs < 0)
      return yield* new ReplayBrokerFailure({ message: 'Replay broker latency must be a nonnegative integer' })
    if (
      !Number.isSafeInteger(config.assumptions.slippageBps) ||
      config.assumptions.slippageBps < 0 ||
      config.assumptions.slippageBps > 10_000 ||
      !Number.isSafeInteger(config.assumptions.availableLiquidityPpm) ||
      config.assumptions.availableLiquidityPpm <= 0 ||
      config.assumptions.availableLiquidityPpm > 1_000_000 ||
      !Number.isSafeInteger(config.assumptions.feeMultiplierPpm) ||
      config.assumptions.feeMultiplierPpm < 1_000_000 ||
      config.assumptions.feeMultiplierPpm > 10_000_000
    )
      return yield* new ReplayBrokerFailure({ message: 'Invalid replay execution assumptions' })
    yield* Effect.fromResult(Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(config.sourceManifestHash))
    const restored =
      config.restoreCheckpoint === undefined
        ? undefined
        : yield* Effect.fromResult(restoreReplayBrokerCheckpoint(config.restoreCheckpoint.value, config))
    if (restored !== undefined && restored.checkpointHash !== config.restoreCheckpoint?.expectedHash)
      return yield* new ReplayBrokerFailure({
        message: 'Checkpoint differs from the independently retained broker commit',
      })
    if (restored !== undefined && Date.parse(restored.observedAt) !== (yield* Clock.currentTimeMillis))
      return yield* new ReplayBrokerFailure({ message: 'Broker restore clock must equal the checkpoint observation' })
    const accountCreatedAt = restored?.state.createdAt ?? utcInstantFromEpochMillis(acquiredAtMs)
    const startedAtMs = Date.parse(accountCreatedAt)
    const brokerScope = yield* Effect.scope
    const accountId = `replay-${config.runId}`
    const ledger = yield* Effect.fromResult(createReplayLedger<ReplayBrokerFill>(config.openingCashMicros))
    const state = yield* SynchronizedRef.make<ReplayBrokerPassState>(
      restored === undefined
        ? {
            schemaVersion: 'bayn.simulated-broker-state.v7',
            createdAt: accountCreatedAt,
            runId: config.runId,
            accountId,
            ledger,
            orders: [],
            fills: [],
            fees: [],
            sessionCloses: [],
          }
        : {
            ...restored.state,
            orders: restored.state.orders.map((entry) => ({
              ...entry,
              executions: Chunk.fromIterable(entry.executions),
            })),
          },
    )
    const retentionFailure = yield* Ref.make<ReplayBrokerFailure | undefined>(undefined)
    const retainState = (next: ReplayBrokerPassState, observedAt: string) =>
      Effect.gen(function* () {
        const previousFailure = yield* Ref.get(retentionFailure)
        if (previousFailure !== undefined) return yield* previousFailure
        if (config.retainSettlement === undefined) return
        const checkpoint = yield* Effect.fromResult(makeReplayBrokerCheckpoint(config, toBrokerState(next), observedAt))
        yield* config.retainSettlement(checkpoint)
      }).pipe(
        Effect.tapCause((cause) =>
          Ref.set(
            retentionFailure,
            new ReplayBrokerFailure({
              message: 'Broker settlement persistence failed; restore durable state before further reads or mutations',
              cause: Cause.squash(cause),
            }),
          ),
        ),
      )
    const updateCommittedState = (
      observedAt: string,
      update: (current: ReplayBrokerPassState) => ReplayBrokerPassState,
    ) =>
      SynchronizedRef.updateEffect(state, (current) =>
        Effect.succeed(update(current)).pipe(Effect.tap((next) => retainState(next, observedAt))),
      )
    const now = Clock.currentTimeMillis.pipe(Effect.map((value) => new Date(value).toISOString()))
    const evidence = <A>(value: A, observedAt: string): Effect.Effect<ReadResult<A>, ReplayBrokerFailure> =>
      Effect.fromResult(brokerEvidenceHash(value)).pipe(
        Effect.map((contentHash) => ({
          value,
          evidence: { requestId: `replay-${contentHash}`, status: 200, contentHash, observedAt },
        })),
      )
    const cryptoEnabled = config.assets.some((value) => value.assetClass === AssetClass.Crypto)
    const asset = (symbol: string) =>
      config.assets.find(
        (entry): entry is AssetObservation & { readonly assetClass: AssetClass.UsEquity | AssetClass.Crypto } =>
          entry.symbol === symbol &&
          entry.assetClass ===
            (instrumentMarket(symbol) === MarketKind.Crypto ? AssetClass.Crypto : AssetClass.UsEquity),
      )
    const quoteUsable = (
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      symbol: string,
      nowMs: number,
    ): quote is ObservedMarketValue<IntradayQuote> =>
      replayQuoteRejection(quote, symbol, nowMs, quoteProtocol(symbol)) === null
    const valuationQuoteUsable = (
      quote: ObservedMarketValue<IntradayQuote> | undefined,
      symbol: string,
      nowMs: number,
    ): quote is ObservedMarketValue<IntradayQuote> => {
      const rejection = replayQuoteRejection(quote, symbol, nowMs, quoteProtocol(symbol))
      return rejection === null || rejection === ReplayQuoteRejection.Stale
    }
    const normalizedCalendars = yield* Effect.fromResult(
      Result.all(
        config.calendar.map((entry) => normalizeMarketCalendarResult([entry], { start: entry.date, end: entry.date })),
      ),
    )
    const sessions = normalizedCalendars.map((calendar) => calendar.providerSessions[0])
    const referenceSessions = normalizedCalendars
      .flatMap((calendar) =>
        calendar.providerSessions.map((session) => ({
          date: session.date,
          openAt: session.regularOpenAt,
          closeAt: session.regularCloseAt,
        })),
      )
      .toSorted((a, b) => compareCodePoint(a.date, b.date))
    const sessionFor = (order: ReplayOrder) => {
      const date = newYorkDateFromEpochMillis(Date.parse(order.submittedAt))
      return sessions.find((session) => session?.date === date)
    }
    const expirationAt = (order: ReplayOrder) => {
      if (alpacaTimeInForceToContract(order.timeInForce) !== TimeInForce.Day || !isWorkingOrder(order)) return undefined
      const session = sessionFor(order)
      return session === undefined ? undefined : order.extendedHours ? session.sessionCloseAt : session.regularCloseAt
    }
    const expireOrders = (atMs: number) =>
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(state)
        if (
          !current.orders.some(({ order }) => {
            const closeAt = expirationAt(order)
            return closeAt !== undefined && atMs >= Date.parse(closeAt)
          })
        )
          return
        yield* SynchronizedRef.updateEffect(state, (latest) => {
          const orders = latest.orders.map((record) => {
            const closeAt = expirationAt(record.order)
            return closeAt === undefined || atMs < Date.parse(closeAt)
              ? record
              : {
                  ...record,
                  order: {
                    ...record.order,
                    status: contractOrderStatusToAlpaca(OrderStatus.Expired),
                    updatedAt: closeAt,
                    observedAt: utcInstantFromEpochMillis(atMs),
                  },
                }
          })
          const next = { ...latest, orders: reconcileProtectionGroups(orders, utcInstantFromEpochMillis(atMs)) }
          return retainState(next, utcInstantFromEpochMillis(atMs)).pipe(Effect.as(next))
        })
      })
    const readState = Effect.gen(function* () {
      const failure = yield* Ref.get(retentionFailure)
      if (failure !== undefined) return yield* failure
      yield* expireOrders(yield* Clock.currentTimeMillis)
      return yield* SynchronizedRef.get(state)
    })
    const executeQuote: ExecuteBrokerQuote = (side, quantity, limit, quote, consumedLiquidityMicros = 0n) =>
      executeReplayQuote(config, side, quantity, limit, quote, consumedLiquidityMicros).pipe(
        Result.mapError((cause) =>
          cause._tag === 'ReplayCheckpointFailure'
            ? new ReplayBrokerFailure({ message: cause.message, cause: cause.cause })
            : cause,
        ),
      )

    const env: ReplayBrokerEnv = {
      config,
      accountId,
      startedAtMs,
      cryptoEnabled,
      equityTape,
      usesEquityTape,
      quoteProtocol,
      quoteAt,
      asset,
      quoteUsable,
      valuationQuoteUsable,
      referenceSessions,
      brokerScope,
      state,
      retentionFailure,
      now,
      evidence,
      expireOrders,
      readState,
      retainState,
      updateCommittedState,
      executeQuote,
    }

    const settlementOps = makeBrokerSettlementOps(env)
    const valuationOps = makeBrokerValuationOps(env)
    if (restored !== undefined) yield* valuationOps.verifyRestoredCheckpoint(restored)
    const { read, reconciliationSnapshot, isReconciliationCutCurrent } = makeBrokerReadPort(env, valuationOps)
    const mutation = makeBrokerMutationPort(env, read, settlementOps)
    const checkpoint = Effect.gen(function* () {
      const observedAt = yield* now
      return yield* Effect.fromResult(makeReplayBrokerCheckpoint(config, toBrokerState(yield* readState), observedAt))
    })

    return {
      accountId,
      sourceManifestHash: config.sourceManifestHash,
      isReconciliationCutCurrent,
      read: {
        ...read,
        projection: {
          fresh: read,
          invalidate: Effect.void,
          withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
          reconciliationSnapshot,
          submissionSnapshot: () =>
            Effect.all({
              account: read.account,
              positions: read.positions,
              openOrders: read.orders({ status: OrderCollection.Open, limit: 500 }),
            }),
        },
      },
      mutation,
      observeMarket: settlementOps.observeMarket,
      observeEquityExecution: settlementOps.observeEquityExecution,
      valuationAt: valuationOps.valuationAt,
      valuation: valuationOps.markedPositions.pipe(Effect.map(({ valuation }) => valuation)),
      passSnapshot: readState,
      snapshot: readState.pipe(Effect.map(toBrokerState)),
      checkpoint,
    }
  })
