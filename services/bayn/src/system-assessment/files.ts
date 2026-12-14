import { dirname, resolve } from 'node:path'
import { Effect, FileSystem, Schema } from 'effect'

import { sha256 } from '../hash'
import { Sha256Schema, StrictNonEmptyStringSchema, strictParseOptions } from '../schemas'
import { SystemAssessmentError } from './economics'

const PacketSchema = Schema.Struct({
  payload: Schema.Unknown,
  artifacts: Schema.Array(Schema.Struct({ sha256: Sha256Schema, path: StrictNonEmptyStringSchema })),
})

/** Private source files remain local. A digest binds bytes; provider authenticity requires the recorded provenance audit. */
export const readSystemEvidencePacket = (path: string, expectedSha256?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    let text: string
    if (expectedSha256 === undefined) text = yield* fs.readFileString(path)
    else {
      const bytes = yield* fs.readFile(path)
      if (sha256(bytes) !== expectedSha256)
        return yield* new SystemAssessmentError({ message: 'System evidence packet differs from its pinned digest' })
      text = new TextDecoder().decode(bytes)
    }
    const packet = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PacketSchema), strictParseOptions)(text)
    const verifiedSources = new Set<string>()
    const artifacts = new Map<string, Uint8Array>()
    for (const artifact of packet.artifacts) {
      const bytes = yield* fs.readFile(resolve(dirname(path), artifact.path))
      if (sha256(bytes) !== artifact.sha256)
        return yield* new SystemAssessmentError({
          message: 'System evidence artifact digest differs from its registered source',
        })
      verifiedSources.add(artifact.sha256)
      artifacts.set(artifact.sha256, bytes)
    }
    return { payload: packet.payload, verifiedSources, artifacts }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({ message: 'System evidence packet could not be read', cause }),
    ),
  )
