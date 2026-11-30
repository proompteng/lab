import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { NodeRuntime } from '@effect/platform-node'
import { Data, Effect, Schema } from 'effect'

import {
  CohortRegistrySnapshotSchema,
  EBhCandidateSchema,
  RegisteredCohortSchema,
  createCohortRegistry,
  defaultCohortLifetimeAlphaBudget,
  hashRegisteredCohort,
  unsafeBrandStoppedEValue,
  type RegisteredCohort,
} from '../src/system-assessment/sequential-confidence'
import { PositiveFiniteSchema, PositiveIntegerSchema, UtcInstantSchema } from '../src/schemas'
import {
  CandidateBirthManifestSchema,
  evaluateRecursiveCandidate,
  type CandidateBirthManifest,
} from '../src/research/recursive-discovery'

class RecursiveDiscoveryCliError extends Data.TaggedError('RecursiveDiscoveryCliError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

const RegisterCohortCliInputSchema = Schema.fromJsonString(
  Schema.Struct({
    cohort: RegisteredCohortSchema,
    committedAt: UtcInstantSchema,
    lifetimeAlphaNumerator: Schema.optional(PositiveIntegerSchema),
    lifetimeAlphaDenominator: Schema.optional(PositiveIntegerSchema),
  }),
)

const DiscoveryCliInputSchema = Schema.fromJsonString(
  Schema.Struct({
    manifest: CandidateBirthManifestSchema,
    registeredCohort: RegisteredCohortSchema,
    candidateReturns: Schema.Array(Schema.Finite),
    candidateDailyTurnover: Schema.optional(Schema.Array(Schema.Finite)),
    familyReturnMatrix: Schema.Array(Schema.Array(Schema.Finite)),
    familyDailyTurnoverMatrix: Schema.optional(Schema.Array(Schema.Array(Schema.Finite))),
    incumbentSleeveReturns: Schema.Array(Schema.Array(Schema.Finite)),
    incumbentPortfolioReturns: Schema.Array(Schema.Finite),
    totalTrialsEvaluated: Schema.Int.check(Schema.isGreaterThan(0)),
    cpcvDesign: Schema.optional(
      Schema.Struct({
        testGroups: Schema.Literals([2, 3]),
        purgeBars: PositiveIntegerSchema,
        embargoBars: PositiveIntegerSchema,
      }),
    ),
    trialSharpeVariance: Schema.optional(PositiveFiniteSchema),
    prospectiveDates: Schema.optional(Schema.Array(Schema.String)),
    prospectiveReturnDiffsMicros: Schema.optional(Schema.Array(Schema.String)),
    cohortPeerSelectorEValues: Schema.optional(Schema.Array(EBhCandidateSchema)),
  }),
)

const CohortRegistryJsonSchema = Schema.fromJsonString(CohortRegistrySnapshotSchema)

const loadRegistry = (registryPath: string) =>
  Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => {
        if (!existsSync(registryPath)) {
          throw new Error(`Committed cohort registry file not found: ${registryPath}`)
        }
        return readFileSync(registryPath, 'utf8')
      },
      catch: (cause) =>
        new RecursiveDiscoveryCliError({ message: `Failed to read cohort registry ${registryPath}`, cause }),
    })
    const snapshot = yield* Schema.decodeUnknownEffect(CohortRegistryJsonSchema)(raw).pipe(
      Effect.mapError((cause) => new RecursiveDiscoveryCliError({ message: 'Invalid cohort registry JSON', cause })),
    )
    return yield* Effect.fromResult(
      createCohortRegistry(snapshot.records, {
        alphaNumerator: snapshot.lifetimeAlphaNumerator,
        alphaDenominator: snapshot.lifetimeAlphaDenominator,
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new RecursiveDiscoveryCliError({ message: `Failed to load cohort registry: ${cause.message}`, cause }),
      ),
    )
  })

const seeded = (seed: number, length: number, mean: number, amp: number): number[] => {
  let state = seed >>> 0
  return Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return mean + amp * ((state / 0xffffffff) * 2 - 1)
  })
}

