import { expect } from 'bun:test'
import { TestClock } from 'effect/testing'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import {
  type BrokerReadShape,
  type Order,
  AssetClass,
  OrderClass,
  OrderStatus,
  OrderType,
  OrderSide,
  TimeInForce,
} from '../broker/alpaca/model'
import { buildAtomicStopReplaceRequest, verifyReplacedStopLineage } from '../broker/alpaca/replace-order'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { sourceTimestamp } from '../broker/observations'
import type { AutonomousCycle } from '../cycle/model'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import { be30Config, be30ConfigForProtocol, v51Be30Config } from '../execution/be30'
import { reconcileBe30 } from '../execution/be30-reconciliation'
import { makeBrokerStateCache } from '../execution/broker-state-cache'
import {
  isBracketProtection,
  OrderStatus as Status,
  OrderType as Type,
  OrderSide as Side,
  type Order as ObservedOrder,
} from '../execution/contracts'
import { IntentStore } from '../execution/intents/domain'
import { MutationStore } from '../execution/mutations/model'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { makeExecutionProgram } from '../execution/runtime-program'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevPositionStore, type JevManagedPortfolio } from '../jev/portfolio'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { advancePositionProtection } from '../observe-composition/position-protection-interpreter'
import type { ReconciliationPassResult } from '../reconciler'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { readSystemExecutionOrders } from '../system-assessment/execution-capture'
import { captureExecutionOrders } from '../system-assessment/execution-evidence'
import { resolveExecutionOrderTerms } from '../system-assessment/execution-order-terms'
import { orderedExecutionPlan } from '../system-assessment/execution-plans'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { currentUtcInstant } from '../time'
import { readIntentBindings } from './intent-bindings'
import { fixture, nativeInput, replayAccountId, retainedRuntime } from './jev-native-postgres.test-support'

