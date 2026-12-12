import { Result, Schema } from 'effect'
import { buildEntryTimingExport } from '../intraday-replay/entry-timing-export'
import { JevResearchPolicy } from '../jev/acceptance'
import { Sha256Schema } from '../schemas'
import { SystemAssessmentError } from './economics'
import { readRetainedIncumbentExecution } from './execution-evidence'
import type { SystemRegistration } from './policy'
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
  evidence: {
    readonly cut: SystemSourceCut
    readonly registration: SystemRegistration
    readonly cashAccounts: ReadonlyMap<JevResearchPolicy, { readonly capturedAt?: string }> | undefined
  },
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Result.gen(function* () {
    if (descriptors.length === 0) return []
    if (new Set(descriptors.map((d) => d.decisionHash)).size !== descriptors.length)
      return yield* Result.fail(new SystemAssessmentError({ message: 'Duplicate native entry timing evidence' }))
    const { cut, registration, cashAccounts } = evidence
    const candidate = registration.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
    if (candidate === undefined)
      return yield* Result.fail(new SystemAssessmentError({ message: 'Missing candidate registration' }))
    const paired = registration.schemaVersion === 'bayn.system-registration.v7'
    const candidateAsOf = cashAccounts?.get(JevResearchPolicy.Candidate)?.capturedAt
    const incumbent = registration.policies.find((policy) => policy.policy === JevResearchPolicy.Incumbent)
    const peer = paired && incumbent !== undefined ? yield* readRetainedIncumbentExecution(cut.sourceMaterial) : null
    const scopes = [
      {
        asOf: paired ? candidateAsOf : cut.asOf,
        decisions: cut.decisions,
        sourceRevision: candidate.sourceRevision,
      },
      ...(peer === null || incumbent === undefined
        ? []
        : [{ asOf: peer.asOf, decisions: peer.decisions, sourceRevision: incumbent.sourceRevision }]),
    ]
    const receipts = []
    for (const source of descriptors) {
      const planningTraceBytes = artifacts.get(source.planningTraceHash)
      const bindingTraceBytes = artifacts.get(source.bindingTraceHash)
      const decisionBytes = artifacts.get(source.decisionFileHash)
      const owners = scopes.filter((scope) =>
        scope.decisions.some((d) => d.document.contentHash === source.decisionHash),
      )
      const [owner] = owners
      if (
        planningTraceBytes === undefined ||
        bindingTraceBytes === undefined ||
        decisionBytes === undefined ||
        owner === undefined ||
        owners.length !== 1
      )
        return yield* Result.fail(
          new SystemAssessmentError({
            message: 'Entry timing requires both original traces and captured decision bytes',
          }),
        )
      if (owner.asOf === undefined)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Entry timing requires its account snapshot cutoff' }),
        )
      const verified = yield* buildEntryTimingExport({
        planningTraceBytes,
        planningTraceSha256: source.planningTraceHash,
        bindingTraceBytes,
        bindingTraceSha256: source.bindingTraceHash,
        decisionBytes,
        decisionSha256: source.decisionFileHash,
        sourceRevision: owner.sourceRevision,
      })
      if (verified.timing.decisionHash !== source.decisionHash || verified.timing.decisionCommittedAt > owner.asOf)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Entry timing differs from this decision and evidence cut' }),
        )
      receipts.push(verified)
    }
    return receipts
  })

export type VerifiedEntryTiming = Result.Result.Success<ReturnType<typeof bindEntryTimings>>[number]
