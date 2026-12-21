import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Redacted, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { AuditInput } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { buildScorecard, Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { runWeeklyAttribution } from '@/tools/reports/weekly-attribution/bayn-weekly-attribution-report'
import {
  AttributionStatus,
  buildWeeklyAttributionReport,
  buildWeeklyKnowledgeDelta,
  renderWeeklyAttributionJson,
  renderWeeklyAttributionMarkdown,
} from '@/tools/reports/weekly-attribution/weekly-attribution-report'

const intradayId = '11111111-1234-4234-8123-000000000001'
const sha = 'a'.repeat(64)
const commit = 'c'.repeat(40)
const secret = 'sk-proj-SYNTHETIC_private_key_123456'
const email = 'operator@example.test'
const dates = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'] as const
const at = (date: string, time: string) => `${date}T${time}:00.000Z`
const usdMicros = (usd: number) => String(Math.round(usd * 1_000_000))
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

type Session = typeof AuditInput.fields.sessions.value.Type
const auditSession = (date: Session['date'], netUsd: number, slipBps: number): Session => {
  const entryPriceAtoms = 100_000_000_000 + Math.round(slipBps * 10_000_000)
  const grossMicros = netUsd * 1_000_000 + 100_000
  const exitPrice = Math.round(entryPriceAtoms / 1000) + grossMicros / 10
  const quantityAtoms = '10000000000'
  const order = {
    parentId: null,
    symbol: 'QQQ',
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms,
    stopMicros: null,
    protective: false,
  }
  const fill = { symbol: 'QQQ', quantityAtoms, feeMicros: '20000' }
  return {
    date,
    asOf: at(date, '21:35'),
    expectedSession: null,
    dayStartAt: at(date, '05:00'),
    calendar: { openAt: at(date, '14:30'), closeAt: at(date, '21:00') },
    openingEquityMicros: usdMicros(20_000),
    openingPositions: [],
    positionMarks: [],
    reconciliation: {
      at: at(date, '21:31'),
      positionsAt: at(date, '21:30'),
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    postedFeeDebitMicros: '60000',
    pendingFees: 0,
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    market: { bars: [], quotes: [] },
    controller: [
      {
        id: 'healthy',
        at: at(date, '15:00'),
        noAdmissibleCut: false,
        closeMarketDataUnavailable: false,
        closeWindowExpired: false,
      },
    ],
    entries: [
      {
        id: secret,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        sleeve: IntradayAlphaPhase.NoiseAreaTrend,
        quantityAtoms,
        signalMicros: '100000000',
        referenceMicros: '100000000',
        holdMinutes: 65,
      },
    ],
    orders: [
      {
        ...order,
        id: email,
        entryId: secret,
        side: OrderSide.Buy,
        openedAt: at(date, '15:00'),
        terminalAt: at(date, '15:01'),
        limitMicros: '101000000',
        exitReferenceMicros: null,
      },
      {
        ...order,
        id: 'exit-order',
        entryId: null,
        side: OrderSide.Sell,
        openedAt: at(date, '15:30'),
        terminalAt: at(date, '15:31'),
        limitMicros: String(exitPrice),
        exitReferenceMicros: String(exitPrice),
      },
    ],
    fills: [
      {
        ...fill,
        id: 'entry-fill',
        orderId: email,
        at: at(date, '15:01'),
        side: OrderSide.Buy,
        priceAtoms: String(entryPriceAtoms),
        realizedMicros: '0',
      },
      {
        ...fill,
        id: 'exit-fill',
        orderId: 'exit-order',
        at: at(date, '15:31'),
        side: OrderSide.Sell,
        priceAtoms: `${exitPrice}000`,
        realizedMicros: String(grossMicros),
      },
    ],
  }
}

const fixture = (count: number = dates.length, slipBps = 1) => {
  const audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: dates.slice(0, count).map((date, i) => auditSession(date, 20 * (i + 1), slipBps)),
  })
  return {
    audit,
    accountEvidence: {
      schemaVersion: 'bayn.weekly-attribution-evidence.v1',
      intraday: { accountId: intradayId, auditSha256: hash(audit) },
    },
  }
}

const jevAudit = (date: Session['date'], slipBps: number, sleeve: keyof typeof jevPrograms): Session => {
  const source = auditSession(date, 20, slipBps)
  const symbol = sleeve === 'JEV_V51' ? 'AAPL' : 'MU'
  return {
    ...source,
    entries: source.entries.map((entry) => ({
      ...entry,
      sleeve,
      symbol,
      holdMinutes: jevPrograms[sleeve].protocol.maximumHoldingMinutes,
    })),
    orders: source.orders.map((order) => ({ ...order, symbol })),
    fills: source.fills.map((fill) => ({ ...fill, symbol })),
  }
}

const rejects = (input: unknown, kind: string) => {
  const result = buildWeeklyAttributionReport(input)
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(Redacted.value(result.failure.cause)).toMatchObject({ kind })
}

