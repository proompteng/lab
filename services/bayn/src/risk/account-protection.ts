import { Reason, type Policy } from './limits'

export interface SessionDrawdown {
  readonly priorDenial: boolean
  readonly highWaterEquityMicros: string
  readonly maxDrawdownBpsFloor: number
}

export const absolute = (value: bigint): bigint => (value < 0n ? -value : value)

export const positiveDifference = (left: bigint, right: bigint): bigint => (left > right ? left - right : 0n)

export const divideUp = (numerator: bigint, denominator: bigint): bigint =>
  numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator

export const divideAwayFromZero = (numerator: bigint, denominator: bigint): bigint =>
  numerator < 0n ? -divideUp(-numerator, denominator) : divideUp(numerator, denominator)

export const accountLossMicros = (facts: {
  readonly accountEquityMicros: bigint
  readonly dayStartEquityMicros: bigint
  readonly peakEquityMicros: bigint
}) => ({
  dailyLossMicros: positiveDifference(facts.dayStartEquityMicros, facts.accountEquityMicros),
  drawdownMicros: positiveDifference(facts.peakEquityMicros, facts.accountEquityMicros),
})

/** The existing entry limits retain exact micros and permit equality at either boundary. */
export const accountEntryProtectionReasons = (
  facts: Parameters<typeof accountLossMicros>[0],
  limits: Pick<Policy, 'maxDailyLossMicros' | 'maxDrawdownMicros'>,
): readonly (Reason.DailyLossExceeded | Reason.DrawdownExceeded)[] => {
  const { dailyLossMicros, drawdownMicros } = accountLossMicros(facts)
  const reasons: (Reason.DailyLossExceeded | Reason.DrawdownExceeded)[] = []
  if (dailyLossMicros > BigInt(limits.maxDailyLossMicros)) reasons.push(Reason.DailyLossExceeded)
  if (drawdownMicros > BigInt(limits.maxDrawdownMicros)) reasons.push(Reason.DrawdownExceeded)
  return reasons
}
