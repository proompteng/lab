import { expect } from 'bun:test'
import { Clock, Effect, Option, Ref, Result, Schema } from 'effect'

import { OrderSide, OrderStatus } from '../../broker/alpaca/model'
import { verifyProtectionGroup } from '../../broker/alpaca/protection-group'
import {
  Authority,
  KillState,
  OrderStatus as ExecutionOrderStatus,
  ReconciliationStatus,
} from '../../execution/contracts'
import { IntentStore } from '../../execution/intents/domain'
import { JevExitReason, JevExitTargetSchema } from '../../jev/exit'
import { JevPurpose } from '../../jev/portfolio'
import { strictParseOptions } from '../../schemas'
import { currentUtcInstant } from '../../time'
import type { RuntimeScenarioContext } from './harness.test-support'
import { verifyProtectionReleaseProofStep } from './protection-proof.test-support'

export const runZeroFillReentryScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      prepared: { reentryAtMs },
      sql,
      advanceMarketTo,
      broker,
      createRuntime,
      runtime,
      expectConsumedEntryWindowWait,
      expectNoUnusedEntryExpiry,
    } = ctx

    let pendingCompletionCount = 0
    const completeCycle = Effect.gen(function* () {
      for (let pass = 0; pass < 20; pass++) {
        const advanced = yield* runtime.advance
        expect(advanced.observation.result, JSON.stringify(advanced.observation)).toBe('SUCCESS')
        if (advanced.result?.outcome === 'RECOVERED' && advanced.result.action === 'COMPLETED') return
        if (
          advanced.result?.outcome === 'RECOVERED' &&
          advanced.result.action === 'WAITING' &&
          ['COMPLETION_EVIDENCE_PENDING', 'intent-nonterminal', 'POST_MUTATION_RECONCILIATION'].includes(
            advanced.result.waitReason ?? '',
          )
        )
          pendingCompletionCount += 1
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      throw new Error('Zero-fill cycle did not complete')
    })
    yield* completeCycle
    expect(pendingCompletionCount).toBeGreaterThan(0)
    const first = yield* broker.snapshot
    expect(first.orders).toHaveLength(3)
    expect(first.orders[0]?.order.status).toBe(OrderStatus.Canceled)
    expect(first.fills).toHaveLength(0)
    expect(first.ledger.positions).toHaveLength(0)
    yield* expectConsumedEntryWindowWait(runtime.advance, 'COMPLETED')
    expect((yield* broker.snapshot).orders).toHaveLength(3)
    yield* advanceMarketTo(reentryAtMs)
    yield* completeCycle
    const final = yield* broker.snapshot
    expect(final.orders).toHaveLength(6)
    expect(final.orders.every(({ order }) => order.status === OrderStatus.Canceled)).toBe(true)
    expect(final.fills).toHaveLength(0)
    expect(final.ledger.positions).toHaveLength(0)
    expect(yield* sql`SELECT state FROM autonomous_cycles ORDER BY created_at`).toEqual([
      { state: 'COMPLETED' },
      { state: 'COMPLETED' },
    ])
    yield* expectNoUnusedEntryExpiry
    yield* createRuntime
    const readAuthority = runtime.store.authorityGeneration.readAuthorityState
    if (readAuthority === undefined) throw new Error('Missing durable authority reader')
    expect(yield* readAuthority).toMatchObject({
      effective: Authority.Execution,
      kill: KillState.Clear,
    })
    expect((yield* runtime.reconcile).report.reconciliation.status).toBe(ReconciliationStatus.Exact)
    return { _tag: 'ZeroFill' as const }
  })

export const runMeasuredEntryExpiredCheck = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      prepared: { eligibleEntrySymbols, shared },
      sql,
      broker,
      verifyMeasuredEntryStages,
    } = ctx

    const state = yield* broker.snapshot
    yield* verifyMeasuredEntryStages
    expect(new Set(shared.measuredCalls.map((call) => call.requestHash)).size).toBe(shared.measuredCalls.length)
    expect(shared.measuredCalls.every((call) => call.outcome.status === 'RECEIVED')).toBe(true)
    expect(state.orders).toHaveLength(0)
    expect(state.fills).toHaveLength(0)
    expect(state.ledger.positions).toHaveLength(0)
    expect(shared.managementCalls).toBe(0)
    expect(
      yield* sql`SELECT (SELECT count(*)::int FROM intents) AS intents,
        (SELECT count(*)::int FROM jev_evaluation_requests) AS requests,
        (SELECT count(*)::int FROM jev_batch_results) AS batches,
        (SELECT count(*)::int FROM reconciliations WHERE account_id = ${broker.accountId}) AS reconciliations`,
    ).toEqual([{ intents: 0, requests: eligibleEntrySymbols.length, batches: 1, reconciliations: 4 }])
    return { _tag: 'Expired' as const }
  })

