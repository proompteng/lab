import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result, renderCanonicalJsonFailure, sha256 } from '@/src/hash'
import { jevBehaviorHash } from '@/src/jev/protocol'
import { defaultRiskParitySizingPolicy } from '@/src/jev/risk-parity-sizing'
import { intradayInstantNanos } from '@/src/market-data/intraday/time'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import { roundDiv } from '@/src/strategy/execution-model/fixed-point'
import { accountTradingDate } from '@/src/time'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { replayJevDownside } from '@/tools/research/execution/jev-downside-replay'

export const FORWARD_RULES_SCHEMA = 'bayn.jev-forward-rules.v1' as const
export const FORWARD_EVIDENCE_SCHEMA = 'bayn.jev-forward-evidence.v1' as const
export const FORWARD_REPORT_SCHEMA = 'bayn.jev-forward-report.v1' as const

const NANOS_PER_MINUTE = 60_000_000_000n
const BPS_SCALE_MICROS = 1_000_000
const BPS_DENOM_SCALED = 10_000n * BigInt(BPS_SCALE_MICROS)
const MICROS_PER_USD = 1_000_000
const MAX_STRESS_BPS = 1_000
const ACCEPTABLE_SESSION_NET_MICROS = 500_000_000n // >= $500 net in a single session
const STRETCH_SESSION_NET_MICROS = 1_000_000_000n // > $1,000 net in a single session

const buildIdentity = (key: 'JEV_V49' | 'JEV_V50') => {
  const { cohort, label, protocol, strategyProtocol } = jevPrograms[key]
  return {
    cohort,
    label,
    schemaVersion: protocol.schemaVersion,
    model: protocol.model,
    behaviorHash: jevBehaviorHash,
    parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
    strategyProtocol,
    candidateSymbols: protocol.candidateSymbols,
  } as const
}

export const compiledJevForwardIdentities = {
  JEV_V49: buildIdentity('JEV_V49'),
  JEV_V50: buildIdentity('JEV_V50'),
} as const

type CohortKey = keyof typeof compiledJevForwardIdentities

export type ForwardComparisonErrorCode =
  | 'SCHEMA_ERROR'
  | 'LOOKAHEAD_VIOLATION'
  | 'DUPLICATE_SESSION_DATE'
  | 'UNSUPPORTED_PROTOCOL_MIXING'
  | 'INCOMPLETE_COVERAGE'
  | 'ILL_DEFINED_EFFECTIVENESS'
  | 'INVENTED_FILL'

export class ForwardComparisonError extends Data.TaggedError('ForwardComparisonError')<{
  readonly code: ForwardComparisonErrorCode
  readonly message: string
  readonly detail: unknown
}> {}

const fail = (
  code: ForwardComparisonErrorCode,
  message: string,
  detail: unknown = null,
): Result.Result<never, ForwardComparisonError> => Result.fail(new ForwardComparisonError({ code, message, detail }))

export const ForwardRulesSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FORWARD_RULES_SCHEMA),
  ruleSetId: StrictNonEmptyStringSchema,
  declaredAt: UtcSourceTimestampSchema,
  minSessions: PositiveIntegerSchema,
  stressBpsPerSide: Schema.NonEmptyArray(PositiveFiniteSchema),
})

export const SessionRecordSchema = Schema.Struct({
  date: IsoDateSchema,
  openingMicros: PositiveIntegerSchema,
  grossMicros: Schema.Int,
  netMicros: Schema.Int,
  fullyReconciled: Schema.Boolean,
  fills: NonNegativeIntegerSchema,
  overnightCashMicros: Schema.NullOr(PositiveIntegerSchema),
})

export const TripEvidenceSchema = Schema.Struct({
  session: IsoDateSchema,
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  openedAt: UtcSourceTimestampSchema,
  decided: UtcSourceTimestampSchema,
  closes: UtcSourceTimestampSchema,
  protocol: Sha256Schema,
  shares: PositiveIntegerSchema,
})

export const ArmEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FORWARD_EVIDENCE_SCHEMA),
  source: Schema.Struct({
    accountId: StrictNonEmptyStringSchema,
    cohort: Schema.Literals(['JEV_V49', 'JEV_V50']),
    protocol: Sha256Schema,
    tapeSha256: Sha256Schema,
  }),
  sessions: Schema.NonEmptyArray(SessionRecordSchema),
  trips: Schema.NonEmptyArray(TripEvidenceSchema),
})

const TapeHeaderSchema = Schema.Struct({
  openingEquityMicros: PositiveIntegerSchema,
  feesMicros: NonNegativeIntegerSchema,
  feed: Schema.Literals(['sip', 'iex']),
  trips: Schema.NonEmptyArray(
    Schema.Struct({
      symbol: SymbolSchema,
      side: Schema.Literals(['LONG', 'SHORT']),
      shares: PositiveIntegerSchema,
      entryMicros: PositiveIntegerSchema,
      exitMicros: PositiveIntegerSchema,
      stopMicros: PositiveIntegerSchema,
      stopLimitMicros: PositiveIntegerSchema,
      openedAt: UtcSourceTimestampSchema,
      activeAt: UtcSourceTimestampSchema,
      closedAt: UtcSourceTimestampSchema,
    }),
  ),
  bars: Schema.Array(Schema.Unknown),
  edges: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})

type ForwardRules = typeof ForwardRulesSchema.Type
type SessionRecord = typeof SessionRecordSchema.Type
type ArmEvidence = typeof ArmEvidenceSchema.Type

export interface ForwardArmInput {
  readonly tape: unknown
  readonly tapeSha256?: string
  readonly evidence: unknown
}

export interface ForwardComparisonRequest {
  readonly rules: unknown
  readonly v49?: ForwardArmInput
  readonly v50?: ForwardArmInput
}

const roundUnsigned = (n: bigint, d: bigint): bigint => Result.getOrThrow(roundDiv(n, d))

const stressCostMicros = (turnoverMicros: bigint, bpsPerSide: number): bigint =>
  roundUnsigned(turnoverMicros * BigInt(Math.round(bpsPerSide * BPS_SCALE_MICROS)), BPS_DENOM_SCALED)

