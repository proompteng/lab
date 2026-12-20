import { Result, Schema, Struct } from 'effect'

import { freezeEvidence } from '../immutable-evidence'
import { compareIntradayInstants, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { UtcSourceTimestampSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import {
  FlowExhaustionSide,
  defaultFlowExhaustionGatePolicy,
  evaluateFlowExhaustionGate,
  resolveFlowExhaustionBenchmarkSymbol,
} from './flow-exhaustion-gate'
import { IntradayAlphaFilterCandidateSchema, IntradayAlphaSide } from './intraday-alpha-filter'
import {
  IntradayRegimeBarSchema,
  IntradayRegimeSide,
  computeCausalIntradayBreadthSnapshot,
  evaluateIntradayRegimeEntryGate,
  evaluateIntradayRegimeFlipExit,
  v52BreadthRegimeUnchokedPolicy,
  type IntradayRegimeBar,
} from './intraday-regime-policy'

const flowPolicy = Object.freeze({
  ...defaultFlowExhaustionGatePolicy,
  minimumWindowBars: defaultFlowExhaustionGatePolicy.lookbackBars,
})
const breadthPolicy = v52BreadthRegimeUnchokedPolicy
const CutSchema = Schema.Struct({
  sessionOpenAt: UtcSourceTimestampSchema,
  observedAt: UtcSourceTimestampSchema,
  bars: Schema.Array(IntradayRegimeBarSchema),
})
const SignalSchema = Schema.Struct(
  Struct.pick(IntradayAlphaFilterCandidateSchema.fields, ['symbol', 'side', 'evaluatedAt']),
)
const isSignal = Schema.is(SignalSchema)

/** Prepare one shadow cut for all candidates. Only symbols with a fresh completed print vote on breadth. */
export const prepareIntradayBreadthExhaustion = (input: typeof CutSchema.Type) =>
  Result.gen(function* () {
    const { sessionOpenAt, observedAt, bars } = yield* Schema.decodeUnknownResult(
      CutSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError((cause) => new JevContractError({ message: 'Invalid breadth and flow cut', cause })))
    const open = intradayInstantNanos(sessionOpenAt)
    const now = intradayInstantNanos(observedAt)
    const minute = millisecondsAsNanos(flowPolicy.barDurationMs)
    const lastStart = open + ((now - open) / minute - 1n) * minute
    const firstStart = lastStart - BigInt(flowPolicy.lookbackBars - 1) * minute
    const completed: IntradayRegimeBar[] = []
    const trailing = new Map<string, IntradayRegimeBar[]>()
    const fresh = new Set<string>()
    for (const bar of bars) {
      const start = intradayInstantNanos(bar.barStartAt)
      if (start < open || start + minute > now) continue
      if ((start - open) % minute !== 0n)
        return yield* Result.fail(new JevContractError({ message: 'Expected session-aligned one-minute bars' }))
      completed.push(bar)
      if (start < firstStart || bar.volumeAtoms === '0') continue
      const series = trailing.get(bar.symbol) ?? []
      series.push(bar)
      trailing.set(bar.symbol, series)
      if (start === lastStart) fresh.add(bar.symbol)
    }

    const snapshot = yield* computeCausalIntradayBreadthSnapshot({
      sessionOpenAt,
      observedAt,
      bars: completed.filter((bar) => fresh.has(bar.symbol)),
      policy: breadthPolicy,
    })
    const regimeFor = (side: IntradayRegimeSide) => {
      const regime = { side, snapshot, policy: breadthPolicy }
      return Result.all({
        breadth: evaluateIntradayRegimeEntryGate(regime),
        flipExit: evaluateIntradayRegimeFlipExit(regime),
      }).pipe(Result.map(freezeEvidence))
    }
    const longRegime = yield* regimeFor(IntradayRegimeSide.Long)
    const shortRegime = yield* regimeFor(IntradayRegimeSide.Short)
    for (const window of trailing.values())
      window.sort((left, right) => compareIntradayInstants(left.barStartAt, right.barStartAt))

    return (candidate: typeof SignalSchema.Type) =>
      Result.gen(function* () {
        if (!isSignal(candidate) || compareIntradayInstants(candidate.evaluatedAt, observedAt) !== 0)
          return yield* Result.fail(
            new JevContractError({ message: 'Expected a direction at the prepared signal cut' }),
          )
        const long = candidate.side === IntradayAlphaSide.Long
        const { breadth, flipExit } = long ? longRegime : shortRegime
        const flow = evaluateFlowExhaustionGate(
          {
            symbol: candidate.symbol,
            side: long ? FlowExhaustionSide.Long : FlowExhaustionSide.Short,
            evaluatedAt: observedAt,
            ownBars: trailing.get(candidate.symbol) ?? [],
            benchmarkBars: trailing.get(resolveFlowExhaustionBenchmarkSymbol(candidate.symbol, flowPolicy)) ?? [],
          },
          flowPolicy,
        )
        return { admitted: breadth.admitted && flow.admitted, breadth, flow, flipExit }
      })
  })
