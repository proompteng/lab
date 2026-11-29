import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Clock, Console, Data, Effect, FileSystem, Layer, Logger, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { strictParseOptions } from '@/src/schemas'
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
export const equityKTranchePhaseStateSchemaVersion = 'bayn.equity-ktranche-phase-state.v1' as const

export type EquityKTranchePhaseState = 'WARMUP' | 'STEADY_K4'

const defaultBudgetCents = 250_000 // $2,500 (2.5% micro-experiment cap on $100k shadow equity)

const isProfileFlag = Schema.is(Schema.Enum(ShadowProfileFlag))

const NullableFinite = Schema.NullOr(Schema.Finite)
const SessionDateSchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

const PhaseStateFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(equityKTranchePhaseStateSchemaVersion),
  experimentId: Schema.String,
  profile: Schema.Enum(EquityKTrancheProfile),
  policyHash: Schema.String,
  symbols: Schema.Array(Schema.String),
  lastSessionDate: SessionDateSchema,
  recentSamePhaseTranches: Schema.Array(Schema.Array(Schema.Finite)),
})

export type EquityKTranchePhaseStateFile = typeof PhaseStateFileSchema.Type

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
  '  [--state-file <phase-state.json>] [--require-steady-k4]',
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
            'state-file': { type: 'string' },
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
      'state-file': stateFile,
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
      (stateFile !== undefined && stateFile.trim().length === 0) ||
      (budget !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(budget))
    ) {
      return yield* Result.fail(failure('config', usage))
    }

    if (stateFile !== undefined) {
      const resolvedOutput = resolve(output)
      const resolvedState = resolve(stateFile)
      const resolvedLock = resolve(`${stateFile}.lock`)
      if (resolvedOutput === resolvedState || resolvedOutput === resolvedLock) {
        return yield* Result.fail(
          failure('config', '--output and --state-file (or its .lock file) must refer to distinct paths'),
        )
      }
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
      ...(stateFile === undefined ? {} : { stateFile }),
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

export const planEquityKTrancheShadow = (
  rawInput: unknown,
  options: Pick<ShadowOptions, 'profile' | 'capitalBudgetCents'> & {
    readonly requireSteadyK4?: boolean
    readonly stateFileOwned?: boolean
    readonly persistedPhaseState?: EquityKTranchePhaseStateFile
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
    if (options.stateFileOwned === true && decoded.priorSamePhaseTranches !== undefined) {
      return yield* Result.fail(
        failure(
          'state',
          'Cannot supply both --state-file and input.priorSamePhaseTranches; keep one phase-state owner',
        ),
      )
    }
    if (options.persistedPhaseState !== undefined) {
      if (decoded.priorSamePhaseTranches !== undefined) {
        return yield* Result.fail(
          failure(
            'state',
            'Cannot supply both --state-file and input.priorSamePhaseTranches; keep one phase-state owner',
          ),
        )
      }
      const state = options.persistedPhaseState
      if (
        state.profile !== policy.profile ||
        state.policyHash !== policy.hash ||
        state.experimentId !== policy.parameters.experimentId
      ) {
        return yield* Result.fail(
          failure(
            'state',
            `Phase state profile/hash (${state.experimentId}) does not match ${policy.parameters.experimentId}`,
          ),
        )
      }
      if (
        state.symbols.length !== policy.universe.length ||
        state.symbols.some((symbol, idx) => symbol !== policy.universe[idx])
      ) {
        return yield* Result.fail(failure('state', 'Phase state symbols do not match the canonical policy universe'))
      }
      if (decoded.sessionDate <= state.lastSessionDate) {
        return yield* Result.fail(
          failure(
            'state',
            `Session date ${decoded.sessionDate} must be strictly after persisted lastSessionDate ${state.lastSessionDate}`,
          ),
        )
      }
      if (state.recentSamePhaseTranches.length > policy.parameters.trancheDepth - 1) {
        return yield* Result.fail(
          failure('state', `Phase state has too many prior tranches (${state.recentSamePhaseTranches.length})`),
        )
      }
      priorSamePhaseTranches = state.recentSamePhaseTranches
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

const PhaseStateLockSchema = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
  pid: Schema.Finite,
  hostname: Schema.String,
  acquiredAtMs: Schema.Finite,
})

const STALE_PHASE_STATE_LOCK_MS = 5 * 60_000

const isLocalProcessDead = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

const acquirePhaseStateLock = (fs: FileSystem.FileSystem, stateFile: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const lockPath = `${stateFile}.lock`
      const token = randomUUID()
      const localHost = hostname()
      const deadline = (yield* Clock.currentTimeMillis) + 5_000
      for (;;) {
        const now = yield* Clock.currentTimeMillis
        const payload = { token, pid: process.pid, hostname: localHost, acquiredAtMs: now }
        const created = yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(lockPath, newPrivateFile)
            yield* writeRecord(file, payload)
            return { lockPath, token }
          }),
        ).pipe(Effect.result)
        if (Result.isSuccess(created)) return created.success
        const err = created.failure
        if (err._tag === 'PlatformError' && err.reason._tag === 'AlreadyExists') {
          const existingRaw = yield* fs.readFileString(lockPath).pipe(Effect.result)
          if (Result.isSuccess(existingRaw)) {
            const parsedLock = yield* parseJson(existingRaw.success).pipe(
              Effect.flatMap((json) =>
                Effect.fromResult(Schema.decodeUnknownResult(PhaseStateLockSchema, strictParseOptions)(json)),
              ),
              Effect.result,
            )
            let deadOwner = false
            let expired = false
            if (Result.isSuccess(parsedLock)) {
              deadOwner = parsedLock.success.hostname === localHost && isLocalProcessDead(parsedLock.success.pid)
              expired = now - parsedLock.success.acquiredAtMs >= STALE_PHASE_STATE_LOCK_MS
            } else {
              // Do not reclaim a brand-new lockfile whose creator is mid-write; require mtime age >= stale threshold.
              const info = yield* fs.stat(lockPath).pipe(Effect.result)
              if (Result.isSuccess(info) && info.success.mtime._tag === 'Some') {
                expired = now - info.success.mtime.value.getTime() >= STALE_PHASE_STATE_LOCK_MS
              }
            }
            if (deadOwner || expired) {
              const staleToken = Result.isSuccess(parsedLock) ? parsedLock.success.token : null
              const claimSuffix =
                staleToken !== null
                  ? staleToken.replaceAll(/[^A-Za-z0-9_-]/g, '')
                  : `corrupt-${Math.trunc(now / STALE_PHASE_STATE_LOCK_MS)}`
              const claimPath = `${lockPath}.reclaim.${claimSuffix}`
              const claimed = yield* Effect.scoped(fs.open(claimPath, newPrivateFile).pipe(Effect.as(claimPath))).pipe(
                Effect.result,
              )
              if (Result.isSuccess(claimed)) {
                yield* Effect.ensuring(
                  Effect.gen(function* () {
                    const currentRaw = yield* fs.readFileString(lockPath).pipe(Effect.result)
                    if (Result.isFailure(currentRaw)) return
                    const currentParsed = yield* parseJson(currentRaw.success).pipe(
                      Effect.flatMap((json) =>
                        Effect.fromResult(Schema.decodeUnknownResult(PhaseStateLockSchema, strictParseOptions)(json)),
                      ),
                      Effect.result,
                    )
                    if (staleToken !== null) {
                      if (Result.isSuccess(currentParsed) && currentParsed.success.token === staleToken) {
                        yield* fs.remove(lockPath).pipe(Effect.ignore)
                      }
                    } else if (Result.isFailure(currentParsed)) {
                      const info = yield* fs.stat(lockPath).pipe(Effect.result)
                      if (
                        Result.isSuccess(info) &&
                        info.success.mtime._tag === 'Some' &&
                        now - info.success.mtime.value.getTime() >= STALE_PHASE_STATE_LOCK_MS
                      ) {
                        yield* fs.remove(lockPath).pipe(Effect.ignore)
                      }
                    }
                  }),
                  fs.remove(claimPath).pipe(Effect.ignore),
                )
                continue
              }
            }
          }
          if (now < deadline) {
            yield* Effect.sleep('25 millis')
            continue
          }
        }
        return yield* failure('state', `Cannot acquire exclusive phase-state lock: ${lockPath}`, err)
      }
    }),
    ({ lockPath, token }) =>
      fs.readFileString(lockPath).pipe(
        Effect.flatMap(parseJson),
        Effect.flatMap((json) =>
          Effect.fromResult(Schema.decodeUnknownResult(PhaseStateLockSchema, strictParseOptions)(json)),
        ),
        Effect.flatMap((owner) => (owner.token === token ? fs.remove(lockPath) : Effect.void)),
        Effect.ignore,
      ),
  )

