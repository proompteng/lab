import { Effect, Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { OrderSide } from '../execution/contracts'
import { closeTrail50SessionHoldDynamicExitPolicyHash } from '../execution/dynamic-exit-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  jevExitEconomicsCandidates,
  simulateCausalBracketExit,
  type CausalBracketBar,
  type CausalBracketSimulationInput,
} from '../jev/exit-economics'
import { candidateJevProtocolV53Document, candidateJevProtocolV53Identity } from '../jev/protocol'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { quantityFromDecimal, quantityScale } from '../quantity'
import type { Panel, Series } from '../strategy/deterministic-intraday-core/model'
import { calculateSessionFees, type FeeInput } from '../strategy/execution-model/fees'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { utcInstantFromEpochMillis } from '../time'
import { roundUnsignedHalfUp } from '../unsigned-round-half-up'

const candidate = jevExitEconomicsCandidates.v53CloseTrail50SessionHold
const minuteNs = 60_000_000_000n
const unitsPerMicro = 1_000n * quantityScale
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const policy = {
  id: 'v53-CT50',
  controlProtocol: candidateJevProtocolV53Identity.protocolHash,
  exitPolicy: candidate.policy,
  exitPolicyHash: candidate.policyHash,
  dynamicExitPolicyHash: closeTrail50SessionHoldDynamicExitPolicyHash,
  scope: 'MATCHED_V53_FILLS_NO_REPLACEMENT_ENTRIES',
  bars: 'IEX_RAW_FULL_POST_FILL_MINUTES',
  exitSlippageBps: 2,
  fees: 'PAIRED_SESSION_MODEL',
} as const

export interface V53ExitPlan {
  readonly decisionHash: string
  readonly symbol: string
  readonly stopPriceMicros: string
  readonly profitLimitPriceMicros: string
}

interface Fill {
  readonly id: string
  readonly at: string
  readonly side: OrderSide
  readonly symbol: string
  readonly quantityAtoms: string
  readonly priceAtoms: string
  readonly realizedMicros: string | null
}

interface Episode {
  readonly entry: {
    readonly id: string
    readonly symbol: string
    readonly sleeve: string
    readonly side: OrderSide
    readonly quantityAtoms: string
  }
  readonly entered: readonly Fill[]
  readonly exited: readonly Fill[]
}

interface Clocks {
  readonly strategyProtocol: string | null
  readonly decisions: ReadonlyMap<string, string>
  readonly available: ReadonlyMap<string, string | null>
  readonly v53ExitPlans: ReadonlyMap<string, V53ExitPlan>
}

interface Session {
  readonly date: string
  readonly asOf: string
  readonly calendar: { readonly openAt: string; readonly closeAt: string } | null
  readonly entries: readonly { readonly sleeve: string }[]
  readonly fills: readonly Fill[]
  readonly flatToFlat: boolean
  readonly evidence: {
    readonly reconciliationExact: boolean | null
    readonly unresolvedOrders: number
    readonly unresolvedFills: number
    readonly missingFillEvents: number
    readonly unverifiedDecisions: number
  }
}

interface Day {
  readonly session: string
  readonly openMs: number
  readonly minutes: 210 | 390
}

const closedDay = ({ date, calendar, asOf }: Session): Day | null => {
  if (calendar === null || asOf < calendar.closeAt) return null
  const openMs = Date.parse(calendar.openAt)
  const minutes = (Date.parse(calendar.closeAt) - openMs) / 60_000
  return minutes === 390 || minutes === 210 ? { session: date, openMs, minutes } : null
}

const micros = (units: bigint) => Result.getOrThrow(roundUnsignedHalfUp(units, unitsPerMicro))