const runDemo = Effect.gen(function* () {
  const T = 240
  const inc1 = seeded(11, T, 0.0012, 0.007)
  const inc2 = seeded(22, T, 0.001, 0.006)
  const incPort = inc1.map((v, i) => 0.5 * v + 0.5 * (inc2[i] ?? 0))
  const ortho = seeded(777, T, 0.0038, 0.008)
  const noise = seeded(888, T, 0.0, 0.009)
  const demoCohort: RegisteredCohort = {
    cohortId: 'demo-cohort-1',
    memberIds: ['demo-ortho-alpha', 'demo-overcap'],
    alphaNumerator: 1,
    alphaDenominator: 40,
  }
  const registry = yield* Effect.fromResult(createCohortRegistry())
  const committed = yield* Effect.fromResult(registry.register(demoCohort, '2026-10-01T13:00:00.000Z'))
  const baseManifest: CandidateBirthManifest = {
    schemaVersion: 'bayn.recursive-candidate-manifest.v1',
    candidateId: 'demo-ortho-alpha',
    cohortId: 'demo-cohort-1',
    cohortDigest: committed.cohortDigest,
    generation: 1,
    family: 'etf-noise-area',
    universe: ['QQQ', 'SMH'],
    parameters: {
      lookbackSessions: 14,
      bandMultiplierBps: 12_000,
      rebalanceDeadbandBps: 500,
      stopAtrMultipleBps: 15_000,
      collarFloorBps: 50,
      collarCapBps: 150,
      volTargetBps: 1_500,
    },
    oneWaySlippageBps: 3,
    impactCoeffBps: 10,
    targetAumUsd: 250_000,
    referenceAdvUsd: 500_000_000,
    cohortAlphaNumerator: 1,
    cohortAlphaDenominator: 40,
    bornAt: '2026-10-01T13:30:00.000Z',
  }
  const first = yield* Effect.fromResult(
    evaluateRecursiveCandidate({
      manifest: baseManifest,
      registeredCohort: demoCohort,
      cohortRegistry: registry,
      candidateReturns: ortho,
      familyReturnMatrix: [ortho, noise],
      incumbentSleeveReturns: [inc1, inc2],
      incumbentPortfolioReturns: incPort,
      totalTrialsEvaluated: 6,
      prospectiveReturnDiffsMicros: Array.from({ length: 180 }, (_, i) => (i % 2 === 0 ? 7_500n : -1_500n)),
    }),
  )
  const second = yield* Effect.fromResult(
    evaluateRecursiveCandidate({
      manifest: {
        ...baseManifest,
        candidateId: 'demo-overcap',
        targetAumUsd: 50_000_000_000,
        referenceAdvUsd: 100_000_000,
      },
      registeredCohort: demoCohort,
      cohortRegistry: registry,
      candidateReturns: ortho,
      familyReturnMatrix: [ortho, noise],
      incumbentSleeveReturns: [inc1, inc2],
      incumbentPortfolioReturns: incPort,
      totalTrialsEvaluated: 6,
    }),
  )
  yield* Effect.sync(() => {
    process.stdout.write(`${JSON.stringify([first, second], null, 2)}\n`)
  })
})

const sleepMs = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const withRegistryFileLock = <T>(registryPath: string, fn: () => T): T => {
  const lockPath = `${registryPath}.lock`
  const deadline = Date.now() + 5_000
  let lockFd: number | undefined
  while (lockFd === undefined) {
    try {
      lockFd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' || Date.now() >= deadline) {
        throw new Error(`Could not acquire exclusive cohort registry lock ${lockPath}: ${String(error)}`)
      }
      sleepMs(10)
    }
  }
  try {
    return fn()
  } finally {
    try {
      closeSync(lockFd)
    } finally {
      try {
        unlinkSync(lockPath)
      } catch {
        // Best-effort unlock cleanup
      }
    }
  }
}

const writeRegistryAtomically = (registryPath: string, payload: string) => {
  const tmpPath = `${registryPath}.tmp.${process.pid}.${randomUUID()}`
  const bytes = Buffer.from(payload, 'utf8')
  const fd = openSync(tmpPath, 'wx', 0o600)
  let closed = false
  try {
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset)
      if (written <= 0) {
        throw new Error(`Incomplete cohort registry write: wrote ${offset} of ${bytes.byteLength} bytes`)
      }
      offset += written
    }
    fsyncSync(fd)
    closeSync(fd)
    closed = true
    renameSync(tmpPath, registryPath)
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd)
      } catch {
        // Best-effort fd cleanup
      }
    }
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup
    }
    throw error
  }
}

const runRegisterCohort = (cohortFile: string, registryPath: string) =>
  Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => readFileSync(cohortFile, 'utf8'),
      catch: (cause) =>
        new RecursiveDiscoveryCliError({ message: `Failed to read cohort registration file ${cohortFile}`, cause }),
    })
    const decoded = yield* Schema.decodeUnknownEffect(RegisterCohortCliInputSchema)(raw).pipe(
      Effect.mapError(
        (cause) => new RecursiveDiscoveryCliError({ message: 'Invalid cohort registration JSON', cause }),
      ),
    )
    const committed = yield* Effect.try({
      try: () =>
        withRegistryFileLock(registryPath, () => {
          const existing = existsSync(registryPath)
            ? (() => {
                const snap = Schema.decodeUnknownSync(CohortRegistryJsonSchema)(readFileSync(registryPath, 'utf8'))
                const loaded = createCohortRegistry(snap.records, {
                  alphaNumerator: snap.lifetimeAlphaNumerator,
                  alphaDenominator: snap.lifetimeAlphaDenominator,
                })
                if (loaded._tag === 'Failure') throw new Error(loaded.failure.message)
                return loaded.success
              })()
            : (() => {
                const lifetime =
                  decoded.lifetimeAlphaNumerator !== undefined && decoded.lifetimeAlphaDenominator !== undefined
                    ? {
                        alphaNumerator: decoded.lifetimeAlphaNumerator,
                        alphaDenominator: decoded.lifetimeAlphaDenominator,
                      }
                    : defaultCohortLifetimeAlphaBudget
                const created = createCohortRegistry([], lifetime)
                if (created._tag === 'Failure') throw new Error(created.failure.message)
                return created.success
              })()
          const result = existing.register(decoded.cohort, decoded.committedAt)
          if (result._tag === 'Failure') throw new Error(result.failure.message)
          writeRegistryAtomically(registryPath, `${JSON.stringify(existing.snapshot(), null, 2)}\n`)
          return result.success
        }),
      catch: (cause) =>
        new RecursiveDiscoveryCliError({ message: `Failed to commit cohort registration to ${registryPath}`, cause }),
    })
    yield* Effect.sync(() => {
      process.stdout.write(`${JSON.stringify(committed, null, 2)}\n`)
    })
  })

