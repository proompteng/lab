import { Result } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { quantityFromNumber } from '../quantity'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { JevContractError } from './contract'
import {
  evaluateFlowExhaustionGate,
  FlowExhaustionSide,
  resolveFlowExhaustionBenchmarkSymbol,
  type FlowExhaustionBar,
} from './flow-exhaustion-gate'
import {
  computeCausalIntradayBreadthSnapshot,
  evaluateIntradayRegimeEntryGate,
  IntradayRegimeSide,
  type IntradayBreadthSnapshot,
  type IntradayRegimeBar,
  type IntradayRegimePolicy,
} from './intraday-regime-policy'
import { isShortEntryProposal, type NativeEntryProposal } from './native-entry-proposal'
import { evaluateJevProbabilityCalibration, JevProbabilityCalibrationSide } from './probability-calibration'
import {
  flowExhaustionGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  probabilityCalibrationPolicyForProtocol,
} from './v47-equity-policy'

const toExactOhlcMicros = (
  bar: Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'high' | 'low' | 'close' | 'volume'>,
): Result.Result<FlowExhaustionBar & IntradayRegimeBar, JevContractError> =>
  Result.gen(function* () {
    const open = yield* priceNumberToMicros(bar.open, `bar open for ${bar.symbol}`, 'NEAREST')
    const close = yield* priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'NEAREST')
    let high = yield* priceNumberToMicros(bar.high, `bar high for ${bar.symbol}`, 'UP')
    let low = yield* priceNumberToMicros(bar.low, `bar low for ${bar.symbol}`, 'DOWN')
    if (open > high) high = open
    if (close > high) high = close
    if (open < low) low = open
    if (close < low) low = close
    if (low <= 0n || high <= 0n || open <= 0n || close <= 0n) {
      return yield* Result.fail(new JevContractError({ message: `Non-positive bar price for ${bar.symbol}` }))
    }
    const volumeAtoms = yield* quantityFromNumber(bar.volume).pipe(
      Result.mapError((cause) => new JevContractError({ message: `Invalid bar volume for ${bar.symbol}`, cause })),
    )
    return {
      symbol: bar.symbol,
      barStartAt: bar.eventAt,
      openPriceMicros: open.toString(),
      highPriceMicros: high.toString(),
      lowPriceMicros: low.toString(),
      closePriceMicros: close.toString(),
      volumeAtoms: volumeAtoms.toString(),
    }
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof JevContractError
        ? cause
        : new JevContractError({ message: `Bar conversion failed for ${bar.symbol}`, cause }),
    ),
  )

export const snapshotBarsToFlowBars = (
  bars: readonly IntradayBar[],
  symbol: string,
): Result.Result<readonly FlowExhaustionBar[], JevContractError> =>
  Result.all(bars.filter((bar) => bar.symbol === symbol).map(toExactOhlcMicros))

export const snapshotBarsToRegimeBars = (
  bars: readonly IntradayBar[],
  allowedSymbols: readonly string[],
): Result.Result<readonly IntradayRegimeBar[], JevContractError> => {
  const allowed = new Set(allowedSymbols)
  return Result.all(bars.filter((bar) => allowed.has(bar.symbol)).map(toExactOhlcMicros))
}

export const computeSnapshotBreadth = (input: {
  readonly bars: readonly IntradayBar[]
  readonly allowedSymbols: readonly string[]
  readonly sessionOpenAt: string
  readonly observedAt: string
  readonly policy: IntradayRegimePolicy
}): Result.Result<IntradayBreadthSnapshot, JevContractError> => {
  const currentBarStartMs = Date.parse(input.observedAt) - input.policy.barDurationMs
  if (!Number.isFinite(currentBarStartMs)) {
    return Result.fail(new JevContractError({ message: `Invalid breadth observation timestamp: ${input.observedAt}` }))
  }
  const allowed = new Set(input.allowedSymbols)
  const freshSymbols = new Set<string>()
  for (const bar of input.bars) {
    if (allowed.has(bar.symbol) && Date.parse(bar.eventAt) === currentBarStartMs) {
      freshSymbols.add(bar.symbol)
    }
  }
  return snapshotBarsToRegimeBars(input.bars, [...freshSymbols]).pipe(
    Result.flatMap((regimeBars) =>
      computeCausalIntradayBreadthSnapshot({
        bars: regimeBars,
        sessionOpenAt: input.sessionOpenAt,
        observedAt: input.observedAt,
        policy: input.policy,
      }),
    ),
  )
}