// Accounting posts each fill separately. Only the VWAP uses unrounded notionals.
const fillTotals = (fills: readonly Fill[]) => {
  let quantityAtoms = 0n
  let units = 0n
  let cashMicros = 0n
  for (const fill of fills) {
    const quantity = BigInt(fill.quantityAtoms)
    const notional = quantity * BigInt(fill.priceAtoms)
    quantityAtoms += quantity
    units += notional
    cashMicros += micros(notional)
  }
  return { quantityAtoms, units, cashMicros }
}

// Stop at the first gap. Missing evidence after a resolved exit does not invalidate the trade.
const simulateCt50 = (series: Series, firstMinute: number, input: Omit<CausalBracketSimulationInput, 'bars'>) =>
  Result.gen(function* () {
    const bars: CausalBracketBar[] = []
    const flatten = input.sessionCloseMinute - candidate.policy.flattenBeforeCloseMinutes
    let coverageError: 'INVALID_BAR' | 'UNRESOLVED_EXIT' = 'UNRESOLVED_EXIT'
    for (let minute = firstMinute; minute < flatten; minute++) {
      const bar = series[minute]
      if (bar == null) break
      const converted = Result.all({
        openMicros: priceNumberToMicros(bar.open),
        highMicros: priceNumberToMicros(bar.high),
        lowMicros: priceNumberToMicros(bar.low),
        closeMicros: priceNumberToMicros(bar.close),
        volume: quantityFromDecimal(String(bar.volume)),
      })
      if (Result.isFailure(converted) || converted.success.volume <= 0n) {
        coverageError = 'INVALID_BAR'
        break
      }
      const prices = converted.success
      // A partial entry minute cannot arm a trail or establish which side of the fill hit the stop.
      if (minute < input.entryBarMinute) {
        if (
          input.side === 'LONG'
            ? prices.lowMicros <= input.initialStopPriceMicros
            : prices.highMicros >= input.initialStopPriceMicros
        )
          return yield* Result.fail('AMBIGUOUS_ENTRY_STOP' as const)
        continue
      }
      bars.push({ minute, ...prices })
    }
    return yield* simulateCausalBracketExit({ ...input, bars }, candidate.policy).pipe(
      Result.mapError(() => coverageError),
    )
  })

