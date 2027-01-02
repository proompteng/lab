import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  installedJevResearchProtocolDocuments,
  isServingEligibleJevProtocolHash,
  loadActiveStrategyProtocol,
  resolveInstalledJevProtocolByHash,
  servingJevProtocolDocuments,
} from '../strategy'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  defaultJevProtocolDocument,
} from './protocol'
import {
  retainedVetoV59EquityPolicyHash,
  usesXenonVetoes,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
} from './protocol-schema'
import {
  JevServingPolicySchema,
  incumbentJevServingPolicy,
  incumbentXenonPolicyDescriptor,
  jevBehaviorHashForProtocol,
  jevServingBehaviorHash,
  resolveSetupGroupConflicts,
  retainedFixedBehaviorHash,
} from './serving-policy'
import {
  incumbentXenonServingPolicy,
  openingDirectionalSetup,
  openingPairSetup,
  rollingSetup,
} from './setups/incumbent'
import {
  lookupVerifiedSetupBuilderRevision,
  verifiedSetupBuilderRevision,
  verifiedSetupBuilderRevisionForSetup,
} from './setups/builder-identity'
import { compileResearchOpeningRangePolicy, openingRangeBreakoutSetup } from './setups/opening-range-breakout'
import { compileServingPolicyResult } from './setups/registry'
import type { AnySetupDefinition } from './setups/types'
import {
  bindSetupProposalToBatchRequest,
  hashRecordedEntryFlags,
  hashXenonCompanionSet,
  hashXenonSetupProposal,
  makeJevSetupProposalBinding,
  verifyJevSetupProposalBinding,
} from './setup-binding'

