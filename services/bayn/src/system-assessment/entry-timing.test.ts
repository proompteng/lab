import { beforeAll, describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { matchedCommittedDecisionFixture } from '../intraday-replay/matched-entry.test-support'
import { nativeEntryTimingFixture } from '../intraday-replay/entry-timing.test-support'
import {
  nativeRegistrationFixture,
  registrationFixture,
  supportedAssessmentFixture,
  testHash,
} from './fixtures.test-support'
import { bindEntryTimings } from './entry-timing'
import type { SystemSourceCut } from './source-cut'
import { JevResearchPolicy } from '../jev/acceptance'
import { preparedAlphaRegistrationFixture } from './prepared-alpha-registration.test-support'
import { ResearchStrategyEngine } from './strategy-binding'

let fixture: ReturnType<typeof nativeEntryTimingFixture>
beforeAll(async () => {
  const native = nativeJevFixture()
  const document = await Effect.runPromise(matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native)))
  fixture = nativeEntryTimingFixture(document)
})
const evidence = () => {
  const { input } = supportedAssessmentFixture()
  const bytes = fixture.deferred().input()
  const candidate = input.registration.policies.find((p) => p.policy === 'JEV')
  if (candidate === undefined) throw new Error('Missing candidate')
  const cut: SystemSourceCut = {
    schemaVersion: 'bayn.system-source-cut.v4',
    protectionIntents: [],
    decisionAdmissions: [],
    orders: [],
    registrationHash: testHash(input.registration),
    asOf: input.asOf,
    runtimeConfigurationHash: input.registration.obligations.runtimeConfigurationHash,
    financial: [
      {
        policy: JevResearchPolicy.Candidate,
        sourceHash: testHash('financial'),
        accountBindingHash: candidate.accountBindingHash,
        definitionHash: testHash(candidate),
        cashHistory: null,
        sessions: [],
      },
    ],
    inference: [],
    inferenceLedgerEvidenceHash: testHash('inference'),
    decisions: [{ sessionDate: '2026-11-02', document: fixture.decision }],
    batches: [],
    mutations: [],
    fills: [],
    accountMarks: [],
    controllerPasses: [],
    durableObservations: [],
    sourceMaterial: {},
    sourceMaterialHash: testHash({}),
  }
  const sources = [
    {
      decisionHash: fixture.decision.contentHash,
      planningTraceHash: bytes.planningTraceSha256,
      bindingTraceHash: bytes.bindingTraceSha256,
      decisionFileHash: bytes.decisionSha256,
    },
  ]
  const artifacts = new Map([
    [bytes.planningTraceSha256, bytes.planningTraceBytes],
    [bytes.bindingTraceSha256, bytes.bindingTraceBytes],
    [bytes.decisionSha256, bytes.decisionBytes],
  ])
  const registration = {
    ...input.registration,
    policies: input.registration.policies.map((policy) =>
      policy.policy === JevResearchPolicy.Candidate ? { ...policy, sourceRevision: bytes.sourceRevision } : policy,
    ),
  }
  return { bytes, source: { cut, registration, cashAccounts: undefined }, sources, artifacts }
}

const pairedRegistration = (owner: JevResearchPolicy, sourceRevision: string) => {
  const registration = preparedAlphaRegistrationFixture(nativeRegistrationFixture(registrationFixture(undefined, 1)), {
    candidate: ResearchStrategyEngine.Jev,
    incumbent: ResearchStrategyEngine.Jev,
  })
  return {
    ...registration,
    policies: registration.policies.map((policy) => (policy.policy === owner ? { ...policy, sourceRevision } : policy)),
  }
}

describe('assessment native commit timing', () => {
  test('native timing uses its independently captured execution scope', () => {
    const { bytes, source, sources, artifacts } = evidence()
    const registration = pairedRegistration(JevResearchPolicy.Incumbent, bytes.sourceRevision)
    const peer = {
      policy: JevResearchPolicy.Incumbent,
      capturedAt: source.cut.asOf,
      decisions: source.cut.decisions,
      protectionIntents: [],
      fills: [],
      execution: { decisionAdmissions: [], mutations: [], orders: [] },
    }
    const cut = { ...source.cut, decisions: [], sourceMaterial: { accounts: [peer] } }
    const scopes = { ...source, cut, registration }
    const timings = Result.getOrThrow(bindEntryTimings(sources, scopes, artifacts))
    expect(timings[0]?.timing.decisionHash).toBe(fixture.decision.contentHash)
    const duplicated = { ...scopes, cut: { ...cut, decisions: peer.decisions } }
    expect(Result.isFailure(bindEntryTimings(sources, duplicated, artifacts))).toBe(true)
  })

  test('a later incumbent snapshot cannot extend the candidate commit cutoff', () => {
    const { bytes, source, sources, artifacts } = evidence()
    const registration = pairedRegistration(JevResearchPolicy.Candidate, bytes.sourceRevision)
    const asOf = source.cut.asOf
    const candidateAsOf = fixture.decision.createdAt
    const candidate = { capturedAt: candidateAsOf }
    const incumbent = { capturedAt: asOf }
    const cashAccounts = new Map([
      [JevResearchPolicy.Candidate, candidate],
      [JevResearchPolicy.Incumbent, incumbent],
    ])
    const scopes = { ...source, registration, cashAccounts }
    expect(bindEntryTimings(sources, scopes, artifacts)).toMatchObject({
      _tag: 'Failure',
      failure: { message: 'Entry timing differs from this decision and evidence cut' },
    })
    cashAccounts.set(JevResearchPolicy.Candidate, { capturedAt: asOf })
    expect(Result.getOrThrow(bindEntryTimings(sources, scopes, artifacts))).toHaveLength(1)
    cashAccounts.delete(JevResearchPolicy.Candidate)
    expect(bindEntryTimings(sources, scopes, artifacts)).toMatchObject({
      _tag: 'Failure',
      failure: { message: 'Entry timing requires its account snapshot cutoff' },
    })
  })

  test('reproduces the actual decision and COMMIT ACK upper bound from the original trace bytes', () => {
    const { source, sources, artifacts } = evidence()
    const timings = Result.getOrThrow(bindEntryTimings(sources, source, artifacts))
    expect(timings).toHaveLength(1)
    expect(timings[0]?.timing.decisionHash).toBe(fixture.decision.contentHash)
    expect(timings[0]?.timing.decisionCommittedAt).toBe(
      new Date(Number(fixture.commitNanos / 1000000n + 1n)).toISOString(),
    )
  })
  test('rejects a missing source, altered bytes, foreign revision, duplicate receipt and future commit', () => {
    const { bytes, source, sources, artifacts } = evidence()
    const altered = new Map(artifacts)
    altered.set(bytes.bindingTraceSha256, new TextEncoder().encode('{}'))
    for (const candidate of [new Map<string, Uint8Array>(), altered])
      expect(Result.isFailure(bindEntryTimings(sources, source, candidate))).toBe(true)
    const registration = {
      ...source.registration,
      policies: source.registration.policies.map((policy) => ({ ...policy, sourceRevision: 'b'.repeat(40) })),
    }
    expect(Result.isFailure(bindEntryTimings(sources, { ...source, registration }, artifacts))).toBe(true)
    expect(Result.isFailure(bindEntryTimings([...sources, ...sources], source, artifacts))).toBe(true)
    expect(
      Result.isFailure(
        bindEntryTimings(sources, { ...source, cut: { ...source.cut, asOf: fixture.decision.createdAt } }, artifacts),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(bindEntryTimings(sources, { ...source, cut: { ...source.cut, decisions: [] } }, artifacts)),
    ).toBe(true)
  })
})
