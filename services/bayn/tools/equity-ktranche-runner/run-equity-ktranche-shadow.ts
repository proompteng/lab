import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Clock, Console, Data, Effect, FileSystem, Layer, Logger, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'
import {
  EquityKTrancheProfile,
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

export type EquityKTranchePhaseState = 'WARMUP' | 'STEADY_K4'

const defaultBudgetCents = 250_000 // $2,500 (2.5% micro-experiment cap on $100k shadow equity)

const isProfileFlag = Schema.is(Schema.Enum(ShadowProfileFlag))

const NullableFinite = Schema.NullOr(Schema.Finite)
const SessionDateSchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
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

const ShadowInputSchema = Schema.Struct({
  sessionDate: SessionDateSchema,
  sessionIndex: Schema.optionalKey(NonNegativeIntSchema),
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
  '  [--prior-receipts-dir <immutable-receipts-dir>] [--require-steady-k4]',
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
            'prior-receipts-dir': { type: 'string' },
            'require-steady-k4': { type: 'boolean', default: false },
          },
          tokens: true,
        }),
      catch: () => failure('config', usage),
    })
    const {
      mode,
      profile,
      input,
      output,
      'capital-budget-usd': budget,
      'prior-receipts-dir': priorReceiptsDir,
      'require-steady-k4': requireSteadyK4,
    } = values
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
      (priorReceiptsDir !== undefined && priorReceiptsDir.trim().length === 0) ||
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
      ...(priorReceiptsDir === undefined ? {} : { priorReceiptsDir }),
      requireSteadyK4,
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

const toFiniteOrNaN = (values: readonly (number | null)[]): readonly number[] =>
  values.map((value) => (value === null ? Number.NaN : value))

const resolvePolicy = (profile: ShadowProfileFlag) =>
  (profile === ShadowProfileFlag.Alpha58 ? alpha58EquityKTranchePolicy() : defaultEquityKTranchePolicy()).pipe(
    Result.mapError((cause) => failure('policy', cause.message, cause)),
  )

export const verifyEquityKTrancheShadowReceipt = (
  raw: unknown,
  label = 'prior receipt',
): Result.Result<EquityKTrancheShadowReceipt, EquityKTrancheShadowError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      EquityKTrancheShadowReceiptSchema,
      strictParseOptions,
    )(raw).pipe(Result.mapError((cause) => failure('state', `Invalid ${label} schema`, cause)))
    const { planSha256, mode: _mode, timestamp: _ts, ...material } = decoded
    const expectedHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => failure('state', `Cannot hash ${label} material`, cause)),
    )
    if (expectedHash !== planSha256) {
      return yield* Result.fail(failure('state', `Tampered ${label}: planSha256 mismatch for ${decoded.sessionDate}`))
    }
    return decoded
  })

