import { Effect, FileSystem, Schema } from 'effect'

import { sha256 } from '../hash'
import { Sha256Schema, strictParseOptions } from '../schemas'
import { SystemAssessmentError } from './economics'
import { observeSizingReplayExecution } from './replay-execution'
import { ReplayImagePlatform } from './replay-image-platform'
import type { SizingReplayObservationTarget } from './replay-execution'

const Container = Schema.Struct({ containerId: Sha256Schema, imagePlatform: Schema.Enum(ReplayImagePlatform) })
const Observation = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.sizing-replay-observation.v1'),
  containers: Schema.Struct({ JEV: Container, INCUMBENT_JEV: Container, SIZE_ONLY_JEV: Container }),
})

export const readSizingReplayObserver = (path: string, expectedSha256: string, socket?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(path)
    if (sha256(bytes) !== expectedSha256)
      return yield* new SystemAssessmentError({
        message: 'Sizing replay observation input differs from its pinned digest',
      })
    const { containers } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Observation),
      strictParseOptions,
    )(new TextDecoder().decode(bytes))
    if (new Set(Object.values(containers).map(({ containerId }) => containerId)).size !== 3)
      return yield* new SystemAssessmentError({
        message: 'Sizing replay observation requires a distinct stopped container for each registered arm',
      })
    return (target: SizingReplayObservationTarget) =>
      observeSizingReplayExecution(
        {
          registrationHash: target.registrationHash,
          sourceCutHash: target.sourceReceiptHash,
          ...containers[target.policy],
        },
        target,
        socket,
      )
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({ message: 'Sizing replay observation input could not be read', cause }),
    ),
  )