export type V55EntryGateVerdict =
  | { readonly admitted: true; readonly calibrationMultiplierBps: number }
  | { readonly admitted: false; readonly reason: string }

/**
 * Evaluates all three live v55 entry gates strictly fail-closed:
 * 1) Causal intraday breadth regime gate (>=30% aligned breadth, >=10 symbols, >=5m warmup)
 * 2) 10m relative flow-exhaustion gate (QQQ, fallback IWM, <=25bp relative extension)
 * 3) 2-DOF Jev probability calibration & continuous [0x, 1.5x] EV sizing (unextended proposal target)
 */
export const evaluateV55EntryGates = (input: {
  readonly snapshot: StrategyMarketSnapshot
  readonly protocol: { readonly schemaVersion: string }
  readonly proposal: NativeEntryProposal
  readonly structuralSupport: number
  readonly breadthSnapshot: IntradayBreadthSnapshot | undefined
  readonly flowBarsBySymbol: ReadonlyMap<string, readonly FlowExhaustionBar[]>
}): V55EntryGateVerdict => {
  const regimePolicy = intradayRegimePolicyForProtocol(input.protocol)
  const flowPolicy = flowExhaustionGatePolicyForProtocol(input.protocol)
  const calibrationPolicy = probabilityCalibrationPolicyForProtocol(input.protocol)
  if (regimePolicy === undefined || flowPolicy === undefined || calibrationPolicy === undefined) {
    return { admitted: true, calibrationMultiplierBps: 10_000 }
  }

  const isShort = isShortEntryProposal(input.proposal)
  const symbol = input.proposal.symbol

  // Module 4: Causal intraday breadth regime entry gate (fail-closed)
  if (input.breadthSnapshot === undefined) {
    return { admitted: false, reason: 'BREADTH_SNAPSHOT_UNAVAILABLE' }
  }
  const regimeDecision = evaluateIntradayRegimeEntryGate({
    side: isShort ? IntradayRegimeSide.Short : IntradayRegimeSide.Long,
    snapshot: input.breadthSnapshot,
    policy: regimePolicy,
  })
  if (Result.isFailure(regimeDecision) || !regimeDecision.success.admitted) {
    return {
      admitted: false,
      reason: Result.isFailure(regimeDecision)
        ? 'BREADTH_GATE_ERROR'
        : (regimeDecision.success.rejectionReason ?? 'ADVERSE_BREADTH_REGIME'),
    }
  }

  // Module 3: 10m relative flow-exhaustion gate (fail-closed)
  const benchmarkSymbol = resolveFlowExhaustionBenchmarkSymbol(symbol, flowPolicy)
  const ownBars = input.flowBarsBySymbol.get(symbol) ?? []
  const benchmarkBars = input.flowBarsBySymbol.get(benchmarkSymbol) ?? []
  const flowDecision = evaluateFlowExhaustionGate(
    {
      symbol,
      side: isShort ? FlowExhaustionSide.Short : FlowExhaustionSide.Long,
      evaluatedAt: input.snapshot.manifest.rangeEndAt,
      ownBars,
      benchmarkBars,
    },
    flowPolicy,
  )
  if (!flowDecision.admitted) {
    return { admitted: false, reason: 'FLOW_EXHAUSTION_VETO' }
  }

  // Module 2: 2-DOF probability calibration & continuous [0x, 1.5x] EV sizing (unextended target)
  const entryPriceMicros = isShort ? input.proposal.minimumEntryPriceMicros : input.proposal.maximumEntryPriceMicros
  const calibrationDecision = evaluateJevProbabilityCalibration(
    {
      symbol,
      side: isShort ? JevProbabilityCalibrationSide.Short : JevProbabilityCalibrationSide.Long,
      evaluatedAt: input.snapshot.manifest.observedAt,
      featureObservedAt: input.proposal.sourceEndAt,
      entryPriceMicros,
      stopPriceMicros: input.proposal.stopPriceMicros,
      targetPriceMicros: input.proposal.profitLimitPriceMicros,
      pMin2: input.structuralSupport,
    },
    calibrationPolicy,
  )
  if (!calibrationDecision.admitted || calibrationDecision.sizeMultiplierBps <= 0) {
    return { admitted: false, reason: 'CALIBRATION_EV_VETO' }
  }

  return {
    admitted: true,
    calibrationMultiplierBps: calibrationDecision.sizeMultiplierBps,
  }
}