const usd = (micros: bigint): number => {
  const num = Number(micros)
  if (!Number.isSafeInteger(num)) {
    throw new ForwardComparisonError({
      code: 'ILL_DEFINED_EFFECTIVENESS',
      message: 'Monetary total exceeds safe microdollar precision',
      detail: micros.toString(),
    })
  }
  return num / MICROS_PER_USD
}

const breakevenBps = (amountUsd: number, turnoverUsd: number): number | null =>
  turnoverUsd > 0 ? (amountUsd / turnoverUsd) * 10_000 : null

const tripKey = (symbol: string, openedAtNanos: bigint, side: 'LONG' | 'SHORT'): string =>
  `${symbol}\0${openedAtNanos.toString()}\0${side}`

const decodeStrict = <A, I>(
  schema: Schema.Codec<A, I>,
  input: unknown,
  label: string,
): Result.Result<A, ForwardComparisonError> =>
  Schema.decodeUnknownResult(
    schema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) =>
        new ForwardComparisonError({
          code: 'SCHEMA_ERROR',
          message: `Invalid ${label}`,
          detail: String(cause),
        }),
    ),
  )

interface EvaluatedTrip {
  readonly session: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly openedAt: string
  readonly decided: string
  readonly decidedNanos: bigint
  readonly closes: string
  readonly closesNanos: bigint
  readonly shares: number
  readonly entryMicros: bigint
  readonly exitMicros: bigint
  readonly turnoverMicros: bigint
  readonly grossMicros: bigint
  readonly stopRiskMicros: bigint
  readonly cappedShares: number
  readonly cappedEntryMicros: bigint
  readonly cappedExitMicros: bigint
  readonly cappedTurnoverMicros: bigint
  readonly cappedGrossMicros: bigint
}

interface VerifiedSession {
  readonly record: SessionRecord
  readonly postedFeesMicros: bigint
  readonly trips: readonly EvaluatedTrip[]
}

const classifyReplayError = (cause: unknown): ForwardComparisonError => {
  const msg = cause instanceof Error ? cause.message : String(cause)
  if (msg.includes('stop geometry')) {
    return new ForwardComparisonError({ code: 'ILL_DEFINED_EFFECTIVENESS', message: msg, detail: null })
  }
  if (msg.includes('ordered, disjoint') || msg.includes('Duplicate')) {
    return new ForwardComparisonError({ code: 'INVENTED_FILL', message: msg, detail: null })
  }
  return new ForwardComparisonError({ code: 'SCHEMA_ERROR', message: msg, detail: null })
}

