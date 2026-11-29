import { dirname } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Clock, Console, Data, Effect, FileSystem, Layer, Logger, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { strictParseOptions } from '@/src/schemas'
import {
  alpha58EquityKTranchePolicy,
  defaultEquityKTranchePolicy,
  type EquityKTranchePolicy,
} from '@/src/strategy/equity-ktranche/policy'
import {
  type EquityKTrancheAudit,
  type EquityKTrancheMarketContext,
  makeEquityKTrancheStrategy,
} from '@/src/strategy/equity-ktranche/portfolio'
import { utcInstantFromEpochMillis } from '@/src/time'
import { Mode } from '@/tools/macro-canary-runner/contract'
import { newPrivateFile, writeRecord } from '@/tools/macro-canary-runner/paper-rebalance'
import { cents, microsPerCent, overnightCapCents } from '@/tools/macro-canary-runner/planner'

export class EquityKTrancheShadowError extends Data.TaggedError('EquityKTrancheShadowError')<{
  readonly stage: string
  readonly message: string
  readonly cause?: unknown
}> {}

const failure = (stage: string, message: string, cause?: unknown) =>
  new EquityKTrancheShadowError({ stage, message, ...(cause === undefined ? {} : { cause }) })

export enum ShadowProfileFlag {
  Alpha50 = 'ALPHA-50',
  Alpha58 = 'ALPHA-58',
}

export const equityKTrancheShadowReceiptSchemaVersion = 'bayn.equity-ktranche-shadow-receipt.v1' as const

const defaultBudgetCents = 250_000 // $2,500 (2.5% micro-experiment cap on $100k shadow equity)

const isProfileFlag = Schema.is(Schema.Enum(ShadowProfileFlag))

const NullableFinite = Schema.NullOr(Schema.Finite)
const SessionDateSchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

const ShadowInputSchema = Schema.Struct({
  sessionDate: SessionDateSchema,
  symbols: Schema.Array(Schema.String),
  residualSeedScores: Schema.Array(Schema.Array(Schema.Finite)),
  tugSeedScores: Schema.Array(Schema.Array(Schema.Finite)),
  xbrlQualityScores: Schema.Array(NullableFinite),
  priorSamePhaseTranches: Schema.optionalKey(Schema.Array(Schema.Array(Schema.Finite))),
  marksUsd: Schema.optionalKey(Schema.Array(NullableFinite)),
  risk: Schema.Struct({
    available: Schema.Array(Schema.Boolean),
    spyBeta: Schema.Array(NullableFinite),
    macroBeta: Schema.optionalKey(Schema.Array(NullableFinite)),
    returnHistory: Schema.Array(Schema.Array(Schema.Finite)),
    diagonalVol: Schema.Array(NullableFinite),
  }),
})

export type EquityKTrancheShadowInput = typeof ShadowInputSchema.Type

export const usage = [
  'Usage: bun services/bayn/tools/equity-ktranche-runner/run-equity-ktranche-shadow.ts',
  '  --input <context.json> --output <new-receipt.json>',
  '  [--mode shadow] [--profile ALPHA-58|ALPHA-50] [--capital-budget-usd 2500]',
  '  Equity K-tranche is OBSERVE/shadow-only and never submits broker orders.',
].join('\n')

export const parseOptions = (args: readonly string[]) =>
  Result.gen(function* () {
    const { values, tokens } = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            mode: { type: 'string', default: Mode.Shadow },
            profile: { type: 'string', default: ShadowProfileFlag.Alpha58 },
            input: { type: 'string' },
            output: { type: 'string' },
            'capital-budget-usd': { type: 'string' },
          },
          tokens: true,
        }),
      catch: () => failure('config', usage),
    })
    const { mode, profile, input, output, 'capital-budget-usd': budget } = values
    if (mode !== Mode.Shadow) {
      return yield* Result.fail(
        failure('config', 'Equity K-tranche only supports --mode shadow; broker submission is forbidden'),
      )
    }
    const optionNames = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    if (
      new Set(optionNames).size !== optionNames.length ||
      !isProfileFlag(profile) ||
      input === undefined ||
      input.trim().length === 0 ||
      output === undefined ||
      output.trim().length === 0 ||
      (budget !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(budget))
    ) {
      return yield* Result.fail(failure('config', usage))
    }

    const capitalBudgetCents = budget === undefined ? defaultBudgetCents : cents(budget)
    if (capitalBudgetCents <= 0 || capitalBudgetCents > overnightCapCents) {
      return yield* Result.fail(failure('config', '--capital-budget-usd must be positive and no more than 150000'))
    }

    return {
      mode: Mode.Shadow,
      profile,
      input,
      output,
      capitalBudgetCents,
    }
  })

