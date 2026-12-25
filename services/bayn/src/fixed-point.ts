/**
 * Canonical exact BigInt fixed-point integer division and scaling primitives.
 */

export const MICROS_PER_UNIT = 1_000_000n

/** Exact ceiling division for non-negative numerator and strictly positive denominator. */
export const ceilDivNonNegative = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator < 0n || denominator <= 0n) {
    throw new RangeError(
      `ceilDivNonNegative requires numerator >= 0 and denominator > 0 (got ${numerator}/${denominator})`,
    )
  }
  return numerator === 0n ? 0n : (numerator - 1n) / denominator + 1n
}

/** Exact mathematical floor division (toward -Infinity) for signed BigInt numerator and strictly positive denominator. */
export const floorDivSigned = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) {
    throw new RangeError(`floorDivSigned requires denominator > 0 (got ${denominator})`)
  }
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  return remainder < 0n ? quotient - 1n : quotient
}

/** Exact mathematical ceiling division (toward +Infinity) for signed BigInt numerator and strictly positive denominator. */
export const ceilDivSigned = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) {
    throw new RangeError(`ceilDivSigned requires denominator > 0 (got ${denominator})`)
  }
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  return remainder > 0n ? quotient + 1n : quotient
}