const validateArm = (expectedCohort: CohortKey, arm: ForwardArmInput, riskBudgetBps: number) =>
  Result.gen(function* () {
    const downsideReplay = yield* Result.try({
      try: () => replayJevDownside(arm.tape),
      catch: classifyReplayError,
    })
    const tape = yield* decodeStrict(TapeHeaderSchema, arm.tape, `${expectedCohort} tape`)
    const evidence: ArmEvidence = yield* decodeStrict(ArmEvidenceSchema, arm.evidence, `${expectedCohort} evidence`)
    const allow = compiledJevForwardIdentities[expectedCohort]

    if (arm.tapeSha256 !== undefined && arm.tapeSha256 !== evidence.source.tapeSha256) {
      return yield* fail(
        'INCOMPLETE_COVERAGE',
        `${expectedCohort} tapeSha256 does not match evidence.source.tapeSha256`,
        { expected: evidence.source.tapeSha256, actual: arm.tapeSha256 },
      )
    }
    if (evidence.source.cohort !== expectedCohort || evidence.source.protocol !== allow.strategyProtocol) {
      return yield* fail(
        'UNSUPPORTED_PROTOCOL_MIXING',
        `${expectedCohort} source identity does not match compiled ${allow.label} (${allow.model}) allowlist`,
        { expectedProtocol: allow.strategyProtocol, actual: evidence.source },
      )
    }

    const sessionsByDate = new Map<string, SessionRecord>()
    for (const row of evidence.sessions) {
      if (sessionsByDate.has(row.date)) {
        return yield* fail('DUPLICATE_SESSION_DATE', `Duplicate ${expectedCohort} session date ${row.date}`, {
          date: row.date,
        })
      }
      if (!row.fullyReconciled) {
        return yield* fail('INCOMPLETE_COVERAGE', `${expectedCohort} session ${row.date} is not fullyReconciled`, {
          date: row.date,
        })
      }
      const fees = BigInt(row.grossMicros) - BigInt(row.netMicros)
      if (fees < 0n) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `${expectedCohort} session ${row.date} has negative implied posted fees (netMicros > grossMicros)`,
          { date: row.date, grossMicros: row.grossMicros, netMicros: row.netMicros },
        )
      }
      if (
        row.overnightCashMicros !== null &&
        BigInt(row.overnightCashMicros) !== BigInt(row.openingMicros) + BigInt(row.netMicros)
      ) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `${expectedCohort} session ${row.date} overnightCashMicros does not equal openingMicros + netMicros`,
          { date: row.date },
        )
      }
      sessionsByDate.set(row.date, row)
    }

    const sortedRecords = [...evidence.sessions].sort((a, b) => a.date.localeCompare(b.date))
    const totalSessionFees = sortedRecords.reduce((s, r) => s + (BigInt(r.grossMicros) - BigInt(r.netMicros)), 0n)
    if (sortedRecords[0]!.openingMicros !== tape.openingEquityMicros) {
      return yield* fail(
        'INCOMPLETE_COVERAGE',
        `${expectedCohort} openingMicros (${sortedRecords[0]!.openingMicros}) does not match tape openingEquityMicros (${tape.openingEquityMicros})`,
      )
    }
    if (totalSessionFees !== BigInt(tape.feesMicros)) {
      return yield* fail(
        'INCOMPLETE_COVERAGE',
        `${expectedCohort} sum of session posted fees (${totalSessionFees.toString()}) does not match tape feesMicros (${tape.feesMicros})`,
      )
    }

    const tapeByKey = new Map<string, (typeof tape.trips)[number]>()
    for (const trip of tape.trips) {
      tapeByKey.set(tripKey(trip.symbol, intradayInstantNanos(trip.openedAt), trip.side), trip)
    }

    const seenMetaKeys = new Set<string>()
    const tripsByDate = new Map<string, EvaluatedTrip[]>()
    const closesByDate = new Map<string, bigint>()
    let earliestDecidedNanos: bigint | null = null

    for (const meta of evidence.trips) {
      const openedNanos = intradayInstantNanos(meta.openedAt)
      const key = tripKey(meta.symbol, openedNanos, meta.side)
      if (seenMetaKeys.has(key)) {
        return yield* fail('INCOMPLETE_COVERAGE', `Duplicate ${expectedCohort} trip evidence key ${key}`, {
          symbol: meta.symbol,
          openedAt: meta.openedAt,
          side: meta.side,
        })
      }
      seenMetaKeys.add(key)

      const tapeTrip = tapeByKey.get(key)
      if (tapeTrip === undefined) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `Unmatched ${expectedCohort} trip evidence (${meta.symbol}, ${meta.openedAt}, ${meta.side})`,
        )
      }
      if (meta.protocol !== allow.strategyProtocol) {
        return yield* fail(
          'UNSUPPORTED_PROTOCOL_MIXING',
          `Trip (${meta.symbol}, ${meta.openedAt}) protocol does not match compiled ${allow.label} allowlist`,
          { expectedProtocol: allow.strategyProtocol, actualProtocol: meta.protocol },
        )
      }
      if (!allow.candidateSymbols.some((s) => s === meta.symbol)) {
        return yield* fail(
          'UNSUPPORTED_PROTOCOL_MIXING',
          `Trip symbol ${meta.symbol} is outside compiled ${allow.label} candidateSymbols`,
        )
      }
      if (meta.shares !== tapeTrip.shares) {
        return yield* fail(
          'INVENTED_FILL',
          `Trip (${meta.symbol}, ${meta.openedAt}) shares (${meta.shares}) differ from tape (${tapeTrip.shares})`,
        )
      }
      const sessionRecord = sessionsByDate.get(meta.session)
      if (sessionRecord === undefined) {
        return yield* fail('INCOMPLETE_COVERAGE', `Trip references unknown ${expectedCohort} session ${meta.session}`)
      }

      const decidedNanos = intradayInstantNanos(meta.decided)
      const closedNanos = intradayInstantNanos(tapeTrip.closedAt)
      const closesNanos = intradayInstantNanos(meta.closes)
      if (
        accountTradingDate(tapeTrip.openedAt) !== meta.session ||
        accountTradingDate(tapeTrip.closedAt) !== meta.session ||
        accountTradingDate(meta.decided) !== meta.session ||
        accountTradingDate(meta.closes) !== meta.session
      ) {
        return yield* fail(
          'LOOKAHEAD_VIOLATION',
          `Trip (${meta.symbol}, ${meta.openedAt}) timestamps cross outside session ${meta.session}`,
        )
      }
      if (
        decidedNanos > openedNanos ||
        openedNanos >= closedNanos ||
        closedNanos > closesNanos ||
        decidedNanos >= closesNanos
      ) {
        return yield* fail(
          'LOOKAHEAD_VIOLATION',
          `Trip (${meta.symbol}, ${meta.openedAt}) violates causal ordering decided <= openedAt < closedAt <= closes`,
        )
      }
      const priorClose = closesByDate.get(meta.session)
      if (priorClose !== undefined && priorClose !== closesNanos) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `Conflicting session close timestamps inside ${expectedCohort} session ${meta.session}`,
        )
      }
      closesByDate.set(meta.session, closesNanos)
      if (earliestDecidedNanos === null || decidedNanos < earliestDecidedNanos) earliestDecidedNanos = decidedNanos

      const direction = meta.side === 'LONG' ? 1n : -1n
      const shares = BigInt(tapeTrip.shares)
      const entryMicros = BigInt(tapeTrip.entryMicros)
      const exitMicros = BigInt(tapeTrip.exitMicros)
      const stopRiskMicros = direction * (entryMicros - shares * BigInt(tapeTrip.stopMicros))
      const budgetMicros = (BigInt(sessionRecord.openingMicros) * BigInt(riskBudgetBps)) / 10_000n
      const cappedSharesBig = stopRiskMicros > budgetMicros ? (budgetMicros * shares) / stopRiskMicros : shares
      const cappedEntryMicros = roundUnsigned(entryMicros * cappedSharesBig, shares)
      const cappedExitMicros = roundUnsigned(exitMicros * cappedSharesBig, shares)

      const evaluated: EvaluatedTrip = {
        session: meta.session,
        symbol: meta.symbol,
        side: meta.side,
        openedAt: meta.openedAt,
        decided: meta.decided,
        decidedNanos,
        closes: meta.closes,
        closesNanos,
        shares: tapeTrip.shares,
        entryMicros,
        exitMicros,
        turnoverMicros: entryMicros + exitMicros,
        grossMicros: direction * (exitMicros - entryMicros),
        stopRiskMicros,
        cappedShares: Number(cappedSharesBig),
        cappedEntryMicros,
        cappedExitMicros,
        cappedTurnoverMicros: cappedEntryMicros + cappedExitMicros,
        cappedGrossMicros: direction * (cappedExitMicros - cappedEntryMicros),
      }
      const bucket = tripsByDate.get(meta.session)
      if (bucket === undefined) tripsByDate.set(meta.session, [evaluated])
      else bucket.push(evaluated)
    }

    if (seenMetaKeys.size !== tapeByKey.size) {
      return yield* fail(
        'INCOMPLETE_COVERAGE',
        `${expectedCohort} evidence covers ${seenMetaKeys.size}/${tapeByKey.size} tape trips`,
      )
    }

    const sessions: VerifiedSession[] = []
    for (const record of sortedRecords) {
      const trips = tripsByDate.get(record.date) ?? []
      const sumGross = trips.reduce((s, t) => s + t.grossMicros, 0n)
      if (sumGross !== BigInt(record.grossMicros)) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `${expectedCohort} session ${record.date} trip gross (${sumGross.toString()}) differs from grossMicros (${record.grossMicros})`,
        )
      }
      if (trips.length === 0 ? record.fills !== 0 : record.fills < trips.length * 2) {
        return yield* fail(
          'INCOMPLETE_COVERAGE',
          `${expectedCohort} session ${record.date} fills (${record.fills}) inconsistent with ${trips.length} round trips`,
        )
      }
      sessions.push({
        record,
        postedFeesMicros: BigInt(record.grossMicros) - BigInt(record.netMicros),
        trips,
      })
    }

    return {
      identity: allow,
      source: evidence.source,
      feed: tape.feed,
      sessions,
      earliestDecidedNanos: earliestDecidedNanos!,
      downsideReplay,
    }
  })