const replayEpisode = (day: Day, episode: Episode, clocks: Clocks, series: Series) =>
  Result.gen(function* () {
    const { entry, entered, exited } = episode
    const { id, symbol, side } = entry
    const plan = clocks.v53ExitPlans.get(id)
    const decisionAt = clocks.decisions.get(id)
    const first = entered[0]
    const last = entered.at(-1)
    const closed = exited.at(-1)
    const { quantityAtoms, units, cashMicros: entryCash } = fillTotals(entered)
    const { quantityAtoms: exitedAtoms, cashMicros: actualExit } = fillTotals(exited)
    const open = BigInt(day.openMs) * 1_000_000n
    if (
      entry.sleeve !== 'JEV_V53' ||
      plan?.symbol !== symbol ||
      decisionAt === undefined ||
      first === undefined ||
      last === undefined ||
      closed === undefined ||
      quantityAtoms <= 0n ||
      quantityAtoms > BigInt(entry.quantityAtoms) ||
      quantityAtoms !== exitedAtoms ||
      intradayInstantNanos(decisionAt) < open ||
      intradayInstantNanos(decisionAt) >= intradayInstantNanos(first.at) ||
      entered.some((fill) => fill.side !== side) ||
      exited.some((fill) => fill.side === side)
    )
      return yield* Result.fail('UNMATCHED_ENTRY' as const)

    const fills = [...entered, ...exited]
    let controlPnl = 0n
    for (const fill of fills) {
      const time = intradayInstantNanos(fill.at) - open
      if (
        fill.symbol !== symbol ||
        fill.realizedMicros === null ||
        clocks.available.get(fill.id) == null ||
        time < 0n ||
        time >= BigInt(day.minutes) * minuteNs
      )
        return yield* Result.fail('UNVERIFIED_FILL' as const)
      controlPnl += BigInt(fill.realizedMicros)
    }

    const long = side === OrderSide.Buy
    if (controlPnl !== (long ? actualExit - entryCash : entryCash - actualExit))
      return yield* Result.fail('CONTROL_PNL_MISMATCH' as const)
    const initialStopPriceMicros = BigInt(plan.stopPriceMicros)
    const entryPriceMicros = Result.getOrThrow(roundUnsignedHalfUp(units, quantityAtoms * 1_000n))
    const firstMinute = Number((intradayInstantNanos(first.at) - open) / minuteNs)
    const entryBarMinute = Number((intradayInstantNanos(last.at) - open + minuteNs - 1n) / minuteNs)
    const exit = yield* simulateCt50(series, firstMinute, {
      symbol,
      side: long ? 'LONG' : 'SHORT',
      referencePriceMicros: entryPriceMicros,
      entryPriceMicros,
      initialStopPriceMicros,
      originalTargetPriceMicros: BigInt(plan.profitLimitPriceMicros),
      quantityAtoms,
      entryBarMinute,
      sessionCloseMinute: day.minutes,
      slippageBps: policy.exitSlippageBps,
      regulatoryFeesMicros: 0n, // Both arms are charged at session granularity below.
    })

    // Replace only the observed exit cash flow. Entry VWAP rounding must not change realized P&L.
    const shadowExit = micros(exit.slippedExitPriceMicros * quantityAtoms * 1_000n)
    const delta = long ? shadowExit - actualExit : actualExit - shadowExit
    const start = day.openMs + exit.exitMinute * 60_000
    const end = start + 60_000
    const entryFee: FeeInput = {
      symbol,
      side: long ? 'buy' : 'sell',
      quantityAtoms,
      notionalMicros: entryCash,
    }
    const exitFee: FeeInput = { symbol, side: long ? 'sell' : 'buy', quantityAtoms, notionalMicros: actualExit }
    return {
      controlFees: [entryFee, exitFee],
      shadowFees: [entryFee, { ...exitFee, notionalMicros: shadowExit }],
      row: {
        entryId: id,
        symbol,
        side: long ? ('LONG' as const) : ('SHORT' as const),
        decisionHash: plan.decisionHash,
        enteredAt: first.at,
        filledAt: last.at,
        entryBarMinute,
        quantityAtoms: quantityAtoms.toString(),
        entryPriceMicros: entryPriceMicros.toString(),
        initialStopPriceMicros: plan.stopPriceMicros,
        v53: { exitAt: closed.at, grossPnlMicros: controlPnl.toString() },
        ct50: {
          exitMinute: exit.exitMinute,
          exitBarAt: utcInstantFromEpochMillis(start),
          exitAt:
            exit.reason === 'SESSION_FLATTEN'
              ? utcInstantFromEpochMillis(end)
              : exit.reason.endsWith('_GAP')
                ? utcInstantFromEpochMillis(start)
                : null,
          reason: exit.reason,
          completedBarMfeMicros: exit.completedBarMfeMicros.toString(),
          closeMfeMicros: exit.closeMfeMicros.toString(),
          finalStopPriceMicros: exit.finalStopPriceMicros.toString(),
          rawExitPriceMicros: exit.rawExitPriceMicros.toString(),
          slippedExitPriceMicros: exit.slippedExitPriceMicros.toString(),
          grossPnlMicros: (controlPnl + delta).toString(),
        },
        grossPnlDeltaMicros: delta.toString(),
        evidenceHash: hash({ plan, decisionAt, fills, bars: series.slice(firstMinute, exit.exitMinute + 1) }),
      },
    }
  })

type Match = Result.Result.Success<ReturnType<typeof replayEpisode>>