const canonicalTargetPath = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.realPath(dirname(resolve(filePath))).pipe(
    Effect.map((realDir) => join(realDir, basename(resolve(filePath)))),
    Effect.orElseSucceed(() => resolve(filePath)),
  )

export const runEquityKTrancheShadow = (args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const options = yield* Effect.fromResult(parseOptions(args))
      const fs = yield* FileSystem.FileSystem
      if (options.stateFile !== undefined) {
        const [canonicalOut, canonicalState, canonicalLock] = yield* Effect.all([
          canonicalTargetPath(fs, options.output),
          canonicalTargetPath(fs, options.stateFile),
          canonicalTargetPath(fs, `${options.stateFile}.lock`),
        ])
        if (canonicalOut === canonicalState || canonicalOut === canonicalLock) {
          return yield* failure('config', '--output and --state-file (or its .lock file) must refer to distinct paths')
        }
      }
      const rawText = yield* fs
        .readFileString(options.input)
        .pipe(Effect.mapError((cause) => failure('input', `Cannot read input file: ${options.input}`, cause)))
      const parsed = yield* parseJson(rawText).pipe(
        Effect.mapError((cause) => failure('input', `Input file is not valid JSON: ${options.input}`, cause)),
      )

      if (options.stateFile !== undefined) {
        yield* acquirePhaseStateLock(fs, options.stateFile)
      }

      let persistedPhaseState: EquityKTranchePhaseStateFile | undefined
      if (options.stateFile !== undefined) {
        const exists = yield* fs
          .exists(options.stateFile)
          .pipe(Effect.mapError((cause) => failure('state', `Cannot inspect state file: ${options.stateFile}`, cause)))
        if (exists) {
          const stateRaw = yield* fs
            .readFileString(options.stateFile)
            .pipe(Effect.mapError((cause) => failure('state', `Cannot read state file: ${options.stateFile}`, cause)))
          const stateJson = yield* parseJson(stateRaw).pipe(
            Effect.mapError((cause) => failure('state', `State file is not valid JSON: ${options.stateFile}`, cause)),
          )
          persistedPhaseState = yield* Effect.fromResult(
            Schema.decodeUnknownResult(
              PhaseStateFileSchema,
              strictParseOptions,
            )(stateJson).pipe(
              Result.mapError((cause) => failure('state', `Invalid phase state file: ${options.stateFile}`, cause)),
            ),
          )
        }
      }

      const timestamp = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      const receipt = yield* Effect.fromResult(
        planEquityKTrancheShadow(
          parsed,
          {
            profile: options.profile,
            capitalBudgetCents: options.capitalBudgetCents,
            requireSteadyK4: options.requireSteadyK4,
            stateFileOwned: options.stateFile !== undefined,
            ...(persistedPhaseState === undefined ? {} : { persistedPhaseState }),
          },
          timestamp,
        ),
      )

      let tmpStatePath: string | undefined
      if (options.stateFile !== undefined) {
        const policy = yield* Effect.fromResult(resolvePolicy(options.profile))
        const prior = persistedPhaseState?.recentSamePhaseTranches ?? []
        const maxPrior = Math.max(0, policy.parameters.trancheDepth - 1)
        const nextTranches = maxPrior === 0 ? [] : [...prior, receipt.currentTranche].slice(-maxPrior)
        const nextState: EquityKTranchePhaseStateFile = {
          schemaVersion: equityKTranchePhaseStateSchemaVersion,
          experimentId: receipt.experimentId,
          profile: receipt.profile,
          policyHash: receipt.policyHash,
          symbols: [...policy.universe],
          lastSessionDate: receipt.sessionDate,
          recentSamePhaseTranches: nextTranches,
        }
        tmpStatePath = `${options.stateFile}.tmp.${process.pid}.${randomUUID()}`
        const stagedPath = tmpStatePath
        yield* Effect.scoped(
          Effect.gen(function* () {
            const tmpFile = yield* fs
              .open(stagedPath, newPrivateFile)
              .pipe(
                Effect.mapError((cause) =>
                  failure('state', `Cannot create temporary state file: ${stagedPath}`, cause),
                ),
              )
            yield* writeRecord(tmpFile, nextState).pipe(
              Effect.mapError((cause) => failure('state', `Failed writing phase state: ${stagedPath}`, cause)),
            )
          }),
        ).pipe(Effect.tapError(() => fs.remove(stagedPath).pipe(Effect.ignore)))
      }

      const cleanupStagedState = () =>
        tmpStatePath === undefined ? Effect.void : fs.remove(tmpStatePath).pipe(Effect.ignore)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const receiptFile = yield* fs
            .open(options.output, newPrivateFile)
            .pipe(
              Effect.mapError((cause) =>
                failure('receipt', `Cannot create new receipt file: ${options.output}`, cause),
              ),
            )
          yield* writeRecord(receiptFile, receipt).pipe(
            Effect.mapError((cause) => failure('receipt', 'Failed writing equity K-tranche shadow receipt', cause)),
          )
        }),
      ).pipe(Effect.tapError(cleanupStagedState))

      yield* fs.open(dirname(options.output), { flag: 'r' }).pipe(
        Effect.flatMap((dir) => dir.sync),
        Effect.ignore,
      )

      if (options.stateFile !== undefined && tmpStatePath !== undefined) {
        const stateFile = options.stateFile
        const stagedPath = tmpStatePath
        yield* fs.rename(stagedPath, stateFile).pipe(
          Effect.mapError((cause) => failure('state', `Failed committing phase state: ${stateFile}`, cause)),
          Effect.tapError(() =>
            Effect.all([fs.remove(stagedPath).pipe(Effect.ignore), fs.remove(options.output).pipe(Effect.ignore)]),
          ),
        )
        yield* fs.open(dirname(stateFile), { flag: 'r' }).pipe(
          Effect.flatMap((dir) => dir.sync),
          Effect.ignore,
        )
      }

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
