import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { strictParseOptions } from '../../schemas'

export class EquityKTrancheError extends Data.TaggedError('EquityKTrancheError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const equityKTrancheFailure = (message: string, cause?: unknown) =>
  Result.fail(new EquityKTrancheError({ message, cause }))

export const equityKTrancheSectorManifestSha256 =
  'ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e' as const

export const equityKTrancheSectors = Object.freeze({
  XLB: Object.freeze(['LIN', 'SHW', 'FCX', 'NEM', 'APD', 'ECL', 'NUE'] as const),
  XLC: Object.freeze(['GOOGL', 'META', 'NFLX', 'DIS', 'CMCSA', 'T', 'VZ', 'TMUS'] as const),
  XLE: Object.freeze(['XOM', 'CVX', 'COP', 'EOG', 'SLB', 'MPC', 'PSX', 'VLO', 'OXY'] as const),
  XLF: Object.freeze([
    'JPM',
    'BAC',
    'WFC',
    'GS',
    'MS',
    'C',
    'BLK',
    'SCHW',
    'AXP',
    'SPGI',
    'CB',
    'MMC',
    'PGR',
    'CME',
    'ICE',
    'USB',
    'PNC',
  ] as const),
  XLI: Object.freeze([
    'GE',
    'CAT',
    'RTX',
    'HON',
    'UNP',
    'UPS',
    'BA',
    'LMT',
    'DE',
    'ETN',
    'ITW',
    'EMR',
    'GD',
    'NOC',
    'CSX',
    'WM',
  ] as const),
  XLK: Object.freeze([
    'AAPL',
    'MSFT',
    'NVDA',
    'AVGO',
    'AMD',
    'ORCL',
    'CRM',
    'ADBE',
    'CSCO',
    'ACN',
    'INTC',
    'TXN',
    'QCOM',
    'AMAT',
    'LRCX',
    'KLAC',
    'MU',
    'ADI',
    'INTU',
    'IBM',
    'NOW',
    'ANET',
    'SNPS',
    'CDNS',
  ] as const),
  XLP: Object.freeze(['WMT', 'PG', 'COST', 'KO', 'PEP', 'PM', 'MO', 'MDLZ', 'CL', 'TGT'] as const),
  XLRE: Object.freeze(['PLD', 'AMT', 'EQIX', 'SPG', 'PSA', 'O'] as const),
  XLU: Object.freeze(['NEE', 'SO', 'DUK', 'AEP', 'SRE', 'D', 'EXC'] as const),
  XLV: Object.freeze([
    'LLY',
    'UNH',
    'JNJ',
    'ABBV',
    'MRK',
    'TMO',
    'ABT',
    'DHR',
    'PFE',
    'AMGN',
    'BMY',
    'GILD',
    'VRTX',
    'REGN',
    'ISRG',
    'BSX',
    'MDT',
    'SYK',
    'CI',
    'CVS',
  ] as const),
  XLY: Object.freeze([
    'AMZN',
    'TSLA',
    'HD',
    'MCD',
    'NKE',
    'LOW',
    'SBUX',
    'TJX',
    'BKNG',
    'CMG',
    'ORLY',
    'MAR',
    'GM',
    'F',
  ] as const),
})

export type EquityKTrancheSector = keyof typeof equityKTrancheSectors

export const equityKTrancheSectorNames = Object.freeze(
  Object.keys(equityKTrancheSectors) as readonly EquityKTrancheSector[],
)

export const equityKTrancheUniverse = Object.freeze(
  Object.values(equityKTrancheSectors)
    .flat()
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
)

export const equityKTrancheIndex = Object.freeze(
  Object.fromEntries(equityKTrancheUniverse.map((symbol, index) => [symbol, index])) as Readonly<
    Record<string, number>
  >,
)

export const equityKTrancheSectorColumns = Object.freeze(
  equityKTrancheSectorNames.map((sector) =>
    Object.freeze(
      equityKTrancheSectors[sector].map((symbol) => equityKTrancheIndex[symbol] ?? -1).sort((a, b) => a - b),
    ),
  ),
)

export enum EquityKTrancheProfile {
  ResTugXbrlK4 = 'RES_TUG_XBRL_K4',
}

export const equityKTranchePolicySchemaVersion = 'bayn.equity-ktranche-policy.v1' as const

const PolicyInputSchema = Schema.Struct({
  schema: Schema.Literal(equityKTranchePolicySchemaVersion),
  profile: Schema.Enum(EquityKTrancheProfile),
})

export const equityKTrancheParameters = Object.freeze({
  experimentId: 'ALPHA-50',
  preregistrationSha256: 'b496d34c04c3ac6e57dbc65df969179017339bdfedcfbd63314d5373ad2e086b',
  cudaReceiptSha256: '18393403985cb55e5b9b326dce684b224ac4fdc84bb8971db45260461d9a8661',
  canonicalEvaluationSha256: '20d58a86340f3d238b579d0fb778b99131cbe5ee809ee4e41398cf1b8e4d4cdc',
  sectorManifestSha256: equityKTrancheSectorManifestSha256,
  authority: 'OBSERVE' as const,
  zeroCrypto: true as const,
  sealedHoldoutLooks: 0 as const,
  cadenceSessions: 10,
  trancheDepth: 4,
  seedsPerExpert: 5,
  convictionPower: 2.0,
  concentrationCutoff: 0.0,
  mix: Object.freeze({ residual: 0.45, tug: 0.25, xbrl: 0.3 }),
  grossLimit: 1.0,
  volTarget: 0.1,
  maxDiagonalShare: 0.1,
  repairLimit: 0.098,
  repairSteps: 32,
  annualSessions: 252,
})

export type EquityKTrancheParameters = typeof equityKTrancheParameters

export type EquityKTranchePolicy = Readonly<{
  schema: typeof equityKTranchePolicySchemaVersion
  profile: EquityKTrancheProfile.ResTugXbrlK4
  universe: readonly string[]
  parameters: typeof equityKTrancheParameters
  hash: string
}>

export const decodeEquityKTranchePolicy = (
  input: unknown,
): Result.Result<EquityKTranchePolicy, EquityKTrancheError> => {
  const decoded = Schema.decodeUnknownResult(PolicyInputSchema)(input, strictParseOptions)
  if (Result.isFailure(decoded)) {
    return equityKTrancheFailure('Invalid equity K-tranche policy', decoded.failure)
  }
  const base = Object.freeze({
    schema: decoded.success.schema,
    profile: EquityKTrancheProfile.ResTugXbrlK4 as const,
    universe: equityKTrancheUniverse,
    parameters: equityKTrancheParameters,
  })
  const hash = canonicalHashV1Result(base)
  if (Result.isFailure(hash)) {
    return equityKTrancheFailure('Invalid canonical equity K-tranche policy', hash.failure)
  }
  return Result.succeed(Object.freeze({ ...base, hash: hash.success }))
}

export const defaultEquityKTranchePolicy = (): Result.Result<EquityKTranchePolicy, EquityKTrancheError> =>
  decodeEquityKTranchePolicy({
    schema: equityKTranchePolicySchemaVersion,
    profile: EquityKTrancheProfile.ResTugXbrlK4,
  })

/** Shadow MetaAllocator sleeve descriptor (OBSERVE-only, zero-crypto, disjoint from B0 ETFs). */
export const makeEquityKTrancheShadowSleeveConfig = (options?: {
  readonly sleeveId?: string
  readonly manifestGen?: number
  readonly initialScoreMicros?: string
  readonly maxWeightMicros?: string
}) =>
  Object.freeze({
    sleeveId: options?.sleeveId ?? 'ALPHA-50',
    manifestGen: options?.manifestGen ?? 0,
    initialScoreMicros: options?.initialScoreMicros ?? '1000000',
    maxWeightMicros: options?.maxWeightMicros ?? '500000',
    ownedSymbols: [...equityKTrancheUniverse],
  })
