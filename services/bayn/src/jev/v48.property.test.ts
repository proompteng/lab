import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { replayIntradayEntries } from '../strategy/deterministic-intraday-core'
import { leaders } from '../strategy/deterministic-intraday-core/core-test-support'
import { checkProperty } from '../testing/property-test-support'
import { JevFailure } from './contract'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { completeV48Decision, v48Budget, v48Rotation } from './v48-decision'
import { v48Acknowledged, v48StreamChanges } from './v48-streams'
import { acknowledgment, initialNames, openFor, prepare, stamp, v48Cut } from './v48.test-support'

const outage = { inference: null, unavailable: JevFailure.Timeout, status: null } as const

test('property: v48 release-before-add keeps every observed reservation under one IEX limit', () => {
  checkProperty(
    'v48-iex-ack',

    fc.property(
      fc.uniqueArray(fc.constantFrom('TSLA', 'AMD', 'SHOP', 'VRTX', 'LRCX', 'COIN'), { maxLength: 5 }),
      fc.integer({ min: -10, max: 60010 }),
      (targets, delay) => {
        const since = Date.parse('2026-11-27T14:45:00.000Z')
        const active = new Set(initialNames)
        const changes = v48StreamChanges(initialNames, [...leaders, ...targets], 15, [], [])
        expect(changes.length).toBeLessThanOrEqual(2)
        if (changes.length === 2) expect(changes.map((c) => c.action)).toEqual(['unsubscribe', 'subscribe'])
        for (const change of changes) {
          expect(change.bars).toEqual(change.quotes)
          expect(change.bars).toEqual(change.trades)
          for (const name of change.bars) {
            if (change.action === 'subscribe') active.add(name)
            else expect(active.delete(name)).toBe(true)
          }
          expect(new Set(change.expected)).toEqual(active)
          expect(active.size).toBeLessThanOrEqual(10)
          expect(leaders.every((s) => active.has(s))).toBe(true)
          const ack = acknowledgment(change.expected, new Date(since + delay).toISOString())
          expect(v48Acknowledged(change, ack, since, since + 60000)).toBe(delay >= 0 && delay < 60000)
          expect(v48Acknowledged(change, { ...ack, trades: [] }, since, since + 60000)).toBe(false)
        }
        expect(targets.every((name) => active.has(name))).toBe(true)
      },
    ),
  )
})

test('property: v48 never backdates a print or admits an expired or incompletely acknowledged cohort', () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const dispatchAt = cut.source.observedAt
  const proposal = Result.getOrThrow(replayIntradayEntries(prepared.entries!, outage))
  const changes = v48Rotation(prepared, proposal)
  expect(changes).toHaveLength(2)
  const readback = openFor(cut)
  checkProperty(
    'v48-open-clock',
    fc.property(
      fc.integer({ min: 0, max: 61000 }),
      fc.integer({ min: -5000, max: 5000 }),
      fc.integer({ min: 0, max: 2 }),
      (elapsed, offset, count) => {
        const finishedAt = stamp(dispatchAt, 0, elapsed)
        const acknowledgments = changes.slice(0, count).map((change) => acknowledgment(change.expected, dispatchAt))
        const printAt = stamp(dispatchAt, 0, offset)
        const firstPrints = readback.firstPrints.map((p) => ({ ...p, occurredAt: printAt, receivedAt: printAt }))
        const open = count === 2 ? { ...readback, firstPrints } : null
        const { decision } = Result.getOrThrow(
          completeV48Decision(
            prepared,
            {
              dispatchAt,
              assessedAt: dispatchAt,
              finishedAt,
              acknowledgments,
              open,
              jev: outage,
            },
            proposal,
          ),
        )
        const age = Date.parse(firstPrints[0]!.occurredAt) - Date.parse(readback.quotes[0]!.event_at)
        const valid =
          offset >= 0 &&
          offset <= elapsed &&
          age <= protocol.spread.maximumQuoteAgeMs &&
          Date.parse(finishedAt) - Date.parse(readback.quotes[0]!.event_at) <= protocol.spread.maximumQuoteAgeMs &&
          count === 2 &&
          finishedAt < prepared.document.deadline
        expect(decision.status === 'admitted').toBe(valid)
        expect(Object.keys(decision.targetWeights).length > 0).toBe(valid)
        expect(v48Budget(prepared, finishedAt) > 0).toBe(finishedAt < prepared.document.deadline)
      },
    ),
  )
})

test('property: v48 paired reservations never release working exposure or overfund a name, hedge or gross cap', () => {
  const prepared = prepare(v48Cut(1, 9)).entries!
  checkProperty(
    'v48-held-qqq',
    fc.property(
      fc.integer({ min: 0, max: 2000 }),
      fc.integer({ min: 0, max: 2000 }),
      fc.integer({ min: 0, max: 16000 }),
      fc.integer({ min: 0, max: 6 }),
      (working, hedge, remaining, availableSlots) => {
        const grossCapBps = working + hedge + remaining
        const exposure = [
          { symbol: 'QQQ', weightBps: hedge },
          { symbol: 'TSLA', weightBps: working },
        ]
        const account = { ...prepared.account, exposure, grossCapBps, availableSlots }
        const allocation = Result.getOrThrow(replayIntradayEntries({ ...prepared, account }, outage))
        const added = allocation.entries.reduce((sum, entry) => sum + entry.weightBps, 0)
        expect(allocation.entries.length).toBeLessThanOrEqual(availableSlots)
        expect(allocation.grossBps).toBe(working + hedge + added * 2)
        expect(allocation.grossBps).toBeLessThanOrEqual(grossCapBps)
        expect(hedge + added).toBeLessThanOrEqual(protocol.perNameBps)
        for (const { decision, weightBps, qqqWeightBps } of allocation.entries) {
          expect(qqqWeightBps).toBe(-weightBps)
          expect(weightBps + (decision.candidate.symbol === 'TSLA' ? working : 0)).toBeLessThanOrEqual(
            protocol.perNameBps,
          )
        }
      },
    ),
  )
})