const derivePriorTranchesFromReceipts = (
  priorReceipts: readonly EquityKTrancheShadowReceipt[],
  policy: EquityKTranchePolicy,
  sessionDate: string,
  sessionIndex: number | undefined,
): Result.Result<readonly (readonly number[])[], EquityKTrancheShadowError> =>
  Result.gen(function* () {
    if (sessionIndex === undefined) {
      return yield* Result.fail(
        failure(
          'state',
          'input.sessionIndex is required with --prior-receipts-dir to establish exact cadenceSessions phase identity',
        ),
      )
    }
    const cadence = policy.parameters.cadenceSessions
    const seenDates = new Set<string>()
    const seenIndices = new Set<number>()
    const validated: Array<{
      readonly sessionDate: string
      readonly sessionIndex: number
      readonly currentTranche: readonly number[]
    }> = []

    for (const prior of priorReceipts) {
      if (
        prior.profile !== policy.profile ||
        prior.policyHash !== policy.hash ||
        prior.experimentId !== policy.parameters.experimentId
      ) {
        return yield* Result.fail(
          failure(
            'state',
            `Prior receipt ${prior.sessionDate} (${prior.experimentId}) does not match ${policy.parameters.experimentId}`,
          ),
        )
      }
      if (prior.sessionIndex === undefined) {
        return yield* Result.fail(
          failure(
            'state',
            `Prior receipt ${prior.sessionDate} is missing sessionIndex required for cadence verification`,
          ),
        )
      }
      if (prior.currentTranche.length !== policy.universe.length) {
        return yield* Result.fail(
          failure('state', `Prior receipt ${prior.sessionDate} tranche length does not match policy universe`),
        )
      }
      if (seenDates.has(prior.sessionDate)) {
        return yield* Result.fail(failure('state', `Duplicate prior receipt sessionDate: ${prior.sessionDate}`))
      }
      if (seenIndices.has(prior.sessionIndex)) {
        return yield* Result.fail(failure('state', `Duplicate prior receipt sessionIndex: ${prior.sessionIndex}`))
      }
      if (prior.sessionDate >= sessionDate || prior.sessionIndex >= sessionIndex) {
        return yield* Result.fail(
          failure(
            'state',
            `Session ${sessionDate} (#${sessionIndex}) must be strictly after prior receipt ${prior.sessionDate} (#${prior.sessionIndex})`,
          ),
        )
      }
      seenDates.add(prior.sessionDate)
      seenIndices.add(prior.sessionIndex)
      validated.push({
        sessionDate: prior.sessionDate,
        sessionIndex: prior.sessionIndex,
        currentTranche: prior.currentTranche,
      })
    }

    const sortedAll = validated.toSorted((a, b) => a.sessionDate.localeCompare(b.sessionDate))
    for (let i = 1; i < sortedAll.length; i += 1) {
      if ((sortedAll[i]?.sessionIndex ?? -1) <= (sortedAll[i - 1]?.sessionIndex ?? -1)) {
        return yield* Result.fail(
          failure('state', 'Prior receipts have non-monotonic sessionDate vs sessionIndex ordering'),
        )
      }
    }

    const samePhase = sortedAll.filter((row) => (sessionIndex - row.sessionIndex) % cadence === 0)
    const maxPrior = Math.max(0, policy.parameters.trancheDepth - 1)
    const expectedPriorCount = Math.min(Math.floor(sessionIndex / cadence), maxPrior)
    if (samePhase.length < expectedPriorCount) {
      return yield* Result.fail(
        failure(
          'state',
          `Incomplete same-phase history for sessionIndex #${sessionIndex}: expected ${expectedPriorCount} prior cadence-${cadence} receipts, found ${samePhase.length}`,
        ),
      )
    }
    if (expectedPriorCount === 0) return []

    const selected = samePhase.slice(-expectedPriorCount)
    for (let k = 0; k < expectedPriorCount; k += 1) {
      const expectedIndex = sessionIndex - (expectedPriorCount - k) * cadence
      const actual = selected[k]
      if (actual === undefined || actual.sessionIndex !== expectedIndex) {
        return yield* Result.fail(
          failure(
            'state',
            `Same-phase cadence gap detected: expected sessionIndex ${expectedIndex} (cadence=${cadence}) before #${sessionIndex}, found #${String(actual?.sessionIndex)}`,
          ),
        )
      }
    }
    return selected.map((row) => row.currentTranche)
  })