interface ControlRow {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares: number
  readonly turnoverMicros: bigint
  readonly grossMicros: bigint
}

interface DailyOutcomeRow {
  readonly date: string
  readonly trades: number
  readonly netMicros: bigint
  readonly turnoverMicros: bigint
  readonly stressed1bpMicros: bigint
}

const countSessionThresholds = (values: readonly bigint[]) => {
  const n = values.length
  const atOrAbove500Net = values.filter((v) => v >= ACCEPTABLE_SESSION_NET_MICROS).length
  const above1000Net = values.filter((v) => v > STRETCH_SESSION_NET_MICROS).length
  return {
    sessions: n,
    atOrAbove500Net,
    atOrAbove500Rate: atOrAbove500Net / n,
    above1000Net,
    above1000Rate: above1000Net / n,
  }
}

const sessionDownside = (values: readonly bigint[]) => {
  let peak = 0n
  let cumulative = 0n
  let maxDrawdown = 0n
  let worst = values[0]!
  let best = values[0]!
  for (const v of values) {
    if (v < worst) worst = v
    if (v > best) best = v
    cumulative += v
    if (cumulative > peak) peak = cumulative
    const dd = peak - cumulative
    if (dd > maxDrawdown) maxDrawdown = dd
  }
  return {
    bestSessionUsd: usd(best),
    worstSessionUsd: usd(worst),
    maxDrawdownUsd: usd(maxDrawdown),
  }
}

const summarizeSessionTargets = (rows: readonly DailyOutcomeRow[], stressList: readonly number[]) => {
  const netValues = rows.map((r) => r.netMicros)
  const stressed1bpValues = rows.map((r) => r.stressed1bpMicros)
  const activeSessions = rows.filter((r) => r.trades > 0).length
  return {
    acceptableThresholdUsd: 500 as const,
    stretchThresholdUsd: 1_000 as const,
    sessionCoverage: {
      sessions: rows.length,
      activeSessions,
      zeroTradeSessions: rows.length - activeSessions,
      activeSessionRate: activeSessions / rows.length,
    },
    net: countSessionThresholds(netValues),
    stressed1bp: countSessionThresholds(stressed1bpValues),
    byStress: stressList.map((bpsPerSide) => ({
      bpsPerSide,
      ...countSessionThresholds(rows.map((r) => r.netMicros - stressCostMicros(r.turnoverMicros, bpsPerSide))),
    })),
    downside: {
      net: sessionDownside(netValues),
      stressed1bp: sessionDownside(stressed1bpValues),
    },
  }
}

const sessionDispersion = (values: readonly number[]) => {
  const n = values.length
  const mean = values.reduce((s, v) => s + v, 0) / n
  if (n < 2) return { mean, stdDev: null, se: null }
  const sumSq = values.reduce((s, v) => s + (v - mean) ** 2, 0)
  const stdDev = Math.sqrt(sumSq / (n - 1))
  return { mean, stdDev, se: stdDev / Math.sqrt(n) }
}

const leaveOneDayOut = (
  rows: readonly {
    readonly date: string
    readonly trades: number
    readonly netMicros: bigint
    readonly stressed1bpMicros: bigint
  }[],
) => {
  const n = rows.length
  const totalNet = rows.reduce((s, r) => s + r.netMicros, 0n)
  const totalStressed = rows.reduce((s, r) => s + r.stressed1bpMicros, 0n)
  const totalTrades = rows.reduce((s, r) => s + r.trades, 0)
  const positiveNet = totalNet > 0n
  const positiveStressed = totalStressed > 0n
  if (n < 2) {
    return {
      rows: null,
      worstOmittedDayNet: null,
      worstOmittedDayStressed1bp: null,
      sessionsReversingNet: [] as readonly string[],
      sessionsReversingStressed1bp: [] as readonly string[],
    }
  }
  const omitted = rows.map((r) => {
    const netMicros = totalNet - r.netMicros
    const stressedMicros = totalStressed - r.stressed1bpMicros
    return {
      omittedDate: r.date,
      remainingSessions: n - 1,
      remainingTrades: totalTrades - r.trades,
      netUsd: usd(netMicros),
      stressed1bpNetUsd: usd(stressedMicros),
      reversesPositiveNet: positiveNet && netMicros <= 0n,
      reversesPositiveStressed1bp: positiveStressed && stressedMicros <= 0n,
    }
  })
  const worstNet = omitted.reduce((w, r) => (r.netUsd < w.netUsd ? r : w))
  const worstStressed = omitted.reduce((w, r) => (r.stressed1bpNetUsd < w.stressed1bpNetUsd ? r : w))
  return {
    rows: omitted,
    worstOmittedDayNet: { omittedDate: worstNet.omittedDate, netUsd: worstNet.netUsd },
    worstOmittedDayStressed1bp: {
      omittedDate: worstStressed.omittedDate,
      stressed1bpNetUsd: worstStressed.stressed1bpNetUsd,
    },
    sessionsReversingNet: omitted.filter((r) => r.reversesPositiveNet).map((r) => r.omittedDate),
    sessionsReversingStressed1bp: omitted.filter((r) => r.reversesPositiveStressed1bp).map((r) => r.omittedDate),
  }
}

const buildStress = (netMicros: bigint, turnoverMicros: bigint, sessions: number, stressList: readonly number[]) =>
  stressList.map((bpsPerSide) => {
    const costMicros = stressCostMicros(turnoverMicros, bpsPerSide)
    const stressedNetMicros = netMicros - costMicros
    return {
      bpsPerSide,
      costUsd: usd(costMicros),
      stressedNetUsd: usd(stressedNetMicros),
      meanDailyStressedNetUsd: usd(stressedNetMicros) / sessions,
    }
  })