export const verifyBe30Dispatch = ({
  document,
  cycle,
  portfolio,
  broker,
  reconciliation,
}: {
  document: ExecutionDecisionDocument
  cycle: AutonomousCycle
  portfolio: JevManagedPortfolio
  broker: BrokerReadShape
  reconciliation: ReconciliationPassResult
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const intentId = document.orderedIntentIds[0]
    const levels = portfolio.exitPolicy.plans['AAPL']?.levels
    const parent = portfolio.brokerState.orders[0]
    const risk = document.deltaRisk[0]
    const quantityAtoms = parent?.quantityAtoms
    if (
      !intentId ||
      !levels ||
      !parent?.limitPriceMicros ||
      !quantityAtoms ||
      !risk ||
      !isBracketProtection(risk.protection)
    )
      throw new Error('Missing filled bracket parent')
    expect(parent.limitPriceMicros).toBe(risk.limitPriceMicros)
    const short = parent.side === Side.Sell
    const position = portfolio.brokerState.positions[0]
    if (!position) throw new Error('Missing BE30 inventory')
    expect(BigInt(position.quantityAtoms)).toBe(BigInt(quantityAtoms) * (short ? -1n : 1n))
    expect(parent.side).toBe(document.targetPlan.intentTargets[0]?.side)
    const fill = BigInt(position.averageEntryPriceMicros)
    const limit = BigInt(parent.limitPriceMicros)
    if (short) expect(fill).toBeGreaterThanOrEqual(limit)
    else expect(fill).toBeLessThanOrEqual(limit)
    const at = yield* currentUtcInstant
    const accountId = replayAccountId
    const symbol = 'AAPL'
    const stopId = '40000000-0000-4000-8000-000000000001'
    const profitId = '40000000-0000-4000-8000-000000000002'
    const newId = '40000000-0000-4000-8000-000000000003'
    const profit: ObservedOrder = {
      ...parent,
      brokerOrderId: profitId,
      clientOrderId: 'profit-client',
      parentBrokerOrderId: parent.brokerOrderId,
      filledQuantityAtoms: '0',
      status: Status.New,
      side: short ? Side.Buy : Side.Sell,
      orderType: Type.Limit,
      limitPriceMicros: levels.profitLimitPriceMicros,
      observedAt: at,
    }
    const stop: ObservedOrder = {
      ...profit,
      brokerOrderId: stopId,
      clientOrderId: 'stop-client',
      orderType: Type.StopLimit,
      limitPriceMicros: levels.stopLimitPriceMicros,
      stopPriceMicros: levels.stopPriceMicros,
    }
    const terms = {
      _tag: short ? 'EquityShortBracket' : 'Bracket',
      profitLimitPriceMicros: levels.profitLimitPriceMicros,
      stopPriceMicros: levels.stopPriceMicros,
      stopLimitPriceMicros: levels.stopLimitPriceMicros,
    } as const
    expect(terms).toEqual(risk.protection)
    const common = {
      accountId,
      assetId: '30000000-0000-4000-8000-000000000001',
      symbol,
      quantityAtoms,
      createdAt: at,
      submittedAt: at,
      updatedAt: at,
      observedAt: at,
      extendedHours: false,
      timeInForce: TimeInForce.Day,
      assetClass: AssetClass.UsEquity,
      orderClass: OrderClass.Bracket,
    } as const
    const takeProfitLeg: Order = {
      ...common,
      brokerOrderId: profitId,
      clientOrderId: profit.clientOrderId,
      parentBrokerOrderId: parent.brokerOrderId,
      side: short ? OrderSide.Buy : OrderSide.Sell,
      orderType: OrderType.Limit,
      limitPriceMicros: terms.profitLimitPriceMicros,
      filledQuantityAtoms: '0',
      status: OrderStatus.New,
    }
    const original: Order = {
      ...takeProfitLeg,
      brokerOrderId: stopId,
      clientOrderId: stop.clientOrderId,
      orderType: OrderType.StopLimit,
      stopPriceMicros: terms.stopPriceMicros,
      limitPriceMicros: terms.stopLimitPriceMicros,
    }
    const nested: Order = {
      ...common,
      brokerOrderId: parent.brokerOrderId,
      clientOrderId: parent.clientOrderId,
      side: short ? OrderSide.Sell : OrderSide.Buy,
      orderType: OrderType.Limit,
      limitPriceMicros: parent.limitPriceMicros,
      filledQuantityAtoms: quantityAtoms,
      filledAveragePriceMicros: position.averageEntryPriceMicros,
      status: OrderStatus.Filled,
      legs: [takeProfitLeg, original],
    }
    const evidence = { requestId: 'test', contentHash: '4'.repeat(64), status: 200, observedAt: at }
    const group = { intentId, symbol, quantityAtoms, protection: terms, parent: { value: nested, evidence } }
    yield* sql`UPDATE simulated_execution_clocks SET observed_at=${at} WHERE account_id=${accountId}`
    const record = (orders: readonly ObservedOrder[], when: string, sequence: number) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(when))
          for (const order of orders) {
            const eventId = Result.getOrThrow(canonicalHashV1Result({ order, when }))
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
          VALUES (${eventId},'bayn.paper-broker-event.v1',${eventId},'ORDER','ALPACA',${accountId},
          ${'order:' + order.brokerOrderId + ':' + providerUpdatedAt},${sequence++},${when},${when})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
          symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,
          status,parent_broker_order_id,broker_updated_at)
          VALUES (${eventId},${accountId},'bayn.order.v3',${order.brokerOrderId},${order.clientOrderId},${intentId},
          ${symbol},${order.side},${order.orderType},'DAY',${quantityAtoms},${order.filledQuantityAtoms},
          ${order.limitPriceMicros ?? null},${order.stopPriceMicros ?? null},${order.status},
          ${order.parentBrokerOrderId ?? null},${providerUpdatedAt})`
          }
        }),
      )
    const reconcile = (orders: readonly ObservedOrder[], when: string) =>
      Effect.gen(function* () {
        const state = { ...portfolio.brokerState, orders, ordersObservedAt: when }
        if (!reconciliation.riskContext.authority) throw new Error('Expected execution authority')
        const hash = Result.getOrThrow(reconciledStateHash(state))
        const r = {
          ...state.reconciliation,
          reconciliationId: hash,
          expectedHash: hash,
          observedHash: hash,
          contentHash: Result.getOrThrow(canonicalHashV1Result(state)),
          reconciledAt: when,
        }
        yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,
      content_hash,status,discrepancies,reconciled_at) VALUES (${r.reconciliationId},${r.schemaVersion},${accountId},
      ${hash},${hash},${r.contentHash},'EXACT','[]'::jsonb,${when})`
        return {
          ...reconciliation,
          brokerState: { ...state, reconciliation: r },
          report: { ...reconciliation.report, reconciliation: r },
          riskContext: {
            ...reconciliation.riskContext,
            authority: reconciliation.riskContext.authority,
            authorityObservedAt: when,
          },
          protectionGroups: [group],
        }
      })
    yield* record([parent, profit, stop], at, 99)
    const facts = yield* reconcile([parent, profit, stop], at)
    const policy = yield* Effect.fromResult(makeExecutionRiskPolicy(accountId, fixture.protocol.universe))
    const authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity: Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId,
          }),
        ),
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(nativeInput.authorityGenerationHash),
        strategy: retainedRuntime.provenance.strategy,
        observedAt: at,
      }),
    )
    const noSubmit = () => Effect.die('BE30 may only replace a stop')
    const patches: { priorStop: Order; replacementStop: Order }[] = []
    const program = Result.getOrThrow(
      makeExecutionProgram(authority, {
        brokerStateCache: makeBrokerStateCache(accountId, nativeInput.authorityGenerationHash),
        brokerRead: broker,
        brokerMutation: {
          submit: noSubmit,
          cancel: noSubmit,
          replaceStopOrder: (input) =>
            Effect.sync(() => {
              const request = Result.getOrThrow(buildAtomicStopReplaceRequest(input.request))
              const priorStop = { ...original, status: OrderStatus.Replaced, replacedBy: newId, replacedAt: at }
              const replacementStop = {
                ...original,
                brokerOrderId: newId,
                clientOrderId: request.clientOrderId,
                replaces: stopId,
                stopPriceMicros: request.stopPriceMicros.toString(),
                limitPriceMicros: request.stopLimitPriceMicros.toString(),
              }
              const lineage = Result.getOrThrow(
                verifyReplacedStopLineage({
                  request,
                  priorStop,
                  replacementStop,
                  expectedQuantityAtoms: quantityAtoms,
                  takeProfitLeg,
                  priorTakeProfitLeg: takeProfitLeg,
                }),
              )
              patches.push({ priorStop, replacementStop })
              return {
                request,
                priorStop,
                replacementStop,
                takeProfitLeg,
                lineage,
                patchEvidence: evidence,
                priorReadbackEvidence: evidence,
                parentReadbackEvidence: evidence,
              }
            }),
        },
        intentStore: yield* IntentStore,
        mutationStore: yield* MutationStore,
        writerFence: yield* WriterFence,
        riskPolicy: policy,
        verifyBrokerStateVersion: noSubmit,
        readFinalExecutionRiskContext: noSubmit,
        persistedCapitalGrants: { read: noSubmit, lockForSubmit: noSubmit },
        currentUtcInstant,
      }),
    )
    let excursions = 0
    const advance = (observed: ReconciliationPassResult, executionProgram = program) =>
      advancePositionProtection({
        input: {
          accountId,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          reconciliationIntervalMs: 1000,
          reconciliationPassTimeoutMs: 1000,
          strategy: retainedRuntime,
          intradayMarketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query) => {
              if (query.purpose === IntradaySnapshotPurpose.ProtectionExcursion) excursions++
              return Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(
                    fixture.protocol,
                    { ...query, archiveWatermarks: [] },
                    { AAPL: 0.002 },
                  ),
                  query,
                ).snapshot,
              )
            },
          },
        },
        cycle,
        document,
        protocol: fixture.protocol,
        policy,
        reconciliation: observed,
        capability: { _tag: 'Mutation', executionProgram },
        closeDue: false,
        closeExpiresAt: cycle.window.executionCloseAt,
      })
    const bindings = () =>
      readIntentBindings(sql, accountId).pipe(Effect.map((rows) => rows.find((row) => row.intentId === intentId)?.be30))
    expect(yield* bindings()).toBeUndefined()
    const minuteStart = Math.floor(Date.parse(at) / 60_000) * 60_000
    for (const timestamp of [minuteStart - 1, Date.parse(at) + 1]) {
      const parent = { value: nested, evidence: { ...evidence, observedAt: new Date(timestamp).toISOString() } }
      expect(yield* advance({ ...facts, protectionGroups: [{ ...group, parent }] })).toMatchObject({
        _tag: 'Step',
        step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' },
      })
      expect(excursions).toBe(0)
      expect(patches).toHaveLength(0)
      expect(yield* bindings()).toBeUndefined()
    }
    const writer = yield* WriterFence
    for (const result of [
      yield* Effect.result(sql.withTransaction(advance(facts))),
      yield* Effect.result(writer.transaction(advance(facts))),
    ]) {
      if (result._tag === 'Success') throw new Error('BE30 routed within an ambient transaction')
      expect(result.failure).toMatchObject({
        cause: { message: 'BE30 must commit independently before broker routing' },
      })
    }
    expect(patches).toHaveLength(0)
    expect(yield* bindings()).toBeUndefined()
    const mismatchedConfig = be30ConfigForProtocol(fixture.protocol) === be30Config ? v51Be30Config : be30Config
    for (const override of ['config', 'command']) {
      const result = yield* Effect.result(
        advance(facts, {
          ...program,
          ratchetProtectionStopOrder: (input) => {
            if (!input.be30 || !program.ratchetProtectionStopOrder) throw new Error('Expected BE30 transmission')
            return program.ratchetProtectionStopOrder(
              override === 'config'
                ? { ...input, config: mismatchedConfig }
                : { ...input, be30: { ...input.be30, limitSlippageBps: mismatchedConfig.limitSlippageBps } },
            )
          },
        }),
      )
      expect(result._tag).toBe('Failure')
      expect(patches).toHaveLength(0)
      expect(yield* bindings()).toBeUndefined()
    }
    expect(yield* advance(facts)).toMatchObject({
      _tag: 'PostMutationReconciliation',
      logContext: { mutationAction: 'REPLACE_STOP' },
    })
    expect(excursions).toBeGreaterThan(0)
    const command = yield* bindings()
    if (command === undefined) throw new Error('Missing BE30 reservation')
    expect(command.stopPriceMicros).toBe(short ? '101940000' : '100050000')
    expect(command.stopLimitPriceMicros).toBe(short ? '102140000' : '99850000')
    yield* advance(facts)
    expect(patches).toHaveLength(1)
    const patch = patches[0]
    if (!patch) throw new Error('Missing PATCH')
    const history = [{ value: patch.priorStop }]
    const after = { ...nested, legs: [takeProfitLeg, patch.replacementStop] }
    const readback = Result.getOrThrow(reconcileBe30(after, group, command, history))
    expect(readback?.verifiedRatchet).toBeDefined()
    expect(Result.isFailure(reconcileBe30(after, group, command, []))).toBe(true)
    expect(
      Result.isFailure(reconcileBe30(after, group, command, [{ value: { ...patch.priorStop, replacedBy: 'other' } }])),
    ).toBe(true)
    expect(
      Result.isFailure(
        reconcileBe30(
          { ...after, legs: [takeProfitLeg, { ...patch.replacementStop, stopPriceMicros: '100060000' }] },
          group,
          command,
          history,
        ),
      ),
    ).toBe(true)
    const nextAt = new Date(Date.parse(at) + 1).toISOString()
    const replaced = { ...stop, status: Status.Replaced, observedAt: nextAt }
    const replacement = {
      ...stop,
      brokerOrderId: newId,
      clientOrderId: command.replacementClientOrderId,
      observedAt: nextAt,
      stopPriceMicros: command.stopPriceMicros,
      limitPriceMicros: command.stopLimitPriceMicros,
    }
    const tampered = yield* record([{ ...replaced, stopPriceMicros: '95000000' }], nextAt, 102).pipe(Effect.result)
    if (Result.isSuccess(tampered)) throw new Error('Accepted a replacement with an unrelated prior price')
    expect(tampered.failure).toMatchObject({
      reason: { cause: { message: 'superseded stop lacks its exact v47 command' } },
    })
    yield* record([replaced, replacement], nextAt, 102)
    const capture = (asOf: string) =>
      readSystemExecutionOrders({
        asOf,
        accountId,
        generationHash: nativeInput.authorityGenerationHash,
        firstSession: cycle.identity.executionSessionDate,
        lastSession: cycle.identity.executionSessionDate,
      })
    expect((yield* capture(at)).every((row) => row.be30 === undefined)).toBe(true)
    const orders = yield* capture(nextAt)
    const plan = Result.getOrThrow(orderedExecutionPlan(document, 0))
    const receipts = Result.getOrThrow(
      captureExecutionOrders(new Map([[intentId, plan]]), orders, accountId, nativeInput.authorityGenerationHash),
    )
    const root = receipts.find((receipt) => receipt.order.parentBrokerOrderId === undefined)
    if (root === undefined) throw new Error('Missing native parent')
    const children = receipts.filter((receipt) => receipt !== root)
    expect(children).toHaveLength(3)
    expect(children.find((child) => child.order.brokerOrderId === stopId)?.be30).toEqual(command)
    for (const receipt of receipts) {
      expect(
        Result.getOrThrow(resolveExecutionOrderTerms(receipt.order.brokerOrderId, root, children, plan))._tag,
      ).toBe('Bound')
    }
    const stripped = children.map(({ be30: _command, ...child }) => child)
    expect(Result.isFailure(resolveExecutionOrderTerms(newId, root, stripped, plan))).toBe(true)
    const substituted = children.map((child) =>
      child.be30 === undefined ? child : { ...child, be30: { ...child.be30, entryDecisionHash: 'f'.repeat(64) } },
    )
    expect(Result.isFailure(resolveExecutionOrderTerms(newId, root, substituted, plan))).toBe(true)
    const next = yield* reconcile([parent, profit, replaced, replacement], nextAt)
    const current = yield* (yield* JevPositionStore).read({
      cycleId: cycle.identity.cycleId,
      entryDecisionHash: document.contentHash,
      brokerState: next.brokerState,
    })
    expect(current.be30Command).toEqual(command)
    expect(current.exitRequestedAt).toBeNull()
    if (readback?.verifiedRatchet === undefined) throw new Error('Missing replacement proof')
    yield* TestClock.setTime(Date.parse(nextAt))
    const result = yield* advance({
      ...next,
      protectionGroups: [
        {
          ...group,
          parent: { value: after, evidence },
          be30: {
            _tag: 'Verified',
            stopPriceMicros: command.stopPriceMicros,
            stopLimitPriceMicros: command.stopLimitPriceMicros,
          },
          ratchetedStopLineage: readback.lineage,
          verifiedRatchet: readback.verifiedRatchet,
        },
      ],
    })
    expect(result).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
    expect(patches).toHaveLength(1)
  })
