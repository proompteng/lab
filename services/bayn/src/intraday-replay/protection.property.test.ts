import { expect, test } from 'bun:test'
import { Effect, Result, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { ReplaceOrderError, ReplaceOrderErrorKind } from '../broker/alpaca/client'
import { OrderStatus, OrderType, type Order } from '../broker/alpaca/model'
import type { RatchetedStopLineageStep } from '../broker/alpaca/protection-group'
import {
  buildAtomicStopReplaceRequest,
  classifyStopReplaceHttpFailure,
  verifyReplacedStopLineage,
} from '../broker/alpaca/replace-order'
import { classifyCancelResponse, prepareCancel } from '../broker/alpaca-mutations/decisions'
import { fillObservation } from '../broker/observations'
import { decideBrokerEventAppendSingle } from '../db/execution-store/decisions'
import type { EventRow } from '../db/execution-store/rows'
import {
  executeProtectionGroupBreakevenRatchet,
  makeRatchetedStopLineageTracker,
  v46OptInBreakevenRatchet15BpsConfig,
  type StopOrderReplacer,
} from '../execution/breakeven-ratchet'
import { OrderSide } from '../execution/contracts'
import { decidePositionProtection, type ProtectionOrderState } from '../execution/position-protection'
import { canonicalJsonV1Result, sha256 } from '../hash'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { quantityScale } from '../quantity'
import { checkAsyncProperty } from '../testing/property-test-support'
import { makeReplayBroker, simulatedReplayBrokerOrderId, type ReplayBrokerState } from './broker'
import { dayBrokerConfig, dayOrder, quote, start } from './day-order.test-support'

const fixture = nativeJevFixture(JevPurpose.Manage)
if (fixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected management portfolio')
const basePlan = Result.getOrThrow(jevManagedExitPlan(fixture.portfolio))
if (basePlan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected funded long plan')
const terms = { stopPriceMicros: '99000000', stopLimitPriceMicros: '98900000', profitLimitPriceMicros: '103000000' }
const atoms = (shares: number) => BigInt(shares) * quantityScale
const intentId = sha256('protection')
const isStop = (order: Order) => order.orderType === OrderType.StopLimit

// ReplayBroker owns executions and OCO resizing. Supply only the venue's PATCH response, using
// the same request encoder and two-way readback verification as the Alpaca client.
const replaceAtVenue =
  (stop: Order, profit: Order, reject: boolean): StopOrderReplacer =>
  (input) => {
    const request = Result.getOrThrow(buildAtomicStopReplaceRequest(input.request))
    expect(request).toMatchObject({ method: 'PATCH', path: '/v2/orders/' + stop.brokerOrderId })
    if (reject) {
      const httpFailure = classifyStopReplaceHttpFailure(429, 'rate limit')
      return Effect.fail(
        new ReplaceOrderError({
          kind: ReplaceOrderErrorKind.RetryableTransport,
          recoveryAction: httpFailure.action,
          message: httpFailure.message,
          retryable: httpFailure.retryable,
          sentToBroker: true,
          httpFailure,
        }),
      )
    }
    const brokerOrderId = Result.getOrThrow(simulatedReplayBrokerOrderId(stop.brokerOrderId, request.clientOrderId))
    const priorStop = { ...stop, status: OrderStatus.Replaced, replacedBy: brokerOrderId, replacedAt: stop.observedAt }
    const replacementStop = {
      ...stop,
      brokerOrderId,
      clientOrderId: request.clientOrderId,
      replaces: stop.brokerOrderId,
      stopPriceMicros: String(request.stopPriceMicros),
      limitPriceMicros: String(request.stopLimitPriceMicros),
    }
    const receipt = { request, priorStop, replacementStop, takeProfitLeg: profit, priorTakeProfitLeg: profit }
    const lineage = Result.getOrThrow(verifyReplacedStopLineage(receipt))
    const evidence = (order: Order) => ({
      requestId: request.requestHash,
      status: 200,
      observedAt: stop.observedAt,
      contentHash: sha256(JSON.stringify(order)),
    })
    return Effect.succeed({
      ...receipt,
      lineage,
      patchEvidence: evidence(replacementStop),
      priorReadbackEvidence: evidence(priorStop),
    })
  }

const deliverFills = (state: ReplayBrokerState, seen: Map<string, EventRow>) => {
  for (const fill of state.fills.toReversed()) {
    const { order } = state.orders.find((o) => o.order.brokerOrderId === fill.brokerOrderId)!
    const event = Result.getOrThrow(
      fillObservation(fill, order, {
        status: 200,
        requestId: fill.activityId,
        contentHash: sha256(JSON.stringify(fill)),
        observedAt: order.observedAt,
      }),
    )
    const prior = seen.get(event.sourceEventId)
    const decision = Result.getOrThrow(decideBrokerEventAppendSingle(event, prior))
    if (decision._tag === 'AppendBrokerEvent') {
      expect(prior).toBeUndefined()
      seen.set(event.sourceEventId, {
        event_id: decision.eventId,
        event_kind: decision.eventKind,
        content_hash: event.contentHash,
        source_sequence: String(seen.size + 1),
      })
    } else {
      expect(decision.receipt).toMatchObject({ deduplicated: true, eventId: prior?.event_id })
    }
  }
  expect(seen.size).toBe(state.ledger.fills.length)
}

interface Model {
  shares: number
  grossCash: bigint
  tightened: boolean
  closed: boolean
}
const operations = [
  'partial',
  'tighten',
  'reject',
  'terminal',
  'stale',
  'cancelReject',
  'restart',
  'duplicate',
  'lateFill',
  'flatten',
] as const
type Operation = 'enter' | (typeof operations)[number]
type Run = (op: Operation, amount: number, model: Model) => Promise<void>

const command = (op: Operation, amount = 0): fc.AsyncCommand<Model, Run> => ({
  check: (m) =>
    op === 'enter'
      ? m.shares === 0 && !m.closed
      : op === 'restart' || op === 'lateFill' || op === 'duplicate' || m.shares > 0,
  run: (model, perform) => perform(op, amount, model),
  toString: () => op + '(' + amount + ')',
})
const commands = fc.commands(
  [fc.tuple(fc.constantFrom(...operations), fc.nat(50)).map(([op, amount]) => command(op, amount))],
  { maxCommands: 24, size: 'large' },
)

const runSession = (shares: number, partialEntry: boolean, steps: Iterable<fc.AsyncCommand<Model, Run>>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start)
    const run = Effect.runPromiseWith(yield* Effect.context<Scope.Scope>())
    const history = [quote(0, 100, shares, '0')]
    const config = dayBrokerConfig(history)
    let broker = yield* makeReplayBroker(config)
    const original = dayOrder(broker.accountId, shares + Number(partialEntry))
    const quantityAtoms = String(atoms(shares))
    const plan = { ...basePlan, maximumQuantityAtoms: original.quantityAtoms, levels: { ...basePlan.levels, ...terms } }
    const protection = partialEntry
      ? { ...terms, _tag: 'Oco' as const, entryDecisionHash: original.decisionHash }
      : { ...terms, _tag: 'Bracket' as const }
    const expected = { protection, symbol: original.symbol, quantityAtoms }
    const events = new Map<string, EventRow>()
    const audit: RatchetedStopLineageStep[] = []
    let tracker = makeRatchetedStopLineageTracker()
    let parentId = ''
    let now = start
    const observe = (exitDue: boolean) =>
      Effect.gen(function* () {
        const state = yield* broker.snapshot
        const quantity = BigInt(state.ledger.positions[0]?.quantityAtoms ?? 0)
        const facts = {
          plan,
          entry: { _tag: 'Settled' as const },
          quantityAtoms: quantity,
          exitDue,
          observedAt: new Date(now).toISOString(),
        }
        const working = state.orders.filter(({ order }) =>
          [OrderStatus.New, OrderStatus.PartiallyFilled, OrderStatus.Held].includes(order.status),
        )
        const stops = working.filter((o) => isStop(o.order))
        if (quantity === 0n) {
          expect(working).toHaveLength(0)
          expect(decidePositionProtection({ ...facts, protection: { _tag: 'Absent' } })).toEqual({ _tag: 'Complete' })
          return null
        }
        expect(stops).toHaveLength(1)
        const group = (yield* broker.read.orderById(parentId)).value
        const resting = group.legs!.find(isStop)!
        const priorLineage = tracker.lineageFor(parentId)
        expect(resting.status).toBe(OrderStatus.New)
        expect(resting.brokerOrderId).toBe(stops[0]?.order.brokerOrderId)
        // The broker supplies live quantities/status; PATCH changes only identity and price terms.
        const replacement = priorLineage?.steps.at(-1)?.replacementStop
        const stop =
          replacement === undefined
            ? resting
            : {
                ...replacement,
                quantityAtoms: resting.quantityAtoms!,
                status: resting.status,
                observedAt: resting.observedAt,
              }
        const parent = { ...group, legs: group.legs!.map((leg) => (isStop(leg) ? stop : leg)) }
        const profit = partialEntry ? parent : parent.legs.find((leg) => !isStop(leg))!
        const verifiedRatchet = Result.getOrThrow(tracker.verifyGroup(parent, expected))
        expect(stop.parentBrokerOrderId).toBe(parentId)
        expect(BigInt(stop.quantityAtoms!) - BigInt(stop.filledQuantityAtoms)).toBe(quantity)
        const armed: ProtectionOrderState = {
          _tag: 'Armed',
          intentId,
          method: partialEntry ? 'OCO' : 'BRACKET',
          quantityAtoms: BigInt(stop.quantityAtoms!),
          stopPriceMicros: BigInt(stop.stopPriceMicros!),
          stopLimitPriceMicros: BigInt(stop.limitPriceMicros!),
          profitLimitPriceMicros: BigInt(profit.limitPriceMicros!),
        }
        const action = decidePositionProtection({
          ...facts,
          protection: armed,
          ...(verifiedRatchet === null ? {} : { verifiedRatchet }),
        })
        expect(action).toEqual(exitDue ? { _tag: 'CancelProtection', intentId } : { _tag: 'Wait', reason: 'PROTECTED' })
        return { parent, stop, profit, priorLineage, quantity }
      })
    const ratchet = (op: Operation, amount: number, model: Model, observedAt: string) =>
      Effect.gen(function* () {
        const group = yield* observe(false)
        if (!group) throw new Error('No protected position')
        const { parent, stop, profit, quantity, priorLineage } = group
        let sent = 0
        const terminalId = amount % 2 === 0 ? stop.brokerOrderId : profit.brokerOrderId
        const cancel = (leg: Order) =>
          leg.brokerOrderId === terminalId ? { ...leg, status: OrderStatus.Canceled, canceledAt: observedAt } : leg
        const observedParent = op === 'terminal' ? { ...cancel(parent), legs: parent.legs.map(cancel) } : parent
        const outcome = yield* executeProtectionGroupBreakevenRatchet(
          {
            config: v46OptInBreakevenRatchet15BpsConfig,
            parent: observedParent,
            expectedGroup: expected,
            observedAt,
            positionQuantityAtoms: quantity,
            entryPriceMicros: 100_000_000n,
            peakFavorablePriceMicros: 100_200_000n + BigInt(amount) * 10_000n,
            marketQuote: {
              bidPriceMicros: 100_200_000n,
              askPriceMicros: 100_210_000n,
              eventAt: new Date(now - (op === 'stale' ? 10_001 + amount : amount)).toISOString(),
            },
            ...(priorLineage === undefined ? {} : { priorLineage }),
            replacedStopBrokerOrderIds: tracker.replacedStopIds(),
          },
          (input) => {
            sent++
            return replaceAtVenue(stop, profit, op === 'reject')(input)
          },
        )
        const abort = model.shares !== shares || op === 'stale' || op === 'terminal'
        const eligible = !abort && !model.tightened
        expect(sent).toBe(Number(eligible))
        expect(outcome._tag).toBe(
          abort ? 'Aborted' : model.tightened ? 'Held' : op === 'reject' ? 'DeferredRetryable' : 'Replaced',
        )
        if (outcome._tag === 'Replaced') {
          const step = outcome.updatedLineage.steps.at(-1)!
          expect(step.replacementStop.replaces).toBe(stop.brokerOrderId)
          expect(step.priorStop.replacedBy).toBe(step.replacementStop.brokerOrderId)
          expect(outcome.newStopPriceMicros).toBeGreaterThan(BigInt(stop.stopPriceMicros!))
          const conflicting = {
            ...step,
            replacementStop: { ...step.replacementStop, parentBrokerOrderId: stop.brokerOrderId },
          }
          const fork = makeRatchetedStopLineageTracker()
          fork.recordReplacement(parentId, step)
          fork.recordReplacement(parentId, conflicting)
          expect(Result.isFailure(fork.verifyGroup({ ...parent, legs: outcome.verifiedGroup.legs }, expected))).toBe(
            true,
          )
          tracker.recordReplacement(parentId, step)
          audit.push(step)
          model.tightened = true
        }
      })
    const perform: Run = (op, amount, model) =>
      run(
        Effect.gen(function* () {
          now = op === 'flatten' ? Date.parse('2026-09-04T19:55:00.000Z') : now + 1000
          yield* TestClock.setTime(now)
          const observedAt = new Date(now).toISOString()
          switch (op) {
            case 'enter': {
              const receipt = yield* broker.mutation.submit({ ...original, protection: { ...terms, _tag: 'Bracket' } })
              parentId = receipt.order.brokerOrderId
              if (partialEntry) {
                const entry = { _tag: 'Working' as const, intentId: original.intentId }
                const facts = {
                  plan,
                  observedAt,
                  quantityAtoms: BigInt(receipt.order.filledQuantityAtoms),
                  exitDue: false,
                  protection: { _tag: 'Absent' as const },
                }
                expect(decidePositionProtection({ ...facts, entry })).toEqual({
                  _tag: 'CancelEntry',
                  intentId: original.intentId,
                })
                yield* broker.mutation.cancel(parentId)
                expect(decidePositionProtection({ ...facts, entry: { _tag: 'Settled' } })).toEqual({
                  _tag: 'Arm',
                  method: 'OCO',
                  quantityAtoms: atoms(shares),
                })
                const oco = yield* broker.mutation.submit({
                  ...original,
                  side: OrderSide.Sell,
                  clientOrderId: 'protect',
                  limitPriceMicros: terms.profitLimitPriceMicros,
                  quantityAtoms,
                  notionalLimitMicros: String(BigInt(shares) * 103_000_000n),
                  protection,
                })
                parentId = oco.order.brokerOrderId
              }
              model.shares = shares
              model.grossCash -= BigInt(shares) * 100_000_000n
              break
            }
            case 'partial': {
              const sold = 1 + (amount % model.shares)
              const incoming = quote(now - start, 103, sold, String(history.length))
              history.push(incoming)
              yield* broker.observeMarket(now, incoming)
              model.shares -= sold
              model.grossCash += BigInt(sold) * 103_000_000n
              model.closed = model.shares === 0
              break
            }
            case 'tighten':
            case 'terminal':
            case 'stale':
            case 'reject': {
              yield* ratchet(op, amount, model, observedAt)
              break
            }
            case 'cancelReject': {
              const group = yield* observe(true)
              const cancel = Result.getOrThrow(prepareCancel(group!.stop.brokerOrderId))
              expect(
                classifyCancelResponse({
                  ...cancel,
                  status: 422,
                  observedAt,
                  requestId: 'cancel',
                  body: '{"message":"pending cancel"}',
                }),
              ).toMatchObject({ _tag: 'Failure', failure: { outcome: 'UNKNOWN' } })
              break
            }
            case 'duplicate':
              for (const step of audit) tracker.recordReplacement(parentId, structuredClone(step))
              yield* broker.observeMarket(history.at(-1)!.availableAtMs, history.at(-1)!)
              break
            case 'lateFill': {
              const snapshot = yield* broker.snapshot
              deliverFills(snapshot, events)
              deliverFills(snapshot, events)
              break
            }
            case 'restart': {
              const checkpoint = yield* broker.checkpoint
              const before = Result.getOrThrow(canonicalJsonV1Result((yield* observe(false))?.parent ?? null))
              broker = yield* makeReplayBroker({
                ...config,
                restoreCheckpoint: { value: structuredClone(checkpoint), expectedHash: checkpoint.checkpointHash },
              })
              expect(JSON.stringify(yield* broker.checkpoint)).toBe(JSON.stringify(checkpoint))
              tracker = makeRatchetedStopLineageTracker()
              for (const step of structuredClone(audit)) tracker.recordReplacement(parentId, step)
              expect(Result.getOrThrow(canonicalJsonV1Result((yield* observe(false))?.parent ?? null))).toBe(before)
              break
            }
            case 'flatten': {
              const group = yield* observe(true)
              yield* broker.mutation.cancel(parentId)
              const quantity = group!.quantity
              expect(
                decidePositionProtection({
                  plan,
                  observedAt,
                  entry: { _tag: 'Settled' },
                  protection: { _tag: 'Absent' },
                  quantityAtoms: quantity,
                  exitDue: true,
                }),
              ).toEqual({ _tag: 'Liquidate', quantityAtoms: quantity })
              history.push(quote(now - start, 100, shares, String(history.length)))
              yield* broker.mutation.submit({
                ...dayOrder(broker.accountId, model.shares),
                clientOrderId: 'flatten',
                side: OrderSide.Sell,
                createdAt: observedAt,
              })
              model.grossCash += BigInt(model.shares) * 100_000_000n
              model.shares = 0
              model.closed = true
            }
          }
          const state = yield* broker.snapshot
          expect(state.ledger.positions.map((p) => p.quantityAtoms)).toEqual(
            model.shares === 0 ? [] : [String(atoms(model.shares))],
          )
          const fees = state.fees.reduce((sum, f) => sum + BigInt(f.netAmountMicros), 0n)
          expect(BigInt(state.ledger.cashMicros)).toBe(model.grossCash + fees)
          expect(tracker.lineageFor(parentId)?.steps ?? []).toEqual(audit)
          expect(tracker.replacedStopIds()).toEqual(new Set(audit.map((step) => step.priorStop.brokerOrderId)))
          const live = yield* observe(false)
          if (live !== null)
            expect(live.stop.stopPriceMicros).toBe(model.tightened ? '100000000' : terms.stopPriceMicros)
        }),
      )
    const model: Model = { shares: 0, grossCash: BigInt(config.openingCashMicros), tightened: false, closed: false }
    yield* Effect.promise(() =>
      fc.asyncModelRun(
        () => ({ model, real: perform }),
        [
          command('enter'),
          command('terminal', shares),
          ...steps,
          command('tighten'),
          command('duplicate'),
          command('restart'),
          command('partial'),
          command('lateFill'),
          command('flatten'),
          command('restart'),
          command('lateFill'),
        ],
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

test('two-share bracket rejects a canceled leg before PATCH and replays a duplicate stop receipt once', async () => {
  await Effect.runPromise(runSession(2, false, [command('terminal', 1)]))
})

test('property: v46 protection survives partial fills, rejected mutations, duplicate events, restart and flatten', async () => {
  await checkAsyncProperty(
    'v46-protection',
    fc.asyncProperty(fc.integer({ min: 2, max: 30 }), fc.boolean(), commands, (shares, partialEntry, steps) =>
      Effect.runPromise(runSession(shares, partialEntry, steps)),
    ),
  )
}, 150_000)