export type ShadowOptions = Result.Result.Success<ReturnType<typeof parseOptions>>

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
  readonly capitalBudgetCents: number
  readonly grossNotionalMicros: string
  readonly netNotionalMicros: string
  readonly longCount: number
  readonly shortCount: number
  readonly audit: EquityKTrancheAudit
  readonly currentTranche: readonly number[]
  readonly targets: readonly EquityKTrancheShadowTargetLeg[]
}>

const toFiniteOrNaN = (values: readonly (number | null)[]): readonly number[] =>
  values.map((value) => (value === null ? Number.NaN : value))

const resolvePolicy = (profile: ShadowProfileFlag) =>
  (profile === ShadowProfileFlag.Alpha58 ? alpha58EquityKTranchePolicy() : defaultEquityKTranchePolicy()).pipe(
    Result.mapError((cause) => failure('policy', cause.message, cause)),
  )

export const planEquityKTrancheShadow = (
  rawInput: unknown,
  options: Pick<ShadowOptions, 'profile' | 'capitalBudgetCents'>,
  timestamp: string,
): Result.Result<EquityKTrancheShadowReceipt, EquityKTrancheShadowError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      ShadowInputSchema,
      strictParseOptions,
    )(rawInput).pipe(
      Result.mapError((cause) => failure('input', 'Invalid equity K-tranche shadow input snapshot', cause)),
    )
    const inputSha256 = yield* canonicalHashV1Result(decoded).pipe(
      Result.mapError((cause) => failure('input', 'Cannot hash equity K-tranche shadow input', cause)),
    )
    const policy = yield* resolvePolicy(options.profile)
    const market: EquityKTrancheMarketContext = {
      sessionDate: decoded.sessionDate,
      symbols: decoded.symbols,
      residualSeedScores: decoded.residualSeedScores,
      tugSeedScores: decoded.tugSeedScores,
      xbrlQualityScores: toFiniteOrNaN(decoded.xbrlQualityScores),
      priorSamePhaseTranches: decoded.priorSamePhaseTranches ?? [],
      risk: {
        available: decoded.risk.available,
        spyBeta: toFiniteOrNaN(decoded.risk.spyBeta),
        ...(decoded.risk.macroBeta === undefined ? {} : { macroBeta: toFiniteOrNaN(decoded.risk.macroBeta) }),
        returnHistory: decoded.risk.returnHistory,
        diagonalVol: toFiniteOrNaN(decoded.risk.diagonalVol),
      },
    }

    const marks = decoded.marksUsd
    if (marks !== undefined && marks.length !== decoded.symbols.length) {
      return yield* Result.fail(failure('input', 'marksUsd length must match symbols length'))
    }

    const strategy = makeEquityKTrancheStrategy(policy)
    const decision = yield* strategy
      .decide({ market })
      .pipe(Result.mapError((cause) => failure('strategy', cause.message, cause)))

    const budgetMicros = BigInt(options.capitalBudgetCents) * BigInt(microsPerCent)
    const targets: EquityKTrancheShadowTargetLeg[] = []
    let grossNotionalMicros = 0n
    let netNotionalMicros = 0n
    let longCount = 0
    let shortCount = 0

    for (let i = 0; i < policy.universe.length; i += 1) {
      const symbol = policy.universe[i]
      const weight = decision.weights[i] ?? 0
      if (symbol === undefined || Math.abs(weight) <= 1e-12) continue
      const signedMicros = BigInt(Math.round(weight * Number(budgetMicros)))
      if (signedMicros === 0n) continue
      const absMicros = signedMicros < 0n ? -signedMicros : signedMicros
      grossNotionalMicros += absMicros
      netNotionalMicros += signedMicros
      const side = signedMicros > 0n ? 'LONG' : 'SHORT'
      if (side === 'LONG') longCount += 1
      else shortCount += 1

      const mark = marks?.[i]
      if (mark !== undefined && mark !== null) {
        if (!Number.isFinite(mark) || mark <= 0) {
          return yield* Result.fail(failure('sizing', `Non-positive markUsd for active symbol ${symbol}`))
        }
        const targetShares = Number(signedMicros) / 1_000_000 / mark
        targets.push(
          Object.freeze({
            symbol,
            side,
            weight,
            targetNotionalMicros: signedMicros.toString(),
            markUsd: mark,
            targetShares,
          }),
        )
      } else {
        targets.push(
          Object.freeze({
            symbol,
            side,
            weight,
            targetNotionalMicros: signedMicros.toString(),
          }),
        )
      }
    }

    const material = {
      schemaVersion: equityKTrancheShadowReceiptSchemaVersion,
      authority: policy.parameters.authority,
      zeroCrypto: policy.parameters.zeroCrypto,
      sealedHoldoutLooks: policy.parameters.sealedHoldoutLooks,
      experimentId: policy.parameters.experimentId,
      profile: policy.profile,
      policyHash: policy.hash,
      inputSha256,
      sessionDate: decision.sessionDate,
      capitalBudgetCents: options.capitalBudgetCents,
      grossNotionalMicros: grossNotionalMicros.toString(),
      netNotionalMicros: netNotionalMicros.toString(),
      longCount,
      shortCount,
      audit: decision.audit,
      currentTranche: decision.currentTranche,
      targets,
    } as const

    const planSha256 = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => failure('receipt', 'Cannot hash equity K-tranche shadow plan', cause)),
    )

    return Object.freeze({
      ...material,
      mode: Mode.Shadow,
      timestamp,
      planSha256,
    })
  })

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

