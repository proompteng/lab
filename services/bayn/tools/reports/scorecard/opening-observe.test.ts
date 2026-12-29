import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { normalizeMarketCalendarResult } from '@/src/broker/alpaca/normalizers'
import { canonicalHashV1Result } from '@/src/hash'
import { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } from '@/src/jev/native.test-support'
import { makeJevObservation } from '@/src/jev/observation'
import { JevPurpose } from '@/src/jev/portfolio'
import { candidateJevProtocolV59Document } from '@/src/jev/protocol'
import { makeV59Response, v59SessionFixture } from '@/src/jev/v59-xenon-cutover.test-support'
import { makeIntradayMomentumTestSnapshot } from '@/src/strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '@/src/testing/streaming-market-fixture'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import { historyDigest, type OpeningCapture } from '@/tools/multi-account-daily-sleeves/opening-capture'
import { jevPrograms } from './jev-cohort'
import { readOpeningObserve, replayOpeningCut } from './opening-observe'

const setup = () => {
  const date = '2026-09-04'
  const open = Date.parse(date + 'T13:30:00Z')
  const observedAt = new Date(open + 121000).toISOString()
  const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt))
  const account = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
  const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
  const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1000))
  const { snapshot } = streamingFixtureFromRaw(
    { ...raw, bars: raw.bars.map((bar) => ({ ...bar, close: 100.2, volume: 5000 })) },
    query,
  )
  const draft = nativeJevCycleDraft(protocol, streamingFixtureRequest().calendar, account, 'a'.repeat(64))
  const { contentHash, payload } = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      ...v59SessionFixture(query.candidateSymbols, account, observedAt, open, true),
    }),
  )
  const row = {
    cycle: payload.cycleId,
    hash: contentHash,
    observedAt: new Date(observedAt),
    strategyProtocol: jevPrograms.JEV_V59.strategyProtocol,
    payload,
  }
  const history = {
    calendar: Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          { date: '2026-09-03', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
          { date, open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
        ],
        { start: '2026-09-03', end: date },
      ),
    ),
    prior: query.candidateSymbols.map((symbol) => ({
      symbol,
      minute: -1,
      open: 99,
      close: 99,
      high: 100,
      low: 98,
      volume: 1000,
      eventAt: '2026-09-03T16:59:00.000Z',
      ingested: open - 300000,
      final: true,
    })),
  }
  const capture = {
    status: 'READY' as const,
    sessionDate: date,
    sourceRevision: 'f'.repeat(40),
    history,
    historyHash: historyDigest(history),
  }
  const read = (rows: readonly unknown[], prior?: OpeningCapture, accountId = account) =>
    Effect.runPromise(
      readOpeningObserve(
        postgresQueryFixture(() => Effect.succeed(rows)),
        accountId,
        date,
        prior,
      ),
    )
  return { capture, row, read, account, date }
}

test('the sealed observation binds ranked legs and candidate chart hashes with no inferred admission', async () => {
  const { capture, row, read } = setup()
  const report = await read([row], capture)
  const { contentHash, ...material } = report
  expect(contentHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  const cut = report.cuts[0]
  expect(cut).toMatchObject({
    status: 'UNKNOWN',
    observationHash: row.hash,
    admission: { status: 'UNKNOWN', exposure: null },
  })
  if (cut?.status !== 'UNKNOWN') throw new Error('Expected candidate report')
  expect(cut.hedge).toBeTruthy()
  expect(cut.charts.length).toBeGreaterThan(1)
  for (const chart of cut.charts) {
    expect(chart.priorCount).toBe(1)
    expect(chart.requestHash).not.toBe(chart.controlRequestHash)
    const decision = cut.admission.decisions.find((d) => d.symbol === chart.symbol)
    expect(decision?.reason).toBe('MISSING_RECEIPT')
    expect(decision?.requestHash).toHaveLength(64)
    expect(decision?.requestHash).not.toBe(chart.requestHash)
  }
  expect(JSON.stringify(report)).not.toContain('pngBase64')
  expect(await read([row], capture)).toEqual(report)
})

test('invalid evidence, an unbound account and missing prior capture cannot produce an admission', async () => {
  const { capture, row, read } = setup()
  expect((await read([row, row, row, row], capture)).status).toBe('EXCESS_OBSERVATIONS')
  expect((await read([], capture)).status).toBe('NO_OBSERVATIONS')
  expect((await read([row])).cuts[0]?.status).toBe('MISSING_CAPTURE')
  expect((await read([row], { ...capture, historyHash: 'e'.repeat(64) })).cuts[0]?.status).toBe('INVALID_CAPTURE')
  expect((await read([{ ...row, hash: '0'.repeat(64) }], capture)).cuts[0]?.status).toBe('INVALID_OBSERVATION')
  expect((await read([row], capture, 'foreign')).cuts[0]?.status).toBe('INVALID_OBSERVATION')
  expect(
    (await read([{ ...row, strategyProtocol: jevPrograms.JEV_V58.strategyProtocol }], capture)).cuts[0]?.status,
  ).toBe('INVALID_OBSERVATION')
  const history = {
    ...capture.history,
    prior: capture.history.prior.map((b) => ({ ...b, ingested: row.observedAt.getTime() })),
  }
  expect((await read([row], { ...capture, history, historyHash: historyDigest(history) })).cuts[0]?.status).toBe(
    'INVALID_CAPTURE',
  )
})

test('an unavailable observation store does not fail the official daily report', async () => {
  const sql = postgresQueryFixture(() => Effect.fail('read failed'))
  expect(await Effect.runPromise(readOpeningObserve(sql, 'paper', '2026-12-21'))).toMatchObject({
    status: 'UNAVAILABLE',
    mode: 'OBSERVE_ONLY',
    cuts: [],
    grantsLiveCapitalAuthority: false,
  })
})

test('offline replay accepts only complete receipts for the new candidate, with matching response digests', () => {
  const { capture, row, account, date } = setup()
  const initial = replayOpeningCut(account, date, row, capture)
  if (initial.status !== 'UNKNOWN') throw new Error('missing study requests')
  const receipts = initial.inputs.map(({ request, requestHash }) => {
    const raw = makeV59Response(request)
    const { xenon_catalyst_confirmed: xenon_opening_support, ...rest } = raw.answers
    const response = { ...raw, answers: { ...rest, xenon_opening_support } }
    return { requestHash, response, responseHash: Result.getOrThrow(canonicalHashV1Result(response)) }
  })
  expect(replayOpeningCut(account, date, row, capture, receipts).status).toBe('OBSERVED')
  expect(replayOpeningCut(account, date, row, capture, receipts.slice(1)).status).toBe('UNKNOWN')
  expect(replayOpeningCut(account, date, row, capture, [...receipts, receipts[0]!]).status).toBe('UNKNOWN')
  expect(
    replayOpeningCut(
      account,
      date,
      row,
      capture,
      receipts.map((r) => ({ ...r, responseHash: 'b'.repeat(64) })),
    ).status,
  ).toBe('UNKNOWN')
})
