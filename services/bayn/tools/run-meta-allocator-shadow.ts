import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Cause, Console, Data, Effect, FileSystem, Option, Result, Schema } from 'effect'

import { COMPOUNDING_SCALE, defaultCompoundingPolicy } from '../src/compounding/kernel'
import { defaultMetaScoreUpdateConfig } from '../src/compounding/meta-allocator'
import {
  ShadowAdvisorConfigSchema,
  ShadowSessionSchema,
  evaluateShadowCompoundingStep,
  initializeShadowCompounding,
  type ShadowSession,
} from '../src/compounding/shadow-advisor'
import { strictParseOptions } from '../src/schemas'

class ShadowReplayError extends Data.TaggedError('ShadowReplayError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

const ShadowReplaySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.shadow-compounding-replay.v1'),
  config: ShadowAdvisorConfigSchema,
  sessions: Schema.Array(ShadowSessionSchema).check(Schema.isMinLength(1)),
})
type ShadowReplay = typeof ShadowReplaySchema.Type
const decodeReplay = Schema.decodeUnknownEffect(Schema.fromJsonString(ShadowReplaySchema))

const demo: ShadowReplay = {
  schemaVersion: 'bayn.shadow-compounding-replay.v1',
  config: {
    initialWealthMicros: '100000000000',
    initialPeakMicros: '100000000000',
    maxDrawdownMicros: defaultCompoundingPolicy.maxDrawdownMicros,
    maxStepLossMicros: defaultCompoundingPolicy.maxStepLossMicros,
    maxLeverageMicros: '1000000',
    maxStepCostMicros: '1000000',
    aggregateExperimentCapMicros: '50000',
    shadowMicroCapMicros: '25000',
    floorScoreMicros: defaultMetaScoreUpdateConfig.floorScoreMicros,
    learningRateMicros: defaultMetaScoreUpdateConfig.learningRateMicros,
    decay: { returnBoundMicros: '50000', betMicros: '10000000', thresholdMultiplier: '2' },
    sleeves: [
      {
        sleeveId: 'B0',
        manifestGen: 0,
        ownedSymbols: ['SPY'],
        initialScoreMicros: '2000000',
        maxWeightMicros: '250000',
      },
      {
        sleeveId: 'Macro V3',
        manifestGen: 0,
        ownedSymbols: ['TLT'],
        initialScoreMicros: '1000000',
        maxWeightMicros: '650000',
      },
      {
        sleeveId: 'Sleeve #3',
        manifestGen: 0,
        ownedSymbols: ['XLF'],
        initialScoreMicros: '1000000',
        maxWeightMicros: '500000',
      },
    ],
  },
  sessions: (
    ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'] as const
  ).map((sessionDate, index): ShadowSession => {
    const macroReturn = index >= 2 && index <= 4 ? '-40000' : '2500'
    return {
      sessionDate,
      actions:
        index === 0
          ? ['B0', 'Macro V3'].flatMap((sleeveId) => [
              { _tag: 'ApplyEvidence', sleeveId, evidenceGen: 0 },
              { _tag: 'QualifyPaper', sleeveId },
              { _tag: 'PromoteShadow', sleeveId, killEpoch: 0 },
            ])
          : index === 3
            ? [{ _tag: 'AuthorizeMicroExperiment', sleeveId: 'Sleeve #3', killEpoch: 0 }]
            : [],
      marketAvailable: true,
      carryReturnMicros: '100',
      realizedCostMicros: '1000000',
      observations: [
        { sleeveId: 'B0', returnMicros: '6000', decayDiffMicros: '6000', manifestGen: 0, hasPendingExposure: false },
        {
          sleeveId: 'Macro V3',
          returnMicros: macroReturn,
          decayDiffMicros: macroReturn,
          manifestGen: 0,
          hasPendingExposure: false,
        },
        {
          sleeveId: 'Sleeve #3',
          returnMicros: '1200',
          decayDiffMicros: '1200',
          manifestGen: 0,
          hasPendingExposure: false,
        },
      ],
    }
  }),
}

// Leave the exact wealth and receipts in integer space; only presentation uses floating-point logs.
const logPositiveInteger = (value: bigint) => {
  const digits = value.toString()
  const prefix = digits.slice(0, 16)
  return Math.log(Number(prefix)) + (digits.length - prefix.length) * Math.LN10
}

const replay = (input: ShadowReplay, source: 'demo' | 'input') =>
  Result.gen(function* () {
    let state = yield* initializeShadowCompounding(input.config)
    const openingWealth = state.wealthMicros
    const snapshots = []
    const twiceScale = 2n * COMPOUNDING_SCALE
    let static5050: number | null = 0
    for (const session of input.sessions) {
      const { state: next, receipt } = yield* evaluateShadowCompoundingStep(state, session)
      state = next
      snapshots.push(receipt)
      const b0 = session.observations.find(({ sleeveId }) => sleeveId === 'B0')
      const macro = session.observations.find(({ sleeveId }) => sleeveId === 'Macro V3')
      if (b0 === undefined || macro === undefined) {
        return yield* Result.fail(
          new ShadowReplayError({ message: 'The static 50/50 baseline requires B0 and Macro V3' }),
        )
      }
      const gross = twiceScale + BigInt(b0.returnMicros) + BigInt(macro.returnMicros)
      static5050 =
        gross === 0n || static5050 === null
          ? null
          : static5050 + (logPositiveInteger(gross) - logPositiveInteger(twiceScale))
    }
    const advisory =
      state.wealthMicros === 0n ? null : logPositiveInteger(state.wealthMicros) - logPositiveInteger(openingWealth)
    return {
      schemaVersion: 'bayn.shadow-compounding-report.v1' as const,
      source,
      grantsLiveCapitalAuthority: false as const,
      snapshots,
      cumulativeLogGrowth: {
        advisory,
        static5050,
        advisoryMinusStatic5050: advisory === null || static5050 === null ? null : advisory - static5050,
      },
    }
  })

const loadReplay = Effect.fn('bayn.shadow-compounding.load-replay')(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const raw = yield* fs
    .readFileString(path)
    .pipe(Effect.mapError((cause) => new ShadowReplayError({ message: 'Unable to read replay input file', cause })))
  return yield* decodeReplay(raw, strictParseOptions).pipe(
    Effect.mapError(
      (cause) => new ShadowReplayError({ message: 'Invalid bayn.shadow-compounding-replay.v1 JSON', cause }),
    ),
  )
})

const main = Effect.gen(function* () {
  const args = process.argv.slice(2)
  const demoMode = args.length === 1 && args[0] === '--demo'
  const path = args[1]
  if (
    !demoMode &&
    (args.length !== 2 || args[0] !== '--input' || path === undefined || path.length === 0 || path.startsWith('--'))
  ) {
    return yield* new ShadowReplayError({
      message: 'Usage: bun services/bayn/tools/run-meta-allocator-shadow.ts (--demo | --input <replay.json>)',
    })
  }
  const input = path === undefined ? demo : yield* loadReplay(path)
  const report = yield* Effect.fromResult(replay(input, demoMode ? 'demo' : 'input'))
  yield* Console.log(JSON.stringify(report, null, 2))
})

if (import.meta.main) {
  NodeRuntime.runMain(
    main.pipe(
      Effect.tapCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void
        const failure = Cause.findErrorOption(cause)
        return Console.error(Option.isSome(failure) ? failure.value.message : 'Unexpected shadow replay failure')
      }),
      // @effect-diagnostics-next-line strictEffectProvide:off -- local file system composition root
      Effect.provide(NodeFileSystem.layer),
    ),
    { disableErrorReporting: true },
  )
}