const buildControl = (
  control: string,
  sessions: readonly VerifiedSession[],
  pick: (s: VerifiedSession) => { readonly rows: readonly ControlRow[]; readonly droppedZeroShareTrades: number },
  stressList: readonly number[],
) => {
  const allRows: ControlRow[] = []
  let droppedZeroShareTrades = 0
  let grossMicros = 0n
  let turnoverMicros = 0n
  let postedFeesMicros = 0n
  const daily: DailyOutcomeRow[] = []

  for (const s of sessions) {
    const { rows, droppedZeroShareTrades: dropped } = pick(s)
    droppedZeroShareTrades += dropped
    let sGross = 0n
    let sTurnover = 0n
    for (const r of rows) {
      allRows.push(r)
      sGross += r.grossMicros
      sTurnover += r.turnoverMicros
    }
    const sNet = sGross - s.postedFeesMicros
    const sStressed1 = sNet - stressCostMicros(sTurnover, 1)
    grossMicros += sGross
    turnoverMicros += sTurnover
    postedFeesMicros += s.postedFeesMicros
    daily.push({
      date: s.record.date,
      trades: rows.length,
      netMicros: sNet,
      turnoverMicros: sTurnover,
      stressed1bpMicros: sStressed1,
    })
  }

  const netMicros = grossMicros - postedFeesMicros
  const effectivenessDefined = allRows.length > 0 && turnoverMicros > 0n
  const grossUsd = usd(grossMicros)
  const postedFeesUsd = usd(postedFeesMicros)
  const netUsd = usd(netMicros)
  const turnoverUsd = usd(turnoverMicros)
  const stressed1bpNetUsd = usd(netMicros - stressCostMicros(turnoverMicros, 1))
  return {
    evidenceKind: 'COUNTERFACTUAL_FIXED_FILL' as const,
    control,
    effectivenessDefined,
    trades: allRows.length,
    droppedZeroShareTrades,
    wins: allRows.filter((r) => r.grossMicros > 0n).length,
    losses: allRows.filter((r) => r.grossMicros < 0n).length,
    shares: allRows.reduce((s, r) => s + r.shares, 0),
    grossUsd,
    retainedPostedFeesUsd: postedFeesUsd,
    netUsd,
    meanDailyNetUsd: netUsd / sessions.length,
    turnoverUsd,
    stressed1bpNetUsd,
    stress: buildStress(netMicros, turnoverMicros, sessions.length, stressList),
    extraCostBreakevenBpsPerSide: effectivenessDefined ? breakevenBps(netUsd, turnoverUsd) : null,
    grossBreakevenBpsPerSide: effectivenessDefined ? breakevenBps(grossUsd, turnoverUsd) : null,
    postedFeeDragBpsPerSide: effectivenessDefined ? breakevenBps(postedFeesUsd, turnoverUsd) : null,
    sessionTargets: summarizeSessionTargets(daily, stressList),
    leaveOneDayOut: leaveOneDayOut(daily),
  }
}

const buildCutoffControl = (
  cutoffMinutes: 45 | 60,
  sessions: readonly VerifiedSession[],
  stressList: readonly number[],
) => {
  const cutoffNanos = BigInt(cutoffMinutes) * NANOS_PER_MINUTE
  const excluded: {
    session: string
    symbol: string
    side: 'LONG' | 'SHORT'
    openedAt: string
    decided: string
    closes: string
    minutesBeforeClose: number
    grossUsd: number
  }[] = []
  let excludedGross = 0n
  let excludedTurnover = 0n
  const control = buildControl(
    `noNewEntry${cutoffMinutes}m`,
    sessions,
    (s) => {
      const rows: ControlRow[] = []
      for (const t of s.trips) {
        const remaining = t.closesNanos - t.decidedNanos
        if (remaining <= cutoffNanos) {
          excludedGross += t.grossMicros
          excludedTurnover += t.turnoverMicros
          excluded.push({
            session: t.session,
            symbol: t.symbol,
            side: t.side,
            openedAt: t.openedAt,
            decided: t.decided,
            closes: t.closes,
            minutesBeforeClose: Number(remaining) / Number(NANOS_PER_MINUTE),
            grossUsd: usd(t.grossMicros),
          })
        } else {
          rows.push(t)
        }
      }
      return { rows, droppedZeroShareTrades: 0 }
    },
    stressList,
  )
  return {
    cutoffMinutesBeforeClose: cutoffMinutes,
    evaluationBasis: 'DECIDED_VS_ACTUAL_SESSION_CLOSE' as const,
    excludedTrades: excluded.length,
    excludedGrossUsd: usd(excludedGross),
    excludedTurnoverUsd: usd(excludedTurnover),
    excludedTripKeys: excluded,
    control,
  }
}

type ValidatedArm = Result.Result.Success<ReturnType<typeof validateArm>>

