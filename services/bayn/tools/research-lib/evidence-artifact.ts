import { dirname, join } from 'node:path'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Schema } from 'effect'

import { archiveBucket, type ArchiveRequest, S3ArchiveError, withS3Archive } from '@/tools/research-lib/s3-archive'

const revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const decodeReference = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      schema: Schema.Literal('bayn.docs-evidence-artifact.v1'),
      uri: Schema.String,
      sha256: digest,
      bytes: Schema.Int.check(Schema.isGreaterThan(0)),
      filename: Schema.String.check(Schema.isPattern(/^[\w-]+\.jsonl?$/)),
      gitRevision: revision,
      frozenSourceRevisions: Schema.optionalKey(Schema.Record(Schema.String, revision)),
      freezeSha256: Schema.optionalKey(digest),
    }),
  ),
  { reportInput: false },
)
const prefix = `s3://${archiveBucket}/`
const evidenceKey = /^bayn-research-results\/docs-evidence\/([a-z0-9-]+)\/[a-f0-9]{64}\.jsonl?$/

export const downloadEvidenceArtifact = (
  reference: string,
  expected?: { readonly study: string; readonly filename: string },
  request?: ArchiveRequest,
) =>
  Effect.gen(function* () {
    const { uri, sha256, bytes, filename } = yield* decodeReference(reference)
    const key = uri.startsWith(prefix) ? uri.slice(prefix.length) : ''
    const match = evidenceKey.exec(key)
    const extension = filename.endsWith('.jsonl') ? 'jsonl' : 'json'
    if (match === null || !key.endsWith(`/${sha256}.${extension}`))
      return yield* new S3ArchiveError({ message: 'Expected a content-addressed Bayn docs-evidence URI' })
    if (expected !== undefined && (match[1] !== expected.study || filename !== expected.filename))
      return yield* new S3ArchiveError({ message: 'Artifact reference names a different study or file' })
    return yield* withS3Archive(({ readBytes }) => readBytes({ key, bytes, sha256 }), request)
  })

if (import.meta.main) {
  const program = Effect.gen(function* () {
    const [reference, output, ...extra] = process.argv.slice(2)
    if (
      reference === undefined ||
      reference.length === 0 ||
      output === undefined ||
      output.length === 0 ||
      extra.length > 0
    )
      return yield* new S3ArchiveError({ message: 'Usage: evidence-artifact.ts <reference.artifact.json> <new file>' })
    const fs = yield* FileSystem.FileSystem
    const raw = yield* downloadEvidenceArtifact(yield* fs.readFileString(reference))
    const directory = yield* fs.makeTempDirectoryScoped({ directory: dirname(output), prefix: '.bayn-evidence-' })
    const staged = join(directory, 'artifact')
    yield* fs.writeFile(staged, raw, { flag: 'wx', mode: 0o600 })
    yield* fs.link(staged, output)
  })
  NodeRuntime.runMain(
    program.pipe(
      Effect.scoped,
      // @effect-diagnostics-next-line strictEffectProvide:off -- offline command owns its file boundary
      Effect.provide(NodeServices.layer),
    ),
  )
}