export const planEquityKTrancheShadow = (
  rawInput: unknown,
  options: Pick<ShadowOptions, 'profile' | 'capitalBudgetCents'> & {
    readonly requireSteadyK4?: boolean
    readonly priorReceipts?: readonly EquityKTrancheShadowReceipt[]
  },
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

    let priorSamePhaseTranches: readonly (readonly number[])[]
    if (options.priorReceipts !== undefined) {
      if (decoded.priorSamePhaseTranches !== undefined) {
        return yield* Result.fail(
          failure(
            'state',
            'Cannot supply both --prior-receipts-dir and input.priorSamePhaseTranches; keep one phase-state owner',
          ),
        )
      }
      priorSamePhaseTranches = yield* derivePriorTranchesFromReceipts(
        options.priorReceipts,
        policy,
        decoded.sessionDate,
        decoded.sessionIndex,
      )
    } else {
      priorSamePhaseTranches = decoded.priorSamePhaseTranches ?? []
    }

    const market: EquityKTrancheMarketContext = {
      sessionDate: decoded.sessionDate,
      symbols: decoded.symbols,
      residualSeedScores: decoded.residualSeedScores,
      tugSeedScores: decoded.tugSeedScores,
      xbrlQualityScores: toFiniteOrNaN(decoded.xbrlQualityScores),
      priorSamePhaseTranches,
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

    const targetTrancheCount = policy.parameters.trancheDepth
    const trancheState: EquityKTranchePhaseState =
      decision.audit.trancheCount >= targetTrancheCount ? 'STEADY_K4' : 'WARMUP'
    if (options.requireSteadyK4 === true && trancheState !== 'STEADY_K4') {
      return yield* Result.fail(
        failure(
          'state',
          `--require-steady-k4 requires ${targetTrancheCount} blended tranches, but only ${decision.audit.trancheCount} active (${priorSamePhaseTranches.length} prior)`,
        ),
      )
    }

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
      ...(decoded.sessionIndex === undefined ? {} : { sessionIndex: decoded.sessionIndex }),
      trancheState,
      priorTrancheCount: priorSamePhaseTranches.length,
      targetTrancheCount,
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

const loadPriorReceiptsFromDir = (fs: FileSystem.FileSystem, directory: string) =>
  Effect.gen(function* () {
    const entries = yield* fs
      .readDirectory(directory)
      .pipe(Effect.mapError((cause) => failure('state', `Cannot read prior receipts directory: ${directory}`, cause)))
    const jsonFiles = entries.filter((name) => !name.startsWith('.') && name.endsWith('.json')).toSorted()
    return yield* Effect.forEach(jsonFiles, (file) =>
      Effect.gen(function* () {
        const fullPath = join(directory, file)
        const text = yield* fs
          .readFileString(fullPath)
          .pipe(Effect.mapError((cause) => failure('state', `Cannot read prior receipt file: ${fullPath}`, cause)))
        const json = yield* parseJson(text).pipe(
          Effect.mapError((cause) => failure('state', `Prior receipt is not valid JSON: ${fullPath}`, cause)),
        )
        return yield* Effect.fromResult(verifyEquityKTrancheShadowReceipt(json, fullPath))
      }),
    )
  })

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

      const priorReceipts =
        options.priorReceiptsDir === undefined
          ? undefined
          : yield* loadPriorReceiptsFromDir(fs, options.priorReceiptsDir)

      const timestamp = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      const receipt = yield* Effect.fromResult(
        planEquityKTrancheShadow(
          parsed,
          {
            profile: options.profile,
            capitalBudgetCents: options.capitalBudgetCents,
            requireSteadyK4: options.requireSteadyK4,
            ...(priorReceipts === undefined ? {} : { priorReceipts }),
          },
          timestamp,
        ),
      )

      const outputDir = dirname(options.output)
      const priorDir = options.priorReceiptsDir
      if (priorDir !== undefined) {
        const [realOutDir, realPriorDir] = yield* Effect.all([
          fs.realPath(resolve(outputDir)).pipe(Effect.orElseSucceed(() => resolve(outputDir))),
          fs.realPath(resolve(priorDir)).pipe(Effect.orElseSucceed(() => resolve(priorDir))),
        ])
        if (realOutDir === realPriorDir) {
          const expectedFilename = `session-${receipt.sessionIndex}.json`
          if (basename(options.output) !== expectedFilename) {
            return yield* failure(
              'config',
              `Receipts published into --prior-receipts-dir must use canonical session filename ${expectedFilename}`,
            )
          }
        }
      }
      const tmpPath = join(outputDir, `.${basename(options.output)}.tmp.${process.pid}.${randomUUID()}`)
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const stagedFile = yield* fs
                .open(tmpPath, newPrivateFile)
                .pipe(
                  Effect.mapError((cause) =>
                    failure('receipt', `Cannot stage temporary receipt file: ${tmpPath}`, cause),
                  ),
                )
              yield* writeRecord(stagedFile, receipt).pipe(
                Effect.mapError((cause) => failure('receipt', 'Failed writing equity K-tranche shadow receipt', cause)),
              )
            }),
          )
          yield* fs
            .link(tmpPath, options.output)
            .pipe(
              Effect.mapError((cause) =>
                failure('receipt', `Cannot publish new receipt file: ${options.output}`, cause),
              ),
            )
        }),
        fs.remove(tmpPath).pipe(Effect.ignore),
      )
      yield* fs.open(outputDir, { flag: 'r' }).pipe(
        Effect.flatMap((dir) => dir.sync),
        Effect.ignore,
      )

      return receipt
    }),
  )

if (import.meta.main) {
  const args = process.argv.slice(2)
  NodeRuntime.runMain(
    args.length === 1 && args[0] === '--help'
      ? Console.log(usage)
      : runEquityKTrancheShadow(args).pipe(
          Effect.tap((receipt) =>
            Console.log(
              JSON.stringify({
                schemaVersion: receipt.schemaVersion,
                experimentId: receipt.experimentId,
                profile: receipt.profile,
                sessionDate: receipt.sessionDate,
                trancheState: receipt.trancheState,
                priorTrancheCount: receipt.priorTrancheCount,
                targetTrancheCount: receipt.targetTrancheCount,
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