const summarizeArm = (arm: ValidatedArm, stressList: readonly number[]) => {
  const { sessions } = arm
  const allTrips = sessions.flatMap((s) => s.trips)
  const dailyRows: DailyOutcomeRow[] = []
  let grossMicros = 0n
  let postedFeesMicros = 0n
  let entryNotionalMicros = 0n
  let exitNotionalMicros = 0n
  let totalFills = 0
  let verifiedCashSessions = 0
  let cashDeltaMicros = 0n

  const perSession = sessions.map((s) => {
    const sEntry = s.trips.reduce((sum, t) => sum + t.entryMicros, 0n)
    const sExit = s.trips.reduce((sum, t) => sum + t.exitMicros, 0n)
    const sTurnover = sEntry + sExit
    const sGross = BigInt(s.record.grossMicros)
    const sNet = BigInt(s.record.netMicros)
    const sStressed1 = sNet - stressCostMicros(sTurnover, 1)
    grossMicros += sGross
    postedFeesMicros += s.postedFeesMicros
    entryNotionalMicros += sEntry
    exitNotionalMicros += sExit
    totalFills += s.record.fills
    if (s.record.overnightCashMicros !== null) {
      verifiedCashSessions++
      cashDeltaMicros += BigInt(s.record.overnightCashMicros) - BigInt(s.record.openingMicros)
    }
    dailyRows.push({
      date: s.record.date,
      trades: s.trips.length,
      netMicros: sNet,
      turnoverMicros: sTurnover,
      stressed1bpMicros: sStressed1,
    })
    return {
      date: s.record.date,
      openingUsd: usd(BigInt(s.record.openingMicros)),
      overnightCashUsd: s.record.overnightCashMicros === null ? null : usd(BigInt(s.record.overnightCashMicros)),
      trades: s.trips.length,
      fills: s.record.fills,
      grossUsd: usd(sGross),
      postedFeesUsd: usd(s.postedFeesMicros),
      netUsd: usd(sNet),
      turnoverUsd: usd(sTurnover),
      stressed1bpNetUsd: usd(sStressed1),
    }
  })

  const netMicros = grossMicros - postedFeesMicros
  const turnoverMicros = entryNotionalMicros + exitNotionalMicros
  const grossUsd = usd(grossMicros)
  const postedFeesUsd = usd(postedFeesMicros)
  const netUsd = usd(netMicros)
  const turnoverUsd = usd(turnoverMicros)
  const stressed1bpNetUsd = usd(netMicros - stressCostMicros(turnoverMicros, 1))
  const openingEquityUsd = usd(BigInt(sessions[0]!.record.openingMicros))
  const netDisp = sessionDispersion(dailyRows.map((r) => usd(r.netMicros)))
  const stressDisp = sessionDispersion(dailyRows.map((r) => usd(r.stressed1bpMicros)))
  const loso = leaveOneDayOut(dailyRows)

  const sideStats = (side: 'LONG' | 'SHORT') => {
    const rows = allTrips.filter((t) => t.side === side)
    return {
      trades: rows.length,
      wins: rows.filter((t) => t.grossMicros > 0n).length,
      losses: rows.filter((t) => t.grossMicros < 0n).length,
      shares: rows.reduce((s, t) => s + t.shares, 0),
      grossUsd: usd(rows.reduce((s, t) => s + t.grossMicros, 0n)),
      turnoverUsd: usd(rows.reduce((s, t) => s + t.turnoverMicros, 0n)),
      worstTradeGrossUsd: rows.length === 0 ? null : Math.min(...rows.map((t) => usd(t.grossMicros))),
    }
  }

  const symbolMap = new Map<string, { trades: number; gross: bigint; turnover: bigint }>()
  for (const t of allTrips) {
    const row = symbolMap.get(t.symbol) ?? { trades: 0, gross: 0n, turnover: 0n }
    row.trades++
    row.gross += t.grossMicros
    row.turnover += t.turnoverMicros
    symbolMap.set(t.symbol, row)
  }
  const bySymbol = [...symbolMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([symbol, r]) => ({
      symbol,
      trades: r.trades,
      grossUsd: usd(r.gross),
      turnoverUsd: usd(r.turnover),
      turnoverShare: turnoverUsd > 0 ? usd(r.turnover) / turnoverUsd : null,
    }))

  const maxDayNet = Math.max(...dailyRows.map((r) => usd(r.netMicros)))
  const cashComplete = verifiedCashSessions === sessions.length

  return {
    identity: {
      cohort: arm.identity.cohort,
      label: arm.identity.label,
      schemaVersion: arm.identity.schemaVersion,
      model: arm.identity.model,
      behaviorHash: arm.identity.behaviorHash,
      parameterHash: arm.identity.parameterHash,
      strategyProtocol: arm.identity.strategyProtocol,
      accountId: arm.source.accountId,
      feed: arm.feed,
      tapeSha256: arm.source.tapeSha256,
      dateRange: { first: sessions[0]!.record.date, last: sessions[sessions.length - 1]!.record.date },
    },
    observed: {
      evidenceKind: 'OBSERVED_BROKER_FILLS' as const,
      sessions: sessions.length,
      activeSessions: sessions.filter((s) => s.trips.length > 0).length,
      zeroTradeSessions: sessions.filter((s) => s.trips.length === 0).length,
      trades: allTrips.length,
      fills: totalFills,
      wins: allTrips.filter((t) => t.grossMicros > 0n).length,
      losses: allTrips.filter((t) => t.grossMicros < 0n).length,
      shares: allTrips.reduce((s, t) => s + t.shares, 0),
      grossUsd,
      postedFeesUsd,
      netUsd,
      meanDailyNetUsd: netDisp.mean,
      entryNotionalUsd: usd(entryNotionalMicros),
      exitNotionalUsd: usd(exitNotionalMicros),
      turnoverUsd,
      meanDailyTurnoverUsd: turnoverUsd / sessions.length,
      turnoverMultipleOfOpeningEquity: turnoverUsd / openingEquityUsd,
      stressed1bpNetUsd,
      stress: buildStress(netMicros, turnoverMicros, sessions.length, stressList),
      costBreakeven: {
        grossBpsPerSide: breakevenBps(grossUsd, turnoverUsd),
        postedFeeDragBpsPerSide: breakevenBps(postedFeesUsd, turnoverUsd),
        extraCostBpsPerSide: breakevenBps(netUsd, turnoverUsd),
        roundTripExtraCostBps:
          breakevenBps(netUsd, turnoverUsd) === null ? null : breakevenBps(netUsd, turnoverUsd)! * 2,
      },
      sides: { long: sideStats('LONG'), short: sideStats('SHORT') },
      concentration: {
        leaveOneDayOut: loso,
        top1DayShareOfPositiveNet: netUsd > 0 ? maxDayNet / netUsd : null,
        bySymbol,
      },
      cashReconciliation: {
        verifiedSessions: verifiedCashSessions,
        totalSessions: sessions.length,
        complete: cashComplete,
        totalCashDeltaUsd: cashComplete ? usd(cashDeltaMicros) : null,
      },
      sessionTargets: summarizeSessionTargets(dailyRows, stressList),
      sessionDispersion: {
        sessions: sessions.length,
        dailyNetMeanUsd: netDisp.mean,
        dailyNetStdDevUsd: netDisp.stdDev,
        dailyNetSeUsd: netDisp.se,
        dailyStressed1bpMeanUsd: stressDisp.mean,
        dailyStressed1bpStdDevUsd: stressDisp.stdDev,
        dailyStressed1bpSeUsd: stressDisp.se,
        positiveDays: dailyRows.filter((r) => r.netMicros > 0n).length,
        negativeDays: dailyRows.filter((r) => r.netMicros < 0n).length,
        zeroDays: dailyRows.filter((r) => r.netMicros === 0n).length,
      },
      bySession: perSession,
    },
    counterfactual: {
      longOnly: buildControl(
        'longOnly',
        sessions,
        (s) => ({ rows: s.trips.filter((t) => t.side === 'LONG'), droppedZeroShareTrades: 0 }),
        stressList,
      ),
      reducedSize: buildControl(
        'reducedSize',
        sessions,
        (s) => {
          const rows: ControlRow[] = []
          let droppedZeroShareTrades = 0
          for (const t of s.trips) {
            if (t.cappedShares > 0) {
              rows.push({
                symbol: t.symbol,
                side: t.side,
                shares: t.cappedShares,
                turnoverMicros: t.cappedTurnoverMicros,
                grossMicros: t.cappedGrossMicros,
              })
            } else droppedZeroShareTrades++
          }
          return { rows, droppedZeroShareTrades }
        },
        stressList,
      ),
      reducedSizeLongOnly: buildControl(
        'reducedSizeLongOnly',
        sessions,
        (s) => {
          const rows: ControlRow[] = []
          let droppedZeroShareTrades = 0
          for (const t of s.trips.filter((t) => t.side === 'LONG')) {
            if (t.cappedShares > 0) {
              rows.push({
                symbol: t.symbol,
                side: t.side,
                shares: t.cappedShares,
                turnoverMicros: t.cappedTurnoverMicros,
                grossMicros: t.cappedGrossMicros,
              })
            } else droppedZeroShareTrades++
          }
          return { rows, droppedZeroShareTrades }
        },
        stressList,
      ),
      noNewEntry45m: buildCutoffControl(45, sessions, stressList),
      noNewEntry60m: buildCutoffControl(60, sessions, stressList),
    },
    downsideReplay: arm.downsideReplay,
  }
}

