import { Effect, FileSystem, Schema } from 'effect'

import { sha256 } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { Sha256Schema, strictParseOptions } from '../schemas'
import { SystemAssessmentError } from './economics'
import { readSystemEvidencePacket } from './files'
import {
  DEFAULT_TRUSTED_DOCKER_SOCKET,
  observeSizingReplayExecution,
  validateTrustedDockerSocketPath,
} from './replay-execution'
import { ReplayImagePlatform } from './replay-image-platform'
import { assessSizingResearch } from './sizing-research'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const sizingPolicies = [Candidate, Incumbent, SizeOnly] as const

export const SizingReplayContainerTargetSchema = Schema.Struct({
  containerId: Sha256Schema,
  imagePlatform: Schema.Enum(ReplayImagePlatform),
})

export const SizingReplayObservationInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.sizing-replay-observation.v1'),
  containers: Schema.Struct({
    [Candidate]: SizingReplayContainerTargetSchema,
    [Incumbent]: SizingReplayContainerTargetSchema,
    [SizeOnly]: SizingReplayContainerTargetSchema,
  }),
})

export type SizingReplayObservationInput = typeof SizingReplayObservationInputSchema.Type

export const readSizingReplayObservationInput = (path: string, expectedSha256: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(path)
    if (sha256(bytes) !== expectedSha256)
      return yield* new SystemAssessmentError({
        message: 'Sizing replay observation input differs from its pinned digest',
      })
    const input = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(SizingReplayObservationInputSchema),
      strictParseOptions,
    )(new TextDecoder().decode(bytes))
    const containerIds = sizingPolicies.map((policy) => input.containers[policy].containerId)
    if (new Set(containerIds).size !== sizingPolicies.length)
      return yield* new SystemAssessmentError({
        message: 'Sizing replay observation requires distinct stopped containers for every arm',
      })
    return input
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({ message: 'Sizing replay observation input could not be read', cause }),
    ),
  )

/** Observe stopped sizing replay containers through the native assessor callback at the trusted local socket. */
export const assessObservedSizingResearch = (input: {
  readonly packetPath: string
  readonly packetHash: string
  readonly registrationHash: string
  readonly observationPath: string
  readonly observationHash: string
  readonly dockerSocket?: string
}) =>
  Effect.gen(function* () {
    const dockerSocket = yield* Effect.fromResult(
      validateTrustedDockerSocketPath(input.dockerSocket ?? DEFAULT_TRUSTED_DOCKER_SOCKET),
    )
    const packet = yield* readSystemEvidencePacket(input.packetPath, input.packetHash)
    const observation = yield* readSizingReplayObservationInput(input.observationPath, input.observationHash)
    return yield* assessSizingResearch(packet.payload, input.registrationHash, packet.artifacts, (target) => {
      const container = observation.containers[target.policy]
      return observeSizingReplayExecution(
        {
          registrationHash: target.registrationHash,
          sourceCutHash: target.sourceReceiptHash,
          containerId: container.containerId,
          imagePlatform: container.imagePlatform,
        },
        target,
        { dockerSocket },
      )
    })
  })