test.each(['JEV_V49', 'JEV_V50', 'JEV_V51', 'JEV_V52', 'JEV_V53', 'JEV_V54', 'JEV_V55'] as const)(
  'preserves settled %s returns and keeps daily slippage separate from B0 qualification',
  (cohort) => {
    const program = jevPrograms[cohort]
    const other =
      cohort === 'JEV_V49'
        ? 'JEV_V50'
        : cohort === 'JEV_V50'
          ? 'JEV_V49'
          : cohort === 'JEV_V51'
            ? 'JEV_V52'
            : cohort === 'JEV_V52'
              ? 'JEV_V53'
              : cohort === 'JEV_V53'
                ? 'JEV_V54'
                : cohort === 'JEV_V54'
                  ? 'JEV_V55'
                  : 'JEV_V54'
    const input = fixture(2)
    input.audit = analyzeProfitability({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [jevAudit(dates[0], 4, cohort), jevAudit(dates[1], 6, cohort)],
    })
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    const scorecard = Result.getOrThrow(
      buildScorecard(
        { intraday: [{ ...input.audit, sessions: [input.audit.sessions[0]] }] },
        {
          intradayAccountId: intradayId,
          date: dates[0],
          strategyProtocol: program.strategyProtocol,
        },
      ),
    )
    const report = Result.getOrThrow(buildWeeklyAttributionReport({ ...input, scorecard }))
    expect(report.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 1 })
    expect(report.accounts.intraday).toMatchObject({
      netPnlMicros: '40000000',
      status: AttributionStatus.Watch,
      slippage: { cohort, samples: 2, meanBps: 5, medianBps: null, budgetBps: null, status: AttributionStatus.Watch },
    })
    const markdown = renderWeeklyAttributionMarkdown(report)
    expect(markdown).toContain(program.label)
    expect(markdown).not.toContain(jevPrograms[other].label)
    expect(markdown).not.toContain('B0')
    expect(Result.isFailure(buildWeeklyKnowledgeDelta(report, commit))).toBe(true)
    expect(
      Result.isFailure(
        buildWeeklyAttributionReport({ ...input, scorecard: { ...scorecard, QUALIFICATION_GATE: Gate.Pass } }),
      ),
    ).toBe(true)

    const wrongProtocol = {
      ...scorecard,
      intraday: {
        ...scorecard.intraday,
        slippage: { ...scorecard.intraday.slippage, strategyProtocol: jevPrograms[other].strategyProtocol },
      },
    }
    expect(Result.isFailure(buildWeeklyAttributionReport({ ...input, scorecard: wrongProtocol }))).toBe(true)

    input.audit.sessions[1] = analyzeProfitability({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [jevAudit(dates[1], 6, other)],
    }).sessions[0]
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    rejects(input, 'MixedJevProtocols')
    input.audit.sessions[1] = fixture(2).audit.sessions[1]
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    const mixed = Result.getOrThrow(buildWeeklyAttributionReport(input))
    expect(mixed.accounts.intraday.status).toBe(AttributionStatus.Breach)
    expect(mixed.accounts.intraday.netPnlMicros).toBeNull()
  },
)

test('rolls up five aligned intraday sessions with Sharpe, drawdown, and slippage', () => {
  const report = Result.getOrThrow(buildWeeklyAttributionReport(fixture()))
  const { intraday } = report.accounts
  expect(report.week.sessions).toEqual([...dates])
  expect(report.status).toBe(AttributionStatus.Qualifying)
  expect(intraday.netPnlMicros).toBe('300000000')
  expect(intraday.annualizedSharpe).toBeCloseTo((Math.sqrt(252) * 0.003) / Math.sqrt(0.0000025), 8)
  expect(intraday.maxDrawdown).toBe(0)
  expect(intraday.slippage).toEqual({
    status: AttributionStatus.Qualifying,
    meanBps: 1,
    medianBps: 1,
    budgetBps: 2.5,
    complete: true,
    samples: 5,
  })
})

test('uses raw round trips to detect a >2.5 bp breach that would round down in the audit summary', () => {
  const input = fixture(1, 2.5000001)
  expect(input.audit.sessions[0].slippageGate.meanBps).toBe(2.5)
  const result = Result.getOrThrow(buildWeeklyAttributionReport(input))
  expect(result.status).toBe(AttributionStatus.Breach)
  expect(result.accounts.intraday.slippage.status).toBe(AttributionStatus.Breach)
  expect(result.accounts.intraday.slippage.meanBps).toBeGreaterThan(2.5)
  const atBudget = Result.getOrThrow(buildWeeklyAttributionReport(fixture(1, 2.5)))
  expect(atBudget.accounts.intraday.slippage.status).toBe(AttributionStatus.Watch)
  expect(atBudget.accounts.intraday.status).toBe(AttributionStatus.Breach)
})

test('unbound audit stays Watch without qualifying', () => {
  const { audit } = fixture(2)
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ audit }))
  expect(report.status).toBe(AttributionStatus.Watch)
  expect(report.accounts.intraday.identityBound).toBe(false)
})