const optDelta = (a: number | null, b: number | null): number | null => (a !== null && b !== null ? a - b : null)

export const compareJevForwardResult = (request: ForwardComparisonRequest) =>
  Result.gen(function* () {
    const rules: ForwardRules = yield* decodeStrict(ForwardRulesSchema, request.rules, 'rules')
    const stressSet = new Set<number>()
    for (const bps of rules.stressBpsPerSide) {
      if (bps > MAX_STRESS_BPS) {
        return yield* fail('ILL_DEFINED_EFFECTIVENESS', `stressBpsPerSide value exceeds ${MAX_STRESS_BPS}`, { bps })
      }
      if (stressSet.has(bps)) {
        return yield* fail('ILL_DEFINED_EFFECTIVENESS', `Duplicate stressBpsPerSide value ${bps}`, { bps })
      }
      stressSet.add(bps)
    }
    const stressList = [...stressSet].sort((a, b) => a - b)

    if (request.v49 === undefined && request.v50 === undefined) {
      return yield* fail('INCOMPLETE_COVERAGE', 'Supply at least one verified arm (v49 and/or v50)')
    }

    const { riskBudgetBps } = defaultRiskParitySizingPolicy
    const v49Arm = request.v49 !== undefined ? yield* validateArm('JEV_V49', request.v49, riskBudgetBps) : null
    const v50Arm = request.v50 !== undefined ? yield* validateArm('JEV_V50', request.v50, riskBudgetBps) : null

    if (v50Arm !== null) {
      const declaredNanos = intradayInstantNanos(rules.declaredAt)
      const firstV50Date = v50Arm.sessions[0]!.record.date
      if (declaredNanos >= v50Arm.earliestDecidedNanos || accountTradingDate(rules.declaredAt) > firstV50Date) {
        return yield* fail(
          'LOOKAHEAD_VIOLATION',
          `Predeclared rules declaredAt (${rules.declaredAt}) must precede first v50 decision`,
        )
      }
    }

    if (v49Arm !== null && v50Arm !== null) {
      if (v49Arm.source.accountId !== v50Arm.source.accountId) {
        return yield* fail(
          'UNSUPPORTED_PROTOCOL_MIXING',
          `Single-account sequential cutover requires matching accountId (${v49Arm.source.accountId} vs ${v50Arm.source.accountId})`,
        )
      }
      if (v49Arm.feed !== v50Arm.feed) {
        return yield* fail(
          'UNSUPPORTED_PROTOCOL_MIXING',
          `Sequential cutover requires matching feed (${v49Arm.feed} vs ${v50Arm.feed})`,
        )
      }
      const lastV49 = v49Arm.sessions[v49Arm.sessions.length - 1]!.record.date
      const firstV50 = v50Arm.sessions[0]!.record.date
      if (lastV49 >= firstV50) {
        return yield* fail(
          'LOOKAHEAD_VIOLATION',
          `Sequential cutover requires last v49 date (${lastV49}) < first v50 date (${firstV50})`,
        )
      }
    }

    const v49 = v49Arm !== null ? summarizeArm(v49Arm, stressList) : null
    const v50 = v50Arm !== null ? summarizeArm(v50Arm, stressList) : null

    const comparison =
      v50 === null
        ? {
            status: 'INSUFFICIENT_V50_EVIDENCE' as const,
            reason: 'No verified Jev v50 forward arm supplied; reporting v49 baseline only with no invented data.',
            sequentialRegimeCaveat: null,
            v50MinusV49: null,
          }
        : v49 === null
          ? {
              status: 'INSUFFICIENT_V49_EVIDENCE' as const,
              reason: 'No verified Jev v49 baseline arm supplied; reporting v50 forward arm only.',
              sequentialRegimeCaveat: null,
              v50MinusV49: null,
            }
          : {
              status:
                v49.observed.sessions >= rules.minSessions && v50.observed.sessions >= rules.minSessions
                  ? ('COMPARED' as const)
                  : ('INSUFFICIENT_SESSIONS' as const),
              reason: null,
              sequentialRegimeCaveat:
                'Single-account sequential cutover compares non-overlapping calendar windows; interpret deltas alongside regime differences.',
              v50MinusV49: {
                meanDailyNetUsdDelta: v50.observed.meanDailyNetUsd - v49.observed.meanDailyNetUsd,
                meanDailyStressed1bpNetUsdDelta:
                  v50.observed.stressed1bpNetUsd / v50.observed.sessions -
                  v49.observed.stressed1bpNetUsd / v49.observed.sessions,
                extraCostBreakevenBpsDelta: optDelta(
                  v50.observed.costBreakeven.extraCostBpsPerSide,
                  v49.observed.costBreakeven.extraCostBpsPerSide,
                ),
                meanDailyTurnoverUsdDelta: v50.observed.meanDailyTurnoverUsd - v49.observed.meanDailyTurnoverUsd,
                shortGrossPerSessionDelta:
                  v50.observed.sides.short.grossUsd / v50.observed.sessions -
                  v49.observed.sides.short.grossUsd / v49.observed.sessions,
                atOrAbove500Stressed1bpRateDelta:
                  v50.observed.sessionTargets.stressed1bp.atOrAbove500Rate -
                  v49.observed.sessionTargets.stressed1bp.atOrAbove500Rate,
                above1000Stressed1bpRateDelta:
                  v50.observed.sessionTargets.stressed1bp.above1000Rate -
                  v49.observed.sessionTargets.stressed1bp.above1000Rate,
                worstSessionStressed1bpUsdDelta:
                  v50.observed.sessionTargets.downside.stressed1bp.worstSessionUsd -
                  v49.observed.sessionTargets.downside.stressed1bp.worstSessionUsd,
                maxDrawdownStressed1bpUsdDelta:
                  v50.observed.sessionTargets.downside.stressed1bp.maxDrawdownUsd -
                  v49.observed.sessionTargets.downside.stressed1bp.maxDrawdownUsd,
              },
            }

    const reportWithoutHash = {
      schemaVersion: FORWARD_REPORT_SCHEMA,
      researchOnly: true as const,
      riskBudgetBps,
      rules: { ...rules, stressBpsPerSide: stressList },
      arms: { v49, v50 },
      comparison,
    }
    const reportSha256 = yield* canonicalHashV1Result(reportWithoutHash).pipe(
      Result.mapError(
        (cause) =>
          new ForwardComparisonError({
            code: 'ILL_DEFINED_EFFECTIVENESS',
            message: 'Unable to hash forward report',
            detail: renderCanonicalJsonFailure(cause),
          }),
      ),
    )
    return { ...reportWithoutHash, reportSha256 }
  })