const pairedTotals = (date: string, matches: readonly Match[]) => {
  const fees = (fills: readonly FeeInput[]) =>
    calculateSessionFees(
      fills,
      candidateJevProtocolV53Document.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      date,
    )
  const control = fees(matches.flatMap((match) => match.controlFees))
  const shadow = fees(matches.flatMap((match) => match.shadowFees))
  if (Result.isFailure(control) || Result.isFailure(shadow)) return null
  const v53 = matches.reduce((sum, { row }) => sum + BigInt(row.v53.grossPnlMicros), 0n)
  const ct50 = matches.reduce((sum, { row }) => sum + BigInt(row.ct50.grossPnlMicros), 0n)
  return {
    v53GrossPnlMicros: v53.toString(),
    ct50GrossPnlMicros: ct50.toString(),
    grossPnlDeltaMicros: (ct50 - v53).toString(),
    v53ModeledFeesMicros: control.success.totalMicros.toString(),
    ct50ModeledFeesMicros: shadow.success.totalMicros.toString(),
    netPnlDeltaMicros: (ct50 - v53 - shadow.success.totalMicros + control.success.totalMicros).toString(),
  }
}

/**
 * Replay the audited v53 entries independently, without freeing or reserving portfolio slots.
 * A partial match retains its evidence but never contributes a paired session P&L.
 */
export const measureV53Ct50Shadow = <E, R>(
  account: string,
  session: Session,
  episodes: readonly Episode[],
  clocks: Clocks | undefined,
  readBars: (day: Day, symbols: readonly string[]) => Effect.Effect<Panel, E, R>,
) =>
  Effect.gen(function* () {
    if (clocks?.strategyProtocol !== policy.controlProtocol) return null
    const { date, calendar, fills, evidence } = session
    const matches: Match[] = []
    const gaps: { entryId: string | null; reason: string }[] = []
    const day = closedDay(session)
    const ids = episodes.flatMap(({ entered, exited }) => [...entered, ...exited].map((fill) => fill.id))
    const matched = new Set(ids)
    if (
      day === null ||
      session.entries.some(({ sleeve }) => sleeve !== 'JEV_V53') ||
      new Set(episodes.map(({ entry }) => entry.id)).size !== episodes.length ||
      !session.flatToFlat ||
      evidence.reconciliationExact !== true ||
      evidence.unresolvedOrders !== 0 ||
      evidence.unresolvedFills !== 0 ||
      evidence.unverifiedDecisions !== 0 ||
      evidence.missingFillEvents !== 0 ||
      ids.length !== fills.length ||
      matched.size !== ids.length ||
      fills.some((fill) => !matched.has(fill.id))
    ) {
      gaps.push({ entryId: null, reason: 'INCOMPLETE_V53_SESSION' })
    } else if (fills.length > 0) {
      const symbols = episodes.map(({ entry }) => entry.symbol)
      const panel = yield* readBars(day, symbols).pipe(Effect.timeout('30 seconds'), Effect.result)
      if (Result.isFailure(panel)) {
        gaps.push({ entryId: null, reason: 'BARS_UNAVAILABLE' })
      } else {
        for (const episode of episodes) {
          const result = replayEpisode(day, episode, clocks, panel.success[episode.entry.symbol] ?? [])
          if (Result.isSuccess(result)) matches.push(result.success)
          else gaps.push({ entryId: episode.entry.id, reason: result.failure })
        }
      }
    }
    const complete = gaps.length === 0 && matches.length > 0
    const paired = complete ? pairedTotals(date, matches) : null
    if (complete && paired === null) gaps.push({ entryId: null, reason: 'FEE_SCHEDULE_UNAVAILABLE' })
    const material = {
      schemaVersion: 'bayn.jev.v53-ct50-shadow.v1',
      mode: 'shadow',
      date,
      calendar,
      accountHash: sha256(account),
      policy,
      status: gaps.length > 0 ? 'INCOMPLETE' : paired === null ? 'NO_FILLS' : 'MEASURED',
      episodes: matches.map(({ row }) => row),
      gaps,
      paired,
    } as const
    return { ...material, contentHash: hash(material) }
  })