export const runEquityKTrancheShadow = (args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const options = yield* Effect.fromResult(parseOptions(args))
      const fs = yield* FileSystem.FileSystem
      const rawText = yield* fs
        .readFileString(options.input)
        .pipe(Effect.mapError((cause) => failure('input', `Cannot read input file: ${options.input}`, cause)))
      const parsed = yield* parseJson(rawText).pipe(
        Effect.mapError((cause) => failure('input', `Input file is not valid JSON: ${options.input}`, cause)),
      )
      const timestamp = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      const receipt = yield* Effect.fromResult(planEquityKTrancheShadow(parsed, options, timestamp))

      const receiptFile = yield* fs
        .open(options.output, newPrivateFile)
        .pipe(
          Effect.mapError((cause) => failure('receipt', `Cannot create new receipt file: ${options.output}`, cause)),
        )
      yield* writeRecord(receiptFile, receipt).pipe(
        Effect.mapError((cause) => failure('receipt', 'Failed writing equity K-tranche shadow receipt', cause)),
      )
      yield* fs.open(dirname(options.output), { flag: 'r' }).pipe(
        Effect.flatMap((dir) => dir.sync),
        Effect.ignore,
      )

      return receipt
    }),
  )

if (import.meta.main) {
  NodeRuntime.runMain(
    runEquityKTrancheShadow(Bun.argv.slice(2)).pipe(
      Effect.tap((receipt) =>
        Console.log(
          JSON.stringify({
            schemaVersion: receipt.schemaVersion,
            experimentId: receipt.experimentId,
            profile: receipt.profile,
            sessionDate: receipt.sessionDate,
            authority: receipt.authority,
            grossNotionalMicros: receipt.grossNotionalMicros,
            activeNames: receipt.audit.activeNames,
            planSha256: receipt.planSha256,
          }),
        ),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI entry point composes its platform layer once
      Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Logger.layer([Logger.consolePretty()]))),
    ),
  )
}