const runEvaluation = (inputFile: string, registryPath: string) =>
  Effect.gen(function* () {
    const registry = yield* loadRegistry(registryPath)
    const raw = yield* Effect.try({
      try: () => readFileSync(inputFile, 'utf8'),
      catch: (cause) =>
        new RecursiveDiscoveryCliError({ message: `Failed to read evaluation input ${inputFile}`, cause }),
    })
    const decoded = yield* Schema.decodeUnknownEffect(DiscoveryCliInputSchema)(raw).pipe(
      Effect.mapError((cause) => new RecursiveDiscoveryCliError({ message: 'Invalid evaluation input JSON', cause })),
    )
    const computedDigest = yield* Effect.fromResult(hashRegisteredCohort(decoded.registeredCohort))
    if (computedDigest !== decoded.manifest.cohortDigest) {
      return yield* new RecursiveDiscoveryCliError({
        message: `Supplied registeredCohort digest ${computedDigest} disagrees with manifest.cohortDigest ${decoded.manifest.cohortDigest}`,
      })
    }
    const evaluation = yield* Effect.fromResult(
      evaluateRecursiveCandidate({
        manifest: decoded.manifest,
        registeredCohort: decoded.registeredCohort,
        cohortRegistry: registry,
        candidateReturns: decoded.candidateReturns,
        ...(decoded.candidateDailyTurnover === undefined
          ? {}
          : { candidateDailyTurnover: decoded.candidateDailyTurnover }),
        familyReturnMatrix: decoded.familyReturnMatrix,
        ...(decoded.familyDailyTurnoverMatrix === undefined
          ? {}
          : { familyDailyTurnoverMatrix: decoded.familyDailyTurnoverMatrix }),
        incumbentSleeveReturns: decoded.incumbentSleeveReturns,
        incumbentPortfolioReturns: decoded.incumbentPortfolioReturns,
        totalTrialsEvaluated: decoded.totalTrialsEvaluated,
        ...(decoded.cpcvDesign === undefined ? {} : { cpcvDesign: decoded.cpcvDesign }),
        ...(decoded.trialSharpeVariance === undefined ? {} : { trialSharpeVariance: decoded.trialSharpeVariance }),
        ...(decoded.prospectiveDates === undefined ? {} : { prospectiveDates: decoded.prospectiveDates }),
        ...(decoded.prospectiveReturnDiffsMicros === undefined
          ? {}
          : { prospectiveReturnDiffsMicros: decoded.prospectiveReturnDiffsMicros.map(BigInt) }),
        ...(decoded.cohortPeerSelectorEValues === undefined
          ? {}
          : {
              cohortPeerSelectorEValues: decoded.cohortPeerSelectorEValues.map((peer) => ({
                strategyId: peer.strategyId,
                selectorEValue: unsafeBrandStoppedEValue(BigInt(peer.eValue.wealth), BigInt(peer.eValue.initialWealth)),
              })),
            }),
      }),
    )
    yield* Effect.sync(() => {
      process.stdout.write(`${JSON.stringify(evaluation, null, 2)}\n`)
    })
  })

const main = Effect.gen(function* () {
  const arg = process.argv[2]
  if (arg === '--demo' || arg === undefined) {
    return yield* runDemo
  }
  if (arg === '--register-cohort') {
    const cohortFile = process.argv[3]
    const registryPath = process.argv[4]
    if (cohortFile === undefined || registryPath === undefined) {
      return yield* new RecursiveDiscoveryCliError({
        message: 'Usage: run-recursive-discovery.ts --register-cohort <cohort.json> <registry.json>',
      })
    }
    return yield* runRegisterCohort(cohortFile, registryPath)
  }
  const registryFlag = process.argv[3]
  const registryPath = process.argv[4]
  if (registryFlag !== '--registry' || registryPath === undefined) {
    return yield* new RecursiveDiscoveryCliError({
      message: 'Usage: run-recursive-discovery.ts <evaluation.json> --registry <committed-registry.json>',
    })
  }
  return yield* runEvaluation(arg, registryPath)
})

if (import.meta.main) {
  NodeRuntime.runMain(main)
}