export type ForwardComparisonReport = Result.Result.Success<ReturnType<typeof compareJevForwardResult>>

export const compareJevForward = (request: ForwardComparisonRequest): ForwardComparisonReport => {
  const result = compareJevForwardResult(request)
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const cliUsage = `Usage: bun jev-forward-comparison.ts --rules <rules.json> [--v49-tape <tape.json> --v49-evidence <evidence.json>] [--v50-tape <tape.json> --v50-evidence <evidence.json>] [--output <new-file>]
Offline single-account sequential forward comparison for compiled Jev v49 (jev-1.14.0) vs v50 (jev-1.16.0).
Reuses jev-downside-replay.ts and compiled jev-cohort.ts protocol allowlists. Outputs JSON only.`

if (import.meta.main) {
  const [, , ...args] = process.argv
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(`${cliUsage}\n`)
  } else {
    const flags = new Map<string, string>()
    for (let i = 0; i < args.length; i += 2) {
      const k = args[i]
      const v = args[i + 1]
      if (k === undefined || v === undefined || !k.startsWith('--') || flags.has(k)) {
        process.stderr.write(`${cliUsage}\n`)
        process.exit(1)
      }
      flags.set(k, v)
    }
    const rulesPath = flags.get('--rules')
    const v49TapePath = flags.get('--v49-tape')
    const v49EvPath = flags.get('--v49-evidence')
    const v50TapePath = flags.get('--v50-tape')
    const v50EvPath = flags.get('--v50-evidence')
    const outputPath = flags.get('--output')
    if (
      rulesPath === undefined ||
      (v49TapePath === undefined) !== (v49EvPath === undefined) ||
      (v50TapePath === undefined) !== (v50EvPath === undefined)
    ) {
      process.stderr.write(`${cliUsage}\n`)
      process.exit(1)
    }
    if (outputPath !== undefined && existsSync(outputPath)) {
      process.stderr.write(`Refusing to overwrite existing output file: ${outputPath}\n`)
      process.exit(1)
    }
    const readJson = (path: string) => {
      const bytes = readFileSync(path)
      return { hash: sha256(bytes), value: JSON.parse(bytes.toString('utf8')) as unknown }
    }
    const rules = readJson(rulesPath)
    const v49Tape = v49TapePath !== undefined ? readJson(v49TapePath) : null
    const v49Ev = v49EvPath !== undefined ? readJson(v49EvPath) : null
    const v50Tape = v50TapePath !== undefined ? readJson(v50TapePath) : null
    const v50Ev = v50EvPath !== undefined ? readJson(v50EvPath) : null
    const result = compareJevForwardResult({
      rules: rules.value,
      ...(v49Tape !== null && v49Ev !== null
        ? { v49: { tape: v49Tape.value, tapeSha256: v49Tape.hash, evidence: v49Ev.value } }
        : {}),
      ...(v50Tape !== null && v50Ev !== null
        ? { v50: { tape: v50Tape.value, tapeSha256: v50Tape.hash, evidence: v50Ev.value } }
        : {}),
    })
    if (Result.isFailure(result)) {
      process.stderr.write(
        `${JSON.stringify({ error: result.failure.code, message: result.failure.message, detail: result.failure.detail })}\n`,
      )
      process.exit(1)
    }
    const rendered = `${JSON.stringify({
      rulesSha256: rules.hash,
      v49TapeSha256: v49Tape?.hash ?? null,
      v49EvidenceSha256: v49Ev?.hash ?? null,
      v50TapeSha256: v50Tape?.hash ?? null,
      v50EvidenceSha256: v50Ev?.hash ?? null,
      ...result.success,
    })}\n`
    if (outputPath !== undefined) writeFileSync(outputPath, rendered, { encoding: 'utf8', flag: 'wx' })
    else process.stdout.write(rendered)
  }
}
