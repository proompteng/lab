import { Result, Schema } from 'effect'
import { buildEntryTimingExport } from '../intraday-replay/entry-timing-export'
import { Sha256Schema } from '../schemas'
import { SystemAssessmentError } from './economics'
import type { SystemSourceCut } from './source-cut'

export const EntryTimingSourcesSchema = Schema.Array(
  Schema.Struct({
    decisionHash: Sha256Schema,
    planningTraceHash: Sha256Schema,
    bindingTraceHash: Sha256Schema,
    decisionFileHash: Sha256Schema,
  }),
)

export const bindEntryTimings = (
  descriptors: typeof EntryTimingSourcesSchema.Type,
  cuts: readonly (Pick<SystemSourceCut, 'decisions' | 'asOf'> & { readonly sourceRevision: string })[],
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Result.gen(function* () {
    if (new Set(descriptors.map((d) => d.decisionHash)).size !== descriptors.length)
      return yield* Result.fail(new SystemAssessmentError({ message: 'Duplicate native entry timing evidence' }))
    const receipts = []
    for (const source of descriptors) {
      const planningTraceBytes = artifacts.get(source.planningTraceHash)
      const bindingTraceBytes = artifacts.get(source.bindingTraceHash)
      const decisionBytes = artifacts.get(source.decisionFileHash)
      const owners = cuts.filter((cut) => cut.decisions.some((d) => d.document.contentHash === source.decisionHash))
      const [cut] = owners
      if (
        planningTraceBytes === undefined ||
        bindingTraceBytes === undefined ||
        decisionBytes === undefined ||
        cut === undefined ||
        owners.length !== 1
      )
        return yield* Result.fail(
          new SystemAssessmentError({
            message: 'Entry timing requires both original traces and captured decision bytes',
          }),
        )
      const verified = yield* buildEntryTimingExport({
        planningTraceBytes,
        planningTraceSha256: source.planningTraceHash,
        bindingTraceBytes,
        bindingTraceSha256: source.bindingTraceHash,
        decisionBytes,
        decisionSha256: source.decisionFileHash,
        sourceRevision: cut.sourceRevision,
      })
      if (verified.timing.decisionHash !== source.decisionHash || verified.timing.decisionCommittedAt > cut.asOf)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Entry timing differs from this decision and evidence cut' }),
        )
      receipts.push(verified)
    }
    return receipts
  })

export type VerifiedEntryTiming = Result.Result.Success<ReturnType<typeof bindEntryTimings>>[number]
