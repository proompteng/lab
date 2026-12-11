import { readFileSync } from 'node:fs'
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { MarketCalendarResponseSchema } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { qualificationCalendar } from '../../system-assessment/calendar'
import { IsoDateSchema } from '../../schemas'
import {
  activeNativeArrivalCaptureWindow,
  hasRemainingNativeArrivalCaptureWindows,
  nextNativeArrivalCaptureWindow,
  parseNativeArrivalCaptureWindows,
  resolveNativeArrivalCaptureWindows,
  validateNativeArrivalCaptureWindows,
} from './native-arrival-schedule'

const enrolledBrokerCalendarEntries = [
  { close: '16:00', date: '2026-12-14', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-15', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-16', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-17', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-18', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-21', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-22', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-23', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '13:00', date: '2026-12-24', open: '09:30', session_close: '1700', session_open: '0400' },
  { close: '16:00', date: '2026-12-28', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-29', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-30', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2026-12-31', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-04', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-05', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-06', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-07', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-08', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-11', open: '09:30', session_close: '2000', session_open: '0400' },
  { close: '16:00', date: '2027-01-12', open: '09:30', session_close: '2000', session_open: '0400' },
] as const

test('parses strictly ordered disjoint bounded UTC windows and enforces exact half-open boundaries', () => {
  const parsed = Result.getOrThrow(
    parseNativeArrivalCaptureWindows(`
      2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z,
      2026-12-15T12:45:00.000Z/2026-12-15T22:05:00.000Z
    `),
  )
  expect(parsed).toEqual([
    { startAt: '2026-12-14T12:45:00.000Z', until: '2026-12-14T22:05:00.000Z' },
    { startAt: '2026-12-15T12:45:00.000Z', until: '2026-12-15T22:05:00.000Z' },
  ])
  const resolved = Result.getOrThrow(resolveNativeArrivalCaptureWindows({ windows: parsed }))
  if (resolved === undefined) throw new Error('Expected resolved capture windows')

  const day1Start = Date.parse('2026-12-14T12:45:00.000Z')
  const day1End = Date.parse('2026-12-14T22:05:00.000Z')
  const day2Start = Date.parse('2026-12-15T12:45:00.000Z')
  const day2End = Date.parse('2026-12-15T22:05:00.000Z')

  expect(activeNativeArrivalCaptureWindow(resolved, day1Start - 1)).toBeUndefined()
  expect(nextNativeArrivalCaptureWindow(resolved, day1Start - 1)?.startMs).toBe(day1Start)
  expect(hasRemainingNativeArrivalCaptureWindows(resolved, day1Start - 1)).toBe(true)

  expect(activeNativeArrivalCaptureWindow(resolved, day1Start)?.untilMs).toBe(day1End)
  expect(activeNativeArrivalCaptureWindow(resolved, day1End - 1)?.untilMs).toBe(day1End)

  // Overnight off-window gap: no capture, next window points to day 2.
  expect(activeNativeArrivalCaptureWindow(resolved, day1End)).toBeUndefined()
  expect(activeNativeArrivalCaptureWindow(resolved, Date.parse('2026-12-15T03:00:00.000Z'))).toBeUndefined()
  expect(nextNativeArrivalCaptureWindow(resolved, day1End)?.startMs).toBe(day2Start)
  expect(hasRemainingNativeArrivalCaptureWindows(resolved, day1End)).toBe(true)

  // Day 2 active and final expiry.
  expect(activeNativeArrivalCaptureWindow(resolved, day2Start)?.untilMs).toBe(day2End)
  expect(activeNativeArrivalCaptureWindow(resolved, day2End)).toBeUndefined()
  expect(nextNativeArrivalCaptureWindow(resolved, day2End)).toBeUndefined()
  expect(hasRemainingNativeArrivalCaptureWindows(resolved, day2End)).toBe(false)
})

test('rejects continuous multi-day dumps, overlapping/adjacent windows, malformed instants, and boundary conflicts', () => {
  for (const invalid of [
    '',
    '   ',
    '2026-12-14T12:45:00.000Z',
    '2026-12-14T12:45:00.000Z/',
    '/2026-12-14T22:05:00.000Z',
    '2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z,',
    '2026-12-14T12:45:00Z/2026-12-14T22:05:00.000Z',
    '2026-12-14T12:45:00.000Z / 2026-12-14T22:05:00.000Z',
    '2026-12-14T22:05:00.000Z/2026-12-14T22:05:00.000Z',
    '2026-12-14T22:05:00.000Z/2026-12-14T12:45:00.000Z',
    // > 24h single window (e.g. continuous multi-day or whole-month dump) is rejected.
    '2026-12-14T12:45:00.000Z/2026-12-15T12:45:00.001Z',
    '2026-12-14T12:45:00.000Z/2027-01-12T22:05:00.000Z',
    // Zero-gap adjacent windows are rejected.
    '2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z,2026-12-14T22:05:00.000Z/2026-12-15T22:05:00.000Z',
    // Overlapping windows are rejected.
    '2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z,2026-12-14T21:00:00.000Z/2026-12-15T22:05:00.000Z',
    // Unordered windows are rejected.
    '2026-12-15T12:45:00.000Z/2026-12-15T22:05:00.000Z,2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z',
  ]) {
    expect(Result.isFailure(parseNativeArrivalCaptureWindows(invalid))).toBe(true)
  }

  expect(Result.isFailure(validateNativeArrivalCaptureWindows([]))).toBe(true)
  expect(
    Result.isFailure(
      resolveNativeArrivalCaptureWindows({
        until: '2026-12-10T22:05:00.000Z',
        windows: [{ startAt: '2026-12-14T12:45:00.000Z', until: '2026-12-14T22:05:00.000Z' }],
      }),
    ),
  ).toBe(true)

  // Generic window schedule supports arbitrary shorter extended early closes (not hardcoded to 22:05Z).
  const customShortClose = Result.getOrThrow(
    normalizeMarketCalendarResult(
      Schema.decodeUnknownSync(MarketCalendarResponseSchema)([
        { date: '2026-12-24', open: '09:30', close: '13:00', session_open: '0400', session_close: '1400' },
      ]),
      {
        start: Schema.decodeUnknownSync(IsoDateSchema)('2026-12-24'),
        end: Schema.decodeUnknownSync(IsoDateSchema)('2026-12-24'),
      },
    ),
  )
  expect(customShortClose.sessions[0]).toEqual({
    date: '2026-12-24',
    openAt: '2026-12-24T13:00:00.000Z',
    closeAt: '2026-12-24T19:00:00.000Z',
  })
  const shortWindow = Result.getOrThrow(
    parseNativeArrivalCaptureWindows('2026-12-24T12:45:00.000Z/2026-12-24T19:05:00.000Z'),
  )
  expect(shortWindow).toEqual([{ startAt: '2026-12-24T12:45:00.000Z', until: '2026-12-24T19:05:00.000Z' }])
})

test('PAPER execution-controller GitOps windows match Bayn native calendar bounds for all 20 enrolled sessions including Dec 24 early close and holidays', () => {
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      Schema.decodeUnknownSync(MarketCalendarResponseSchema)(enrolledBrokerCalendarEntries),
      {
        start: Schema.decodeUnknownSync(IsoDateSchema)('2026-12-14'),
        end: Schema.decodeUnknownSync(IsoDateSchema)('2027-01-12'),
      },
    ),
  )
  const native = Result.getOrThrow(qualificationCalendar(calendar, 'NATIVE'))
  const regular = Result.getOrThrow(qualificationCalendar(calendar, 'REGULAR_SESSION'))
  expect(native.sessions).toHaveLength(20)
  expect(regular.sessions).toHaveLength(20)

  // Verify Christmas Eve 2026-12-24 explicitly: RTH closes early at 18:00Z while Bayn native IEX closes at 22:00Z.
  const dec24Regular = regular.sessions.find((session) => session.sessionDate === '2026-12-24')
  const dec24Native = native.sessions.find((session) => session.sessionDate === '2026-12-24')
  expect(dec24Regular).toEqual({
    sessionDate: '2026-12-24',
    openAt: '2026-12-24T14:30:00.000Z',
    closeAt: '2026-12-24T18:00:00.000Z',
  })
  expect(dec24Native).toEqual({
    sessionDate: '2026-12-24',
    openAt: '2026-12-24T13:00:00.000Z',
    closeAt: '2026-12-24T22:00:00.000Z',
  })

  // Extract configured BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS directly from owning PAPER GitOps manifest.
  const manifestText = readFileSync(
    new URL('../../../../../argocd/applications/bayn/execution-controller.yaml', import.meta.url),
    'utf8',
  )
  expect(manifestText).not.toContain('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL')
  const match = /- name: BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS\n\s+value: >-\n((?:\s+\S+\n)+)/.exec(manifestText)
  if (match === null || match[1] === undefined) {
    throw new Error(
      'Expected BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS in argocd/applications/bayn/execution-controller.yaml',
    )
  }
  const configuredRaw = match[1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
  const configured = Result.getOrThrow(parseNativeArrivalCaptureWindows(configuredRaw))
  const resolved = Result.getOrThrow(resolveNativeArrivalCaptureWindows({ windows: configured }))
  if (resolved === undefined) throw new Error('Expected resolved windows')

  // Window 0 explicitly preserves the Dec 10 pilot cutoff at 2026-12-10T22:05:00.000Z.
  expect(configured[0]).toEqual({
    startAt: '2026-12-10T06:00:00.000Z',
    until: '2026-12-10T22:05:00.000Z',
  })
  // Window 1 is an operational recorder rehearsal, not an economic evaluation session.
  expect(configured[1]).toEqual({
    startAt: '2026-12-11T12:45:00.000Z',
    until: '2026-12-11T22:05:00.000Z',
  })
  expect(configured).toHaveLength(22)
  expect(activeNativeArrivalCaptureWindow(resolved, Date.parse('2026-12-11T12:45:00.000Z'))).toBeDefined()
  expect(activeNativeArrivalCaptureWindow(resolved, Date.parse('2026-12-11T22:04:59.999Z'))).toBeDefined()

  // Windows 2..21 match all 20 enrolled native sessions with exact 15m lead-in and 5m completion guard.
  const studyWindows = configured.slice(2)
  expect(studyWindows).toHaveLength(20)
  for (const [index, session] of native.sessions.entries()) {
    const window = studyWindows[index]
    const expectedStart = new Date(Date.parse(session.openAt) - 15 * 60_000).toISOString()
    const expectedUntil = new Date(Date.parse(session.closeAt) + 5 * 60_000).toISOString()
    expect(window).toEqual({ startAt: expectedStart, until: expectedUntil })
  }

  // Verify zero capture during off-session hours, rehearsal boundaries, weekends, Christmas (Dec 25), New Year (Jan 1), and post-cohort.
  for (const excludedInstant of [
    '2026-12-10T22:05:00.000Z', // Dec 10 pilot exact cutoff
    '2026-12-11T12:44:59.999Z', // 1ms before recorder-only rehearsal
    '2026-12-11T22:05:00.000Z', // Recorder-only rehearsal exact cutoff
    '2026-12-12T15:00:00.000Z', // Saturday
    '2026-12-13T15:00:00.000Z', // Sunday
    '2026-12-14T12:44:59.999Z', // 1ms before Mon Dec 14 lead-in
    '2026-12-14T22:05:00.000Z', // Mon Dec 14 exact completion guard
    '2026-12-15T04:00:00.000Z', // Overnight gap
    '2026-12-19T16:00:00.000Z', // Weekend
    '2026-12-25T15:00:00.000Z', // Christmas Day holiday
    '2026-12-26T15:00:00.000Z', // Post-Christmas Saturday
    '2027-01-01T15:00:00.000Z', // New Year's Day holiday
    '2027-01-02T15:00:00.000Z', // Saturday
    '2027-01-12T22:05:00.000Z', // Final cohort cutoff
    '2027-01-13T15:00:00.000Z', // Post-cohort trading day
  ]) {
    expect(activeNativeArrivalCaptureWindow(resolved, Date.parse(excludedInstant))).toBeUndefined()
  }
  expect(hasRemainingNativeArrivalCaptureWindows(resolved, Date.parse('2026-12-11T00:00:00.000Z'))).toBe(true)
  expect(hasRemainingNativeArrivalCaptureWindows(resolved, Date.parse('2027-01-12T22:05:00.000Z'))).toBe(false)
})