describe('Jev serving policy v61', () => {
  test('binds canonical policy directly to the three PR3 incumbent setups and preserves v60 retained marker', () => {
    const decoded = Schema.decodeUnknownSync(JevServingPolicySchema)(incumbentJevServingPolicy)
    expect(decoded.policyHash).toBe(incumbentJevServingPolicy.policyHash)
    expect(decoded.compiledPolicyVersionHash).toBe(incumbentXenonServingPolicy.policyVersionHash)
    expect(incumbentXenonServingPolicy.policyVersionHash).toBe(incumbentXenonPolicyDescriptor.policyVersionHash)
    expect(decoded.orderedSetups).toHaveLength(3)
    expect(decoded.orderedSetups.map((setup) => setup.ref.setupId)).toEqual([
      openingDirectionalSetup.ref.setupId,
      openingPairSetup.ref.setupId,
      rollingSetup.ref.setupId,
    ])
    expect(decoded.orderedSetups.map((setup) => setup.priority)).toEqual([300, 200, 100])
    expect(decoded.orderedSetups.map((setup) => setup.ref.versionHash)).toEqual([
      openingDirectionalSetup.ref.versionHash,
      openingPairSetup.ref.versionHash,
      rollingSetup.ref.versionHash,
    ])

    expect(jevBehaviorHashForProtocol(candidateJevProtocolV61Document)).toBe(jevServingBehaviorHash)
    expect(jevBehaviorHashForProtocol(candidateJevProtocolV60OrderFlowDocument)).toBe(retainedFixedBehaviorHash)
    expect(jevServingBehaviorHash).not.toBe(retainedFixedBehaviorHash)
    expect(candidateJevProtocolV61Identity.behaviorHash).toBe(jevServingBehaviorHash)
    expect(candidateJevProtocolV60OrderFlowIdentity.behaviorHash).toBe(retainedFixedBehaviorHash)

    // Tampering policy hash, duplicate setupId, or non-descending priority must fail schema validation.
    expect(() =>
      Schema.decodeUnknownSync(JevServingPolicySchema)({
        ...incumbentJevServingPolicy,
        policyHash: '0'.repeat(64),
      }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(JevServingPolicySchema)({
        ...incumbentJevServingPolicy,
        orderedSetups: [incumbentJevServingPolicy.orderedSetups[0]!, incumbentJevServingPolicy.orderedSetups[0]!],
      }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(JevServingPolicySchema)({
        ...incumbentJevServingPolicy,
        orderedSetups: [incumbentJevServingPolicy.orderedSetups[2]!, incumbentJevServingPolicy.orderedSetups[0]!],
      }),
    ).toThrow()
  })

  test('setup behaviorHash is independent of deployment git revision and admissionModeFor matches protocol-schema', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(protocol.schemaVersion).toBe('bayn.jev.protocol.v61')
    expect(openingDirectionalSetup.ref.behaviorHash).toBe(incumbentJevServingPolicy.orderedSetups[0]!.ref.behaviorHash)
    const { policyHash, ...material } = incumbentJevServingPolicy
    expect(Result.getOrThrow(canonicalHashV1Result(material))).toBe(policyHash)

    // Confirm leaf v59 veto hash list inside setups/incumbent.ts stays exact and v60/v61 agree.
    const protocols = [
      { schemaVersion: 'bayn.jev.protocol.v59', equityPolicyHash: v59EquityPolicyHash },
      { schemaVersion: 'bayn.jev.protocol.v59', equityPolicyHash: retainedVetoV59EquityPolicyHash },
      { schemaVersion: 'bayn.jev.protocol.v60', equityPolicyHash: v60EquityPolicyHash },
      { schemaVersion: 'bayn.jev.protocol.v60', equityPolicyHash: v60OrderFlowEquityPolicyHash },
      { schemaVersion: 'bayn.jev.protocol.v61', equityPolicyHash: candidateJevProtocolV61Document.equityPolicyHash },
    ]
    for (const candidate of protocols) {
      expect(usesXenonVetoes(candidate)).toBe(true)
      expect(openingDirectionalSetup.admissionModeFor(candidate)).toBe('VETO_ONLY')
      expect(openingPairSetup.admissionModeFor(candidate)).toBe('VETO_ONLY')
    }
    expect(rollingSetup.admissionModeFor(protocols[0]!)).toBe('VETO_ONLY')
    expect(rollingSetup.admissionModeFor(protocols[1]!)).toBe('VETO_ONLY')
    expect(rollingSetup.admissionModeFor(protocols[2]!)).toBe('CONVICTION')
    expect(rollingSetup.admissionModeFor(protocols[3]!)).toBe('CONVICTION')
    expect(rollingSetup.admissionModeFor(protocols[4]!)).toBe('CONVICTION')
  })

  test('delegates setup conflict resolution to PR3 registry with priority, tie abstention, and pair preservation', () => {
    const priorityWinner = resolveSetupGroupConflicts([
      {
        kind: 'PROPOSAL',
        setupRef: openingDirectionalSetup.ref,
        groupKey: 'g-primary',
        priority: openingDirectionalSetup.priority,
        requiresCompletePair: false,
        legs: [
          {
            setupRef: openingDirectionalSetup.ref,
            symbol: 'NVDA',
            side: 'LONG',
            role: 'DIRECTIONAL_CORE',
          },
        ],
      },
      {
        kind: 'PROPOSAL',
        setupRef: openingPairSetup.ref,
        groupKey: 'g-secondary',
        priority: openingPairSetup.priority,
        requiresCompletePair: true,
        legs: [
          { setupRef: openingPairSetup.ref, symbol: 'NVDA', side: 'SHORT', role: 'NEUTRAL_PAIR_LEG' },
          { setupRef: openingPairSetup.ref, symbol: 'AMD', side: 'LONG', role: 'NEUTRAL_PAIR_LEG' },
        ],
      },
    ])
    expect(priorityWinner.admitted.map((group) => group.groupKey)).toEqual(['g-primary'])
    expect(priorityWinner.abstained.map((item) => item.groupKey)).toEqual(['g-secondary'])
    expect(priorityWinner.abstained[0]?.reason).toBe('OUTRANKED_BY_PRIORITY')

    const tie = resolveSetupGroupConflicts([
      {
        kind: 'PROPOSAL',
        setupRef: { ...openingDirectionalSetup.ref, setupId: 'a' },
        groupKey: 'g-a',
        priority: 250,
        requiresCompletePair: false,
        legs: [
          {
            setupRef: openingDirectionalSetup.ref,
            symbol: 'NVDA',
            side: 'LONG',
            role: 'DIRECTIONAL_CORE',
          },
        ],
      },
      {
        kind: 'PROPOSAL',
        setupRef: { ...openingPairSetup.ref, setupId: 'b' },
        groupKey: 'g-b',
        priority: 250,
        requiresCompletePair: true,
        legs: [
          { setupRef: openingPairSetup.ref, symbol: 'NVDA', side: 'SHORT', role: 'NEUTRAL_PAIR_LEG' },
          { setupRef: openingPairSetup.ref, symbol: 'AMD', side: 'LONG', role: 'NEUTRAL_PAIR_LEG' },
        ],
      },
    ])
    expect(tie.admitted).toEqual([])
    expect(tie.abstained.map((item) => item.reason)).toEqual(['CONFLICT_TIE_ABSTAIN', 'CONFLICT_TIE_ABSTAIN'])
    expect(tie.abstained.map((item) => item.groupKey).toSorted()).toEqual(['g-a', 'g-b'])
  })

  test('re-exported resolver recovers companion legs on rollback and preserves tie abstention', () => {
    const rollback = resolveSetupGroupConflicts([
      {
        kind: 'PROPOSAL',
        setupRef: openingDirectionalSetup.ref,
        groupKey: 'g-aapl-100',
        priority: 100,
        requiresCompletePair: false,
        legs: [{ setupRef: openingDirectionalSetup.ref, symbol: 'AAPL', side: 'LONG' }],
      },
      {
        kind: 'PROPOSAL',
        setupRef: openingPairSetup.ref,
        groupKey: 'g-pair-10',
        priority: 10,
        requiresCompletePair: true,
        legs: [
          { setupRef: openingPairSetup.ref, symbol: 'AAPL', side: 'SHORT' },
          { setupRef: openingPairSetup.ref, symbol: 'MSFT', side: 'LONG' },
        ],
      },
      {
        kind: 'PROPOSAL',
        setupRef: rollingSetup.ref,
        groupKey: 'g-msft-5',
        priority: 5,
        requiresCompletePair: false,
        legs: [{ setupRef: rollingSetup.ref, symbol: 'MSFT', side: 'SHORT' }],
      },
    ])
    expect(rollback.admitted.map((group) => group.groupKey)).toEqual(['g-aapl-100', 'g-msft-5'])
    expect(rollback.abstained).toEqual([
      {
        groupKey: 'g-pair-10',
        setupId: openingPairSetup.ref.setupId,
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: [openingDirectionalSetup.ref.setupId],
        conflictingSymbols: ['AAPL'],
      },
    ])

    const tieRollback = resolveSetupGroupConflicts([
      {
        kind: 'PROPOSAL',
        setupRef: openingPairSetup.ref,
        groupKey: 'g-pair-10',
        priority: 10,
        requiresCompletePair: true,
        legs: [
          { setupRef: openingPairSetup.ref, symbol: 'AAPL', side: 'LONG' },
          { setupRef: openingPairSetup.ref, symbol: 'MSFT', side: 'SHORT' },
        ],
      },
      {
        kind: 'PROPOSAL',
        setupRef: openingDirectionalSetup.ref,
        groupKey: 'g-aapl-10',
        priority: 10,
        requiresCompletePair: false,
        legs: [{ setupRef: openingDirectionalSetup.ref, symbol: 'AAPL', side: 'SHORT' }],
      },
      {
        kind: 'PROPOSAL',
        setupRef: rollingSetup.ref,
        groupKey: 'g-msft-5',
        priority: 5,
        requiresCompletePair: false,
        legs: [{ setupRef: rollingSetup.ref, symbol: 'MSFT', side: 'LONG' }],
      },
    ])
    expect(tieRollback.admitted.map((group) => group.groupKey)).toEqual(['g-msft-5'])
    expect(tieRollback.abstained.map((entry) => ({ key: entry.groupKey, reason: entry.reason }))).toEqual([
      { key: 'g-pair-10', reason: 'CONFLICT_TIE_ABSTAIN' },
      { key: 'g-aapl-10', reason: 'CONFLICT_TIE_ABSTAIN' },
    ])
  })

  test('separates installed research definitions from serving-eligible protocols', () => {
    expect(servingJevProtocolDocuments).toEqual([candidateJevProtocolV61Document])
    expect(installedJevResearchProtocolDocuments.length).toBeGreaterThanOrEqual(3)

    expect(isServingEligibleJevProtocolHash(candidateJevProtocolV61Identity.protocolHash)).toBe(true)
    expect(isServingEligibleJevProtocolHash(candidateJevProtocolV60OrderFlowIdentity.protocolHash)).toBe(false)

    expect(resolveInstalledJevProtocolByHash(candidateJevProtocolV61Identity.protocolHash)?.schemaVersion).toBe(
      'bayn.jev.protocol.v61',
    )
    expect(
      resolveInstalledJevProtocolByHash(candidateJevProtocolV60OrderFlowIdentity.protocolHash)?.schemaVersion,
    ).toBe('bayn.jev.protocol.v60')
    const v50Hash = Result.getOrThrow(canonicalHashV1Result(defaultJevProtocolDocument))
    expect(v50Hash).not.toBe(candidateJevProtocolV61Identity.parameterHash)
    expect(resolveInstalledJevProtocolByHash('0'.repeat(64))).toBeUndefined()
  })

  test('seals per-tag PR3 setup bindings across request, batch, and exit plan and rejects mismatches', () => {
    const proposalHash = Result.getOrThrow(
      hashXenonSetupProposal({
        symbol: 'NVDA',
        side: 'LONG',
        tag: 'F1_DIR_SEMI',
        stopBps: 70,
        entryPriceMicros: '100000000',
        stopPriceMicros: '99300000',
        originatingMinute: 30,
        signalMinute: 30,
        originatingBarCloseMicros: '100000000',
      }),
    )
    const companionSetHash = Result.getOrThrow(
      hashXenonCompanionSet([
        { symbol: 'NVDA', side: 'LONG', tag: 'F1_DIR_SEMI', originatingMinute: 30 },
        { symbol: 'AMD', side: 'SHORT', tag: 'F1_DIR_SEMI', originatingMinute: 30 },
      ]),
    )
    const reversedCompanionSetHash = Result.getOrThrow(
      hashXenonCompanionSet([
        { symbol: 'AMD', side: 'SHORT', tag: 'F1_DIR_SEMI', originatingMinute: 30 },
        { symbol: 'NVDA', side: 'LONG', tag: 'F1_DIR_SEMI', originatingMinute: 30 },
      ]),
    )
    expect(companionSetHash).toBe(reversedCompanionSetHash)

    const recordedFlagsHash = hashRecordedEntryFlags(undefined)
    const baseInput = {
      protocolHash: candidateJevProtocolV61Identity.protocolHash,
      authorityGenerationHash: 'a'.repeat(64),
      observationHash: 'b'.repeat(64),
      availableAt: '2026-10-01T14:00:01.000Z',
      expiresAt: '2026-10-01T14:01:00.000Z',
      proposalHash,
      companionSetHash,
      questionSetHash: 'c'.repeat(64),
      recordedFlagsHash,
      symbol: 'NVDA',
      side: 'LONG' as const,
    }

    const dirBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'F1_DIR_SEMI' })
    const pairBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'F3_W1A_L' })
    const rollingBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'P2_MID_SEMI' })

    expect(dirBinding.setupId).toBe(openingDirectionalSetup.ref.setupId)
    expect(dirBinding.setupFamily).toBe('OPENING_DIRECTIONAL')
    expect(dirBinding.setupVersionHash).toBe(openingDirectionalSetup.ref.versionHash)
    expect(dirBinding.builderRevision).toBe(verifiedSetupBuilderRevision(openingDirectionalSetup.ref.setupId))
    expect(dirBinding.builderRevision).not.toBe(openingDirectionalSetup.ref.behaviorHash)
    expect(pairBinding.setupId).toBe(openingPairSetup.ref.setupId)
    expect(pairBinding.setupFamily).toBe('OPENING_PAIR')
    expect(pairBinding.setupVersionHash).toBe(openingPairSetup.ref.versionHash)
    expect(pairBinding.builderRevision).toBe(verifiedSetupBuilderRevision(openingPairSetup.ref.setupId))
    expect(rollingBinding.setupId).toBe(rollingSetup.ref.setupId)
    expect(rollingBinding.setupFamily).toBe('ROLLING')
    expect(rollingBinding.setupVersionHash).toBe(rollingSetup.ref.versionHash)
    expect(rollingBinding.builderRevision).toBe(verifiedSetupBuilderRevision(rollingSetup.ref.setupId))

    // Cross-setup tag/setupId mismatch, static behaviorHash label, or forged builderRevision must be rejected.
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(dirBinding, { groupTag: 'P2_MID_SEMI', requestId: null, batchId: null }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...dirBinding, builderRevision: openingDirectionalSetup.ref.behaviorHash },
          { groupTag: 'F1_DIR_SEMI', requestId: null, batchId: null },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...dirBinding, builderRevision: '7'.repeat(64) },
          { groupTag: 'F1_DIR_SEMI', requestId: null, batchId: null },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(dirBinding, {
          groupTag: 'F1_DIR_SEMI',
          builderRevision: rollingBinding.builderRevision,
          requestId: null,
          batchId: null,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...dirBinding, setupVersionHash: '9'.repeat(64) },
          { groupTag: 'F1_DIR_SEMI', requestId: null, batchId: null },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...dirBinding, compiledServingPolicyHash: '8'.repeat(64) },
          { groupTag: 'F1_DIR_SEMI', requestId: null, batchId: null },
        ),
      ),
    ).toBe(true)

    expect(
      Result.isSuccess(
        verifyJevSetupProposalBinding(dirBinding, {
          protocolHash: candidateJevProtocolV61Identity.protocolHash,
          authorityGenerationHash: 'a'.repeat(64),
          observationHash: 'b'.repeat(64),
          proposalHash,
          companionSetHash,
          recordedFlagsHash,
          requestId: null,
          batchId: null,
        }),
      ),
    ).toBe(true)

    const sealed = bindSetupProposalToBatchRequest(dirBinding, {
      batchId: 'd'.repeat(64),
      requestId: 'e'.repeat(64),
    })

    expect(Result.isFailure(verifyJevSetupProposalBinding(sealed, { requestId: null, batchId: null }))).toBe(true)
    expect(
      Result.isSuccess(
        verifyJevSetupProposalBinding(sealed, {
          authorityGenerationHash: 'a'.repeat(64),
          batchId: 'd'.repeat(64),
          requestId: 'e'.repeat(64),
          symbol: 'NVDA',
          side: 'LONG',
        }),
      ),
    ).toBe(true)
    for (const expectation of [
      { authorityGenerationHash: 'f'.repeat(64) },
      { requestId: '1'.repeat(64) },
      { batchId: '2'.repeat(64) },
      { symbol: 'AMD' },
      { side: 'SHORT' as const },
      { recordedFlagsHash: '3'.repeat(64) },
      { companionSetHash: '4'.repeat(64) },
      { proposalHash: '5'.repeat(64) },
      { compiledServingPolicyHash: '6'.repeat(64) },
      { servingPolicyHash: '7'.repeat(64) },
    ]) {
      expect(Result.isFailure(verifyJevSetupProposalBinding(sealed, expectation))).toBe(true)
    }
  })

  test('verifies builder identities for isolated ORB and mixed policies while rejecting missing or forged identities', () => {
    const orbPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false })
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true })
    const orbExpectedRevision = verifiedSetupBuilderRevisionForSetup(openingRangeBreakoutSetup)

    // Without a policy, research-only ORB is rejected by active incumbent lookup.
    expect(Result.isFailure(lookupVerifiedSetupBuilderRevision(openingRangeBreakoutSetup.ref.setupId))).toBe(true)
    expect(
      Result.getOrThrow(lookupVerifiedSetupBuilderRevision(openingRangeBreakoutSetup.ref.setupId, orbPolicy)),
    ).toBe(orbExpectedRevision)
    expect(
      Result.getOrThrow(lookupVerifiedSetupBuilderRevision(openingRangeBreakoutSetup.ref.setupId, combinedPolicy)),
    ).toBe(orbExpectedRevision)
    expect(orbExpectedRevision).not.toBe(openingRangeBreakoutSetup.ref.behaviorHash)

    const recordedFlagsHash = hashRecordedEntryFlags(undefined)
    const baseInput = {
      protocolHash: candidateJevProtocolV61Identity.protocolHash,
      authorityGenerationHash: 'a'.repeat(64),
      observationHash: 'b'.repeat(64),
      availableAt: '2026-10-01T14:00:01.000Z',
      expiresAt: '2026-10-01T14:01:00.000Z',
      proposalHash: '1'.repeat(64),
      companionSetHash: '2'.repeat(64),
      questionSetHash: 'c'.repeat(64),
      recordedFlagsHash,
      symbol: 'AAPL',
      side: 'LONG' as const,
    }

    const orbBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'ORB_15M_LONG' }, orbPolicy)
    expect(orbBinding.builderRevision).toBe(orbExpectedRevision)
    expect(orbBinding.builderRevision).not.toBe(openingRangeBreakoutSetup.ref.behaviorHash)
    expect(
      Result.isSuccess(
        verifyJevSetupProposalBinding(
          orbBinding,
          { groupTag: 'ORB_15M_LONG', requestId: null, batchId: null },
          orbPolicy,
        ),
      ),
    ).toBe(true)
    // Reject static behaviorHash label, forged 64-hex revision, and cross-setup revision.
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...orbBinding, builderRevision: openingRangeBreakoutSetup.ref.behaviorHash },
          { groupTag: 'ORB_15M_LONG', requestId: null, batchId: null },
          orbPolicy,
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...orbBinding, builderRevision: 'f'.repeat(64) },
          { groupTag: 'ORB_15M_LONG', requestId: null, batchId: null },
          orbPolicy,
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevSetupProposalBinding(
          { ...orbBinding, builderRevision: verifiedSetupBuilderRevision(rollingSetup.ref.setupId) },
          { groupTag: 'ORB_15M_LONG', requestId: null, batchId: null },
          orbPolicy,
        ),
      ),
    ).toBe(true)

    // Combined policy supports both incumbent and ORB bindings under the shared policy.
    const combinedOrbBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'ORB_15M_LONG' }, combinedPolicy)
    const combinedDirBinding = makeJevSetupProposalBinding({ ...baseInput, groupTag: 'F1_DIR_SEMI' }, combinedPolicy)
    expect(combinedOrbBinding.builderRevision).toBe(orbExpectedRevision)
    expect(combinedDirBinding.builderRevision).toBe(verifiedSetupBuilderRevision(openingDirectionalSetup.ref.setupId))
    expect(
      Result.isSuccess(
        verifyJevSetupProposalBinding(
          combinedOrbBinding,
          { groupTag: 'ORB_15M_LONG', requestId: null, batchId: null },
          combinedPolicy,
        ),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        verifyJevSetupProposalBinding(
          combinedDirBinding,
          { groupTag: 'F1_DIR_SEMI', requestId: null, batchId: null },
          combinedPolicy,
        ),
      ),
    ).toBe(true)

    // Compiling a workflow setup with missing, forged plain-object, or transplanted builderIdentity fails closed.
    const withoutIdentity: AnySetupDefinition = { ...openingRangeBreakoutSetup, builderIdentity: undefined }
    expect(Result.isFailure(compileServingPolicyResult([withoutIdentity]))).toBe(true)

    const forgedPlainObject: AnySetupDefinition = {
      ...openingRangeBreakoutSetup,
      builderIdentity: { ...openingRangeBreakoutSetup.builderIdentity! },
    }
    expect(Result.isFailure(compileServingPolicyResult([forgedPlainObject]))).toBe(true)

    const transplantedIdentity: AnySetupDefinition = {
      ...openingRangeBreakoutSetup,
      builderIdentity: rollingSetup.builderIdentity,
    }
    expect(Result.isFailure(compileServingPolicyResult([transplantedIdentity]))).toBe(true)
  })
})
