import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'
import { EquityKTrancheProfile, type EquityKTranchePolicy } from '@/src/strategy/equity-ktranche/policy'
import type { EquityKTrancheAudit } from '@/src/strategy/equity-ktranche/portfolio'
import { Mode } from '@/tools/macro-canary-runner/contract'

export class EquityKTrancheShadowError extends Data.TaggedError('EquityKTrancheShadowError')<{
  readonly stage: string
  readonly message: string
  readonly cause?: unknown
}> {}

export const equityKTrancheFailure = (stage: string, message: string, cause?: unknown) =>
  new EquityKTrancheShadowError({ stage, message, ...(cause === undefined ? {} : { cause }) })

export const equityKTrancheShadowReceiptSchemaVersion = 'bayn.equity-ktranche-shadow-receipt.v1' as const

export type EquityKTranchePhaseState = 'WARMUP' | 'STEADY_K4'

export const SessionDateSchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
export const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PhaseStateSchema = Schema.Literals(['WARMUP', 'STEADY_K4'])

const TargetLegSchema = Schema.Struct({
  symbol: Schema.String,
  side: Schema.Literals(['LONG', 'SHORT']),
  weight: Schema.Finite,
  targetNotionalMicros: Schema.String,
  markUsd: Schema.optionalKey(Schema.Finite),
  targetShares: Schema.optionalKey(Schema.Finite),
})

const AuditSchema = Schema.Struct({
  gross: Schema.Finite,
  forecastVol: Schema.Finite,
  maxDiagonalShare: Schema.Finite,
  dollarResidual: Schema.Finite,
  sectorBetaResidual: Schema.Finite,
  maxSectorNet: Schema.Finite,
  spyBetaResidual: Schema.Finite,
  macroBetaResidual: Schema.Finite,
  activeNames: Schema.Finite,
  trancheCount: Schema.Finite,
})

export const EquityKTrancheShadowReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal(equityKTrancheShadowReceiptSchemaVersion),
  mode: Schema.Literal(Mode.Shadow),
  authority: Schema.Literal('OBSERVE'),
  zeroCrypto: Schema.Literal(true),
  sealedHoldoutLooks: Schema.Literal(0),
  timestamp: Schema.String,
  experimentId: Schema.String,
  profile: Schema.Enum(EquityKTrancheProfile),
  policyHash: Sha256Schema,
  inputSha256: Sha256Schema,
  planSha256: Sha256Schema,
  sessionDate: SessionDateSchema,
  sessionIndex: Schema.optionalKey(NonNegativeIntSchema),
  trancheState: PhaseStateSchema,
  priorTrancheCount: Schema.Finite,
  targetTrancheCount: Schema.Finite,
  capitalBudgetCents: Schema.Finite,
  grossNotionalMicros: Schema.String,
  netNotionalMicros: Schema.String,
  longCount: Schema.Finite,
  shortCount: Schema.Finite,
  audit: AuditSchema,
  currentTranche: Schema.Array(Schema.Finite),
  targets: Schema.Array(TargetLegSchema),
})

export type EquityKTrancheShadowTargetLeg = Readonly<{
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly weight: number
  readonly targetNotionalMicros: string
  readonly markUsd?: number
  readonly targetShares?: number
}>

export type EquityKTrancheShadowReceipt = Readonly<{
  readonly schemaVersion: typeof equityKTrancheShadowReceiptSchemaVersion
  readonly mode: Mode.Shadow
  readonly authority: 'OBSERVE'
  readonly zeroCrypto: true
  readonly sealedHoldoutLooks: 0
  readonly timestamp: string
  readonly experimentId: string
  readonly profile: EquityKTranchePolicy['profile']
  readonly policyHash: string
  readonly inputSha256: string
  readonly planSha256: string
  readonly sessionDate: string
  readonly sessionIndex?: number
  readonly trancheState: EquityKTranchePhaseState
  readonly priorTrancheCount: number
  readonly targetTrancheCount: number
  readonly capitalBudgetCents: number
  readonly grossNotionalMicros: string
  readonly netNotionalMicros: string
  readonly longCount: number
  readonly shortCount: number
  readonly audit: EquityKTrancheAudit
  readonly currentTranche: readonly number[]
  readonly targets: readonly EquityKTrancheShadowTargetLeg[]
}>

// Calculate from signed USD micros so an exact one-share position survives decimal price conversion.
export const wholeShareEstimate = (receipt: EquityKTrancheShadowReceipt) => {
  let gross = 0n
  let net = 0n
  let longCount = 0
  let shortCount = 0
  let fractionalShortCount = 0
  let droppedCount = 0
  let targetGross = 0n
  let targetNet = 0n
  for (const { markUsd, targetNotionalMicros, side } of receipt.targets) {
    if (markUsd === undefined || !/^-?[1-9]\d*$/.test(targetNotionalMicros)) return null
    const price = Math.round(markUsd * 1_000_000)
    if (!Number.isSafeInteger(price) || price <= 0 || price / 1_000_000 !== markUsd) return null
    const target = BigInt(targetNotionalMicros)
    if (side !== (target < 0n ? 'SHORT' : 'LONG')) return null
    const rounded = target - (target % BigInt(price))
    if (target < 0n && rounded !== target) fractionalShortCount++
    if (rounded > 0n) longCount++
    else if (rounded < 0n) shortCount++
    else droppedCount++
    gross += rounded < 0n ? -rounded : rounded
    net += rounded
    targetGross += target < 0n ? -target : target
    targetNet += target
  }
  if (targetGross.toString() !== receipt.grossNotionalMicros || targetNet.toString() !== receipt.netNotionalMicros) {
    return null
  }
  return {
    longCount,
    shortCount,
    droppedCount,
    fractionalShortCount,
    grossNotionalMicros: gross.toString(),
    netNotionalMicros: net.toString(),
  }
}

export const verifyEquityKTrancheShadowReceipt = (
  raw: unknown,
  label = 'prior receipt',
): Result.Result<EquityKTrancheShadowReceipt, EquityKTrancheShadowError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      EquityKTrancheShadowReceiptSchema,
      strictParseOptions,
    )(raw).pipe(Result.mapError((cause) => equityKTrancheFailure('state', `Invalid ${label} schema`, cause)))
    const { planSha256, mode: _mode, timestamp: _ts, ...material } = decoded
    const expectedHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => equityKTrancheFailure('state', `Cannot hash ${label} material`, cause)),
    )
    if (expectedHash !== planSha256) {
      return yield* Result.fail(
        equityKTrancheFailure('state', `Tampered ${label}: planSha256 mismatch for ${decoded.sessionDate}`),
      )
    }
    return decoded
  })
