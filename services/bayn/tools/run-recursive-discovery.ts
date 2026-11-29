import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'

import {
  EBhCandidateSchema,
  RegisteredCohortSchema,
  unsafeBrandStoppedEValue,
  type RegisteredCohort,
} from '../src/system-assessment/sequential-confidence'
import {
  CandidateBirthManifestSchema,
  evaluateRecursiveCandidate,
  type CandidateBirthManifest,
} from '../src/research/recursive-discovery'

const DiscoveryCliInputSchema = Schema.fromJsonString(
  Schema.Struct({
    manifest: CandidateBirthManifestSchema,
    registeredCohort: RegisteredCohortSchema,
    candidateReturns: Schema.Array(Schema.Finite),
    familyReturnMatrix: Schema.Array(Schema.Array(Schema.Finite)),
    incumbentSleeveReturns: Schema.Array(Schema.Array(Schema.Finite)),
    incumbentPortfolioReturns: Schema.Array(Schema.Finite),
    totalTrialsEvaluated: Schema.Int.check(Schema.isGreaterThan(0)),
    prospectiveReturnDiffsMicros: Schema.optional(Schema.Array(Schema.String)),
    cohortPeerSelectorEValues: Schema.optional(Schema.Array(EBhCandidateSchema)),
  }),
)

const seeded = (seed: number, length: number, mean: number, amp: number): number[] => {
  let state = seed >>> 0
  return Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return mean + amp * ((state / 0xffffffff) * 2 - 1)
  })
}

const runDemo = () => {
  const T = 240
  const inc1 = seeded(11, T, 0.0012, 0.007)
  const inc2 = seeded(22, T, 0.001, 0.006)
  const incPort = inc1.map((v, i) => 0.5 * v + 0.5 * (inc2[i] ?? 0))
  const ortho = seeded(777, T, 0.0038, 0.008)
  const noise = seeded(888, T, 0.0, 0.009)
  const baseManifest: CandidateBirthManifest = {
    schemaVersion: 'bayn.recursive-candidate-manifest.v1',
    candidateId: 'demo-ortho-alpha',
    cohortId: 'demo-cohort-1',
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
  const demoCohort: RegisteredCohort = {
    cohortId: 'demo-cohort-1',
    memberIds: ['demo-ortho-alpha', 'demo-overcap'],
    alphaNumerator: 1,
    alphaDenominator: 40,
  }
  const results = [
    Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: baseManifest,
        registeredCohort: demoCohort,
        candidateReturns: ortho,
        familyReturnMatrix: [ortho, noise],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 6,
        prospectiveReturnDiffsMicros: Array.from({ length: 180 }, (_, i) => (i % 2 === 0 ? 7_500n : -1_500n)),
      }),
    ),
    Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: {
          ...baseManifest,
          candidateId: 'demo-overcap',
          targetAumUsd: 50_000_000_000,
          referenceAdvUsd: 100_000_000,
        },
        registeredCohort: demoCohort,
        candidateReturns: ortho,
        familyReturnMatrix: [ortho, noise],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 6,
      }),
    ),
  ]
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
}

const arg = process.argv[2]
if (arg === '--demo' || arg === undefined) {
  runDemo()
} else {
  const decoded = Result.getOrThrow(Schema.decodeUnknownResult(DiscoveryCliInputSchema)(readFileSync(arg, 'utf8')))
  const evaluation = Result.getOrThrow(
    evaluateRecursiveCandidate({
      manifest: decoded.manifest,
      registeredCohort: decoded.registeredCohort,
      candidateReturns: decoded.candidateReturns,
      familyReturnMatrix: decoded.familyReturnMatrix,
      incumbentSleeveReturns: decoded.incumbentSleeveReturns,
      incumbentPortfolioReturns: decoded.incumbentPortfolioReturns,
      totalTrialsEvaluated: decoded.totalTrialsEvaluated,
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
  process.stdout.write(`${JSON.stringify(evaluation, null, 2)}\n`)
}