export const runExitLifecycleScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, useProtectionProof, protectionTransmissionRace, partialEntryReentry },
      prepared: { initialAtMs, reentryAtMs, measuredPremium, accountId, shared },
      sql,
      advanceMarketTo,
      broker,
      passes,
      createRuntime,
      runtime,
      verifyMeasuredEntryStages,
      expectConsumedEntryWindowWait,
      expectNoUnusedEntryExpiry,
    } = ctx

    const initialState = yield* broker.snapshot
    if (partialEntryReentry) {
      expect(initialState.fills.length).toBeGreaterThan(0)
      expect(initialState.fills.every((fill) => fill.side === OrderSide.Buy)).toBe(true)
      expect(new Set(initialState.fills.map((fill) => fill.brokerOrderId)).size).toBe(1)
      const parent = initialState.orders[0]?.order
      if (parent === undefined) throw new Error('Missing partial entry parent')
      const filled = initialState.fills.reduce((total, fill) => total + BigInt(fill.quantityAtoms), 0n)
      expect(filled).toBe(BigInt(parent.filledQuantityAtoms))
      expect(filled).toBeLessThan(BigInt(parent.quantityAtoms!))
    } else
      expect(
        initialState.fills.map((fill) => fill.side),
        JSON.stringify(
          initialState.orders.map(({ order, executions }) => ({
            symbol: order.symbol,
            submittedAt: order.submittedAt,
            lastExecution: executions.at(-1),
          })),
        ),
      ).toEqual([OrderSide.Buy])

    let exactProtectionReadback = false
    for (let attempt = 0; attempt < 40; attempt++) {
      const advanced = yield* runtime.advance
      if (scenario === 'partial-exit-reentry' && !exactProtectionReadback && advanced.result?.outcome === 'RECOVERED') {
        const stepResult = yield* verifyProtectionReleaseProofStep(ctx, advanced.result.cycle.identity.cycleId, attempt)
        if (stepResult === 'return-lifecycle') return { _tag: 'Lifecycle' as const }
        if (stepResult === 'verified') exactProtectionReadback = true
      }
      if (advanced.result?.outcome === 'RECOVERED' && advanced.result.action === 'COMPLETED') break
      const next = (yield* Clock.currentTimeMillis) + 1000
      yield* advanceMarketTo(next)
    }
    if (scenario === 'partial-exit-reentry') expect(exactProtectionReadback).toBe(true)
    const state = yield* broker.snapshot
    expect(shared.managementCalls).toBe(0)
    expect(state.fills[0]?.side).toBe(OrderSide.Buy)
    const firstCover = state.fills.findIndex((fill) => fill.side === OrderSide.Sell)
    expect(firstCover).toBeGreaterThan(0)
    expect(state.fills.slice(0, firstCover).every((fill) => fill.side === OrderSide.Buy)).toBe(true)
    expect(state.fills.slice(firstCover).every((fill) => fill.side === OrderSide.Sell)).toBe(true)
    expect(state.fills.length).toBeGreaterThanOrEqual(scenario === 'partial-exit-reentry' ? 3 : 2)
    expect(state.ledger.positions).toHaveLength(0)
    const closures = yield* sql<{ target: unknown; boundToProtectiveFill: boolean }>`SELECT
          closure.document #> '{document,strategyDecision}' AS target,
          EXISTS (
            SELECT 1 FROM accounting_transactions t
            JOIN accounting_receipts r ON r.broker_event_id = t.broker_event_id AND r.intent_id = t.intent_id
            JOIN intents i ON i.intent_id = t.intent_id
            WHERE i.cycle_id = cycle.cycle_id AND i.protection IS NOT NULL AND t.side = 'SELL'
              AND t.account_id = cycle.account_id
              AND t.occurred_at = (closure.document #>> '{document,strategyDecision,evidence,portfolio,exitRequestedAt}')::timestamptz
          ) AS "boundToProtectiveFill"
        FROM autonomous_cycle_paper_closures AS closure
        JOIN autonomous_cycles AS cycle USING (cycle_id) WHERE cycle.account_id = ${accountId}`
    if (partialEntryReentry) {
      // Processing time determines whether cancellation/re-protection needs a durable close decision.
      expect(closures.length).toBeLessThanOrEqual(1)
    } else expect(closures).toHaveLength(scenario === 'partial-exit-reentry' ? 1 : 0)
    for (const closure of closures) {
      const target = yield* Schema.decodeUnknownEffect(JevExitTargetSchema, strictParseOptions)(closure.target)
      if (useProtectionProof || protectionTransmissionRace) {
        const [command] = yield* sql<{ exit_target: unknown }>`SELECT exit_target
          FROM native_protection_cancel_commands WHERE account_id = ${accountId}`
        expect(target).toEqual(
          yield* Schema.decodeUnknownEffect(JevExitTargetSchema, strictParseOptions)(command?.exit_target),
        )
        continue
      }
      expect(target.reason).toBe(JevExitReason.ProtectionReleased)
      const portfolio = target.evidence.portfolio
      if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Missing held closure evidence')
      const exitRequestedAt = portfolio.exitRequestedAt
      if (exitRequestedAt === null) throw new Error('Missing causal exit request')
      if (!portfolio.profitExitRequested) {
        // Stop and unclassified native disposals still bind the actual causal accounting fill.
        expect(closure.boundToProtectiveFill).toBe(true)
        continue
      }
      // A verified partial TP reduces inventory while its sibling stop remains armed. A later
      // quote-backed profit exit must bind its exact durable command, not reuse the TP fill time.
      expect(closure.boundToProtectiveFill).toBe(false)
      const commands = yield* sql<{ intentId: string; brokerOrderId: string; exitTarget: unknown }>`SELECT
          c.intent_id AS "intentId", c.broker_order_id AS "brokerOrderId", c.exit_target AS "exitTarget"
        FROM native_protection_cancel_commands c JOIN intents i USING (intent_id)
        WHERE i.account_id = ${accountId} AND i.cycle_id = ${target.cycleId}
          AND c.requested_at = ${exitRequestedAt}::timestamptz`
      expect(commands).toHaveLength(1)
      const command = commands[0]
      if (command === undefined) throw new Error('Missing exact protection cancellation')
      const trigger = yield* Schema.decodeUnknownEffect(JevExitTargetSchema, strictParseOptions)(command.exitTarget)
      expect(trigger.reason).toBe(JevExitReason.ProfitTarget)
      expect(trigger.cycleId).toBe(target.cycleId)
      expect(trigger.entryDecisionHash).toBe(target.entryDecisionHash)
      const beforeCancel = trigger.evidence.portfolio
      if (beforeCancel.purpose !== JevPurpose.Manage) throw new Error('Missing pre-cancel held evidence')
      expect(beforeCancel.brokerState.account.accountId).toBe(accountId)
      expect(beforeCancel.exitRequestedAt).toBeNull()
      expect(beforeCancel.profitExitRequested).toBe(false)
      expect(beforeCancel.exitPolicy).toEqual(portfolio.exitPolicy)
      expect(beforeCancel.entryFills).toEqual(portfolio.entryFills)
      expect(beforeCancel.protectionDisposals).toEqual(portfolio.protectionDisposals)
      expect(BigInt(beforeCancel.protectionDisposals.quantityAtoms)).toBeGreaterThan(0n)
      expect(Date.parse(trigger.observedAt)).toBeLessThanOrEqual(Date.parse(exitRequestedAt))
      expect(Date.parse(exitRequestedAt)).toBeLessThan(Date.parse(trigger.commitDeadlineAt))
      const protectedIntent = Option.getOrThrow(yield* (yield* IntentStore).read(command.intentId)).intent
      if (protectedIntent.protection?._tag !== 'Oco') throw new Error('Missing partial-entry Oco protection')
      expect(protectedIntent.protection.entryDecisionHash).toBe(target.entryDecisionHash)
      expect(beforeCancel.protectionIntentIds).toContain(command.intentId)
      const cancelled = state.orders.find(({ order }) => order.brokerOrderId === command.brokerOrderId)?.order
      const parent =
        cancelled?.parentBrokerOrderId === undefined
          ? cancelled
          : state.orders.find(({ order }) => order.brokerOrderId === cancelled.parentBrokerOrderId)?.order
      if (parent === undefined) throw new Error('Missing native TP parent')
      const children = state.orders
        .filter(({ order }) => order.parentBrokerOrderId === parent.brokerOrderId)
        .map(({ order }) => order)
      Result.getOrThrow(
        verifyProtectionGroup(
          { ...parent, legs: children },
          {
            symbol: protectedIntent.symbol,
            quantityAtoms: protectedIntent.quantityAtoms,
            protection: protectedIntent.protection,
          },
        ),
      )
      const working = beforeCancel.brokerState.orders.filter((order) => order.intentId === command.intentId)
      expect(working).toHaveLength(2)
      const profit = working.find((order) => order.orderType === 'LIMIT')
      const stop = working.find((order) => order.orderType === 'STOP_LIMIT')
      const position = beforeCancel.brokerState.positions.find((pos) => pos.symbol === protectedIntent.symbol)
      if (profit === undefined || profit.quantityAtoms === undefined || stop === undefined || position === undefined)
        throw new Error('Missing native TP residual coverage')
      expect([profit.brokerOrderId, stop.brokerOrderId]).toContain(command.brokerOrderId)
      expect(profit.status).toBe(ExecutionOrderStatus.PartiallyFilled)
      expect(profit.limitPriceMicros).toBe(protectedIntent.protection.profitLimitPriceMicros)
      expect(BigInt(profit.quantityAtoms) - BigInt(profit.filledQuantityAtoms)).toBe(BigInt(position.quantityAtoms))
      expect(stop.status).toBe(ExecutionOrderStatus.New)
      expect(stop.parentBrokerOrderId).toBe(profit.brokerOrderId)
      expect(stop.stopPriceMicros).toBe(protectedIntent.protection.stopPriceMicros)
      expect(stop.limitPriceMicros).toBe(protectedIntent.protection.stopLimitPriceMicros)
      expect(stop.quantityAtoms).toBe(position.quantityAtoms)
      expect(stop.filledQuantityAtoms).toBe('0')
      const nativeProfitFills = state.fills.filter((fill) => fill.brokerOrderId === profit.brokerOrderId)
      expect(nativeProfitFills).toHaveLength(1)
      const nativeProfitFill = nativeProfitFills[0]
      if (nativeProfitFill === undefined) throw new Error('Missing actual partial TP fill')
      expect(nativeProfitFill.accountId).toBe(accountId)
      expect(nativeProfitFill.symbol).toBe(protectedIntent.symbol)
      expect(nativeProfitFill.side).toBe(OrderSide.Sell)
      expect(nativeProfitFill.quantityAtoms).toBe(beforeCancel.protectionDisposals.quantityAtoms)
      expect(nativeProfitFill.leavesQuantityAtoms).toBe(position.quantityAtoms)
      expect(BigInt(nativeProfitFill.priceAtoms)).toBeGreaterThanOrEqual(
        BigInt(protectedIntent.protection.profitLimitPriceMicros) * 1000n,
      )
      expect(Date.parse(nativeProfitFill.transactionTime)).toBeLessThan(Date.parse(trigger.observedAt))
    }
    const reconciliation = yield* runtime.reconcile
    expect(reconciliation.report.metrics.accountingExact).toBe(true)
    expect(reconciliation.riskContext.unknownMutationCount).toBe(0)
    expect(reconciliation.brokerState.account.cashMicros).toBe(state.ledger.cashMicros)
    const entryRoot = state.orders.find(({ order }) => order.side === OrderSide.Buy)?.order
    if (entryRoot === undefined) throw new Error('Missing accounted entry parent')
    expect(
      yield* sql`SELECT
        paper_partial_limit_entry_is_reconciled_flat(i.intent_id,o.broker_order_id,
          o.filled_quantity_atoms,${yield* currentUtcInstant}::timestamptz) AS complete,
        paper_partial_limit_entry_is_reconciled_flat(i.intent_id,o.broker_order_id,
          o.filled_quantity_atoms,i.updated_at) AS entry_cut_complete
        FROM intents i JOIN LATERAL (
          SELECT o.* FROM orders o JOIN broker_events e USING(event_id)
          WHERE o.intent_id=i.intent_id AND o.side='BUY' AND o.client_order_id=i.client_order_id ORDER BY e.source_sequence DESC LIMIT 1
        ) o ON true WHERE i.account_id=${accountId} AND i.side='BUY'`,
    ).toEqual([
      {
        complete: BigInt(entryRoot.filledQuantityAtoms) < BigInt(entryRoot.quantityAtoms),
        entry_cut_complete: false,
      },
    ])
    expect(yield* sql`SELECT state FROM autonomous_cycles WHERE account_id = ${accountId}`).toEqual([
      { state: 'COMPLETED' },
    ])
    if (partialEntryReentry) {
      expect(state.orders.some(({ order }) => order.nativeProtection?._tag === 'Oco')).toBe(true)
      const entryQuantity = state.fills
        .filter((fill) => fill.side === OrderSide.Buy)
        .reduce((total, fill) => total + BigInt(fill.quantityAtoms), 0n)
      const exitQuantity = state.fills
        .filter((fill) => fill.side === OrderSide.Sell)
        .reduce((total, fill) => total + BigInt(fill.quantityAtoms), 0n)
      expect(entryQuantity).toBeGreaterThan(0n)
      expect(entryQuantity).toBeLessThan(BigInt(entryRoot.quantityAtoms!))
      expect(exitQuantity).toBe(entryQuantity)
      expect(state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
      const restarted = yield* createRuntime
      yield* advanceMarketTo(reentryAtMs)
      for (let attempt = 0; attempt < 20; attempt++) {
        const advanced = yield* restarted.advance
        if (advanced.result?.outcome === 'RECOVERED' && advanced.result.action === 'COMPLETED') break
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      const repeated = yield* broker.snapshot
      expect(
        repeated.fills
          .filter((fill, index, fills) => index === 0 || fills[index - 1]?.side !== fill.side)
          .map((fill) => fill.side),
      ).toEqual([OrderSide.Buy, OrderSide.Sell, OrderSide.Buy, OrderSide.Sell])
      expect(repeated.ledger.positions).toHaveLength(0)
      expect((yield* restarted.reconcile).report.reconciliation.status).toBe(ReconciliationStatus.Exact)
      expect(
        yield* sql`SELECT state FROM autonomous_cycles WHERE account_id = ${accountId} ORDER BY created_at`,
      ).toEqual([{ state: 'COMPLETED' }, { state: 'COMPLETED' }])
      expect((yield* Ref.get(passes)).filter((pass) => pass.result === 'FAILURE')).toEqual([])
    }
    if (scenario === 'measured-exit') {
      yield* verifyMeasuredEntryStages
      const entryCalls = shared.measuredCalls.filter((call) => call.stage === 'JEV')
      expect(new Set(shared.measuredCalls.map((call) => call.requestHash)).size).toBe(shared.measuredCalls.length)
      for (const call of shared.measuredCalls) {
        expect(call.outcome.status).toBe('RECEIVED')
        expect(Date.parse(call.providerCompletedAt) - Date.parse(call.providerStartedAt)).toBeGreaterThanOrEqual(
          call.stage === 'JEV' ? 100 : 0,
        )
      }
      const lastEntryResponse = Math.max(
        ...entryCalls.map(
          (call) =>
            Date.parse(call.simulatedStartedAt) +
            Date.parse(call.providerCompletedAt) -
            Date.parse(call.providerStartedAt),
        ),
      )
      const entry = state.orders[0]?.executions.at(-1)
      expect(entry).toBeDefined()
      if (entry === undefined) throw new Error('Missing measured entry execution')
      expect(Date.parse(entry.submittedAt)).toBeGreaterThanOrEqual(lastEntryResponse)
      for (const order of state.orders) {
        if (BigInt(order.order.filledQuantityAtoms) === 0n) continue
        const execution = order.executions.findLast((item) => item.outcome.status === 'filled')
        if (execution?.quote === null || execution?.quote === undefined || execution.outcome.status !== 'filled')
          throw new Error('Measured lifecycle requires complete execution quote evidence')
        const tick = Math.floor((Date.parse(execution.arrivedAt) - initialAtMs) / 200)
        const expectedMidpoint = 100 * (1 + measuredPremium(tick))
        expect(execution.quote.availableAtMs).toBe(initialAtMs + tick * 200)
        expect(execution.quote.askPrice).toBeCloseTo(expectedMidpoint + 0.01, 8)
        expect(execution.quote.bidPrice).toBeCloseTo(expectedMidpoint - 0.01, 8)
        const fillPrice = order.order.side === OrderSide.Buy ? execution.quote.askPrice : execution.quote.bidPrice
        const quotedMicros = BigInt(Math.round(fillPrice * 1_000_000))
        const tickRoundedMicros =
          order.order.side === OrderSide.Buy
            ? ((quotedMicros + 9999n) / 10000n) * 10000n
            : (quotedMicros / 10000n) * 10000n
        expect(execution.outcome.fillPriceMicros).toBe(tickRoundedMicros.toString())
        if (order.order.side === OrderSide.Buy) {
          if (order.order.limitPriceMicros === undefined) throw new Error('Capped entry has no limit')
          expect(BigInt(execution.outcome.fillPriceMicros)).toBeLessThanOrEqual(BigInt(order.order.limitPriceMicros))
        }
        const conditional =
          order.order.parentBrokerOrderId !== undefined || order.order.nativeProtection?._tag === 'Oco'
        if (conditional) expect(Date.parse(execution.arrivedAt)).toBe(execution.quote.availableAtMs)
        else expect(Date.parse(execution.arrivedAt) - Date.parse(execution.submittedAt)).toBe(10)
      }
    }
    if (scenario === 'partial-exit-reentry') {
      const buys = state.fills.filter((fill) => fill.side === OrderSide.Buy)
      const sells = state.fills.filter((fill) => fill.side === OrderSide.Sell)
      expect(buys).toHaveLength(1)
      expect(sells.every((fill) => BigInt(fill.quantityAtoms) <= 10_000_000_000n)).toBe(true)
      expect(sells.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)).toBe(
        BigInt(buys[0]?.quantityAtoms ?? '0'),
      )
      const restarted = yield* createRuntime
      expect(restarted.authorityGenerationHash).toBe(
        (yield* runtime.store.authorityGeneration.readAuthorityState).generationHash,
      )
      yield* expectConsumedEntryWindowWait(restarted.advance, 'COMPLETED')
      expect((yield* broker.snapshot).fills).toHaveLength(state.fills.length)
      yield* advanceMarketTo(reentryAtMs)
      for (let attempt = 0; attempt < 20; attempt++) {
        const advanced = yield* restarted.advance
        if (advanced.result?.outcome === 'RECOVERED' && advanced.result.action === 'COMPLETED') break
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      const repeated = yield* broker.snapshot
      expect(repeated.fills.slice(0, state.fills.length)).toEqual([...state.fills])
      expect(
        repeated.fills.slice(state.fills.length).map((fill) => fill.side),
        JSON.stringify(yield* Ref.get(passes)),
      ).toEqual([OrderSide.Buy, OrderSide.Sell])
      expect(shared.managementCalls).toBe(0)
      expect(repeated.ledger.positions).toHaveLength(0)
      const final = yield* restarted.reconcile
      expect(final.report.metrics.accountingExact).toBe(true)
      expect(final.brokerState.account.cashMicros).toBe(repeated.ledger.cashMicros)
      expect(final.riskContext.unknownMutationCount).toBe(0)
      expect(final.brokerState.unknownOrderCount).toBe(0)
      expect(
        yield* sql`SELECT state FROM autonomous_cycles WHERE account_id = ${accountId} ORDER BY created_at`,
      ).toEqual([{ state: 'COMPLETED' }, { state: 'COMPLETED' }])
      yield* expectNoUnusedEntryExpiry
      expect(
        yield* sql`
          SELECT payload #>> '{manifest,rangeEndAt}' AS window_end
          FROM intraday_candidate_observations
          WHERE payload #>> '{portfolio,purpose}' = 'ENTRY'
          ORDER BY observed_at
        `,
      ).toEqual([{ window_end: '2026-09-04T14:30:00.000Z' }, { window_end: '2026-09-04T14:34:00.000Z' }])
      expect(
        yield* sql`
          SELECT count(*)::integer AS plans,
            bool_and(replan.document #> '{document,strategyDecision}' =
              original.document #> '{document,strategyDecision}') AS same_exit_evidence
          FROM autonomous_cycle_paper_close_replans AS replan
          JOIN autonomous_cycle_paper_closures AS original USING (cycle_id)
        `,
      ).toEqual(
        protectionTransmissionRace
          ? [{ plans: 1, same_exit_evidence: true }]
          : [{ plans: 0, same_exit_evidence: null }],
      )
    }
    return { _tag: 'Lifecycle' as const }
  })