test('rejects mismatched audit digest attestation', () => {
  const input = fixture(2)
  rejects(
    {
      ...input,
      accountEvidence: { ...input.accountEvidence, intraday: { accountId: intradayId, auditSha256: sha } },
    },
    'AuditBindingMismatch',
  )
})

test('renders deterministic JSON and Markdown and includes a hash-matched daily scorecard', () => {
  const input = fixture()
  const scorecard = Result.getOrThrow(buildScorecard({ intraday: [input.audit] }))
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ ...input, scorecard }))
  const markdown = renderWeeklyAttributionMarkdown(report)
  expect(report.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 5 })
  expect(markdown).toContain('#1 Intraday v3 (QQQ + SMH)')
  expect(markdown).toContain('**QUALIFYING**')
  rejects(
    {
      ...input,
      scorecard: { ...scorecard, sessions: scorecard.sessions.map((row) => ({ ...row, auditSessionSha256: sha })) },
    },
    'ScorecardBindingMismatch',
  )
})

test('projects only verified aggregate rules and rejects an invalid provenance commit', () => {
  const input = fixture()
  const report = Result.getOrThrow(buildWeeklyAttributionReport(input))
  const delta = Result.getOrThrow(buildWeeklyKnowledgeDelta(report, commit))
  expect(delta).toMatchObject({
    kind: 'knowledge-delta',
    version: 1,
    sourceCommit: commit,
    verificationNote: expect.any(String),
  })
  expect(delta.rules.map(({ name }) => name)).toEqual(['Bayn B0 round-trip slippage, week of 2026-12-07'])
  for (const sensitive of [secret, email, intradayId, sha]) {
    expect(JSON.stringify(delta)).not.toContain(sensitive)
    expect(renderWeeklyAttributionJson(report)).not.toContain(sensitive)
  }
  const noVerifiedEvidence = Result.getOrThrow(buildWeeklyAttributionReport({ audit: input.audit }))
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(noVerifiedEvidence, commit))).toBe(true)
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(report, secret))).toBe(true)
  expect(
    Result.isFailure(buildWeeklyKnowledgeDelta({ ...report, week: { ...report.week, start: secret } }, commit)),
  ).toBe(true)
})

test('CLI emits a private proposal, refuses to overwrite, and rejects malformed JSON/schema before output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bayn-weekly-'))
  try {
    const input = fixture(1)
    const audit = join(dir, 'audit.json')
    const accountEvidence = join(dir, 'account-evidence.json')
    const delta = join(dir, 'knowledge-delta.json')
    const cli = join(import.meta.dir, 'bayn-weekly-attribution-report.ts')
    const args = ['--audit', audit, '--account-evidence', accountEvidence, '--format', 'json']
    const run = (output: string) =>
      Bun.spawnSync([process.execPath, cli, ...args, '--emit-knowledge-delta', output, '--source-commit', commit])
    await writeFile(audit, JSON.stringify(input.audit))
    await writeFile(accountEvidence, JSON.stringify(input.accountEvidence))

    const success = run(delta)
    expect(success.exitCode).toBe(0)
    expect(success.stdout.toString()).toContain('bayn.weekly-attribution-report.v2')
    const proposal = await readFile(delta, 'utf8')
    expect(proposal).toContain('knowledge-delta')
    expect(proposal).not.toContain(secret)
    expect((await stat(delta)).mode & 0o777).toBe(0o600)

    expect(run(delta).exitCode).not.toBe(0)
    expect(await readFile(delta, 'utf8')).toBe(proposal)
    expect(run(audit).exitCode).not.toBe(0)
    expect(await readFile(audit, 'utf8')).toBe(JSON.stringify(input.audit))

    const invalidPath = join(dir, 'must-not-write.json')
    for (const corrupt of [`{"broken":"${secret}`, JSON.stringify({ ...input.audit, [secret]: email })]) {
      await writeFile(audit, corrupt)
      const failed = run(invalidPath)
      const logs = failed.stdout.toString() + failed.stderr.toString()
      expect(failed.exitCode).not.toBe(0)
      expect(logs).not.toContain(secret)
      expect(logs).not.toContain(email)
      expect(logs).not.toContain(dir)
      expect(await Bun.file(invalidPath).exists()).toBe(false)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('interrupts outstanding reads, runs their finalizer once, and leaves defects in the defect channel', async () => {
  const args = ['--audit', 'one.json']
  let cleaned = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const fiber = yield* runWeeklyAttribution(args).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    cleaned++
                  }),
                ),
              ),
          }),
        ),
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }),
  )
  expect(cleaned).toBe(1)
  const defect = new Error('read defect')
  const exit = await Effect.runPromiseExit(
    runWeeklyAttribution(args).pipe(
      Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ readFileString: () => Effect.die(defect) })),
    ),
  )
  expect(Exit.isFailure(exit) && Result.getOrThrow(Cause.findDefect(exit.cause))).toBe(defect)
})
