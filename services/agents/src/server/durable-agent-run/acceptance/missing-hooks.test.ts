import { describe, expect, it } from 'vitest'

import {
  assertIntegrationGateReady,
  buildReplayIdentityKey,
  computeCanonicalInputDigest,
  DurableIntegrationGateError,
  isStrictIntegrationGateEnabled,
  probeDurableIntegrationHooks,
  type IntegrationHookId,
} from './integration-contracts'

describe('durable AgentRun acceptance: integration contract visibility and missing-hook gate', () => {
  it('computes deterministic canonical input digests and composite replay identities', () => {
    const key1 = buildReplayIdentityKey('075d9eab-4230-42d1-80f6-6761f0768d50', 'op-write-pr-1')
    const key2 = buildReplayIdentityKey('075d9eab-4230-42d1-80f6-6761f0768d50', 'op-write-pr-1')
    expect(key1).toBe(key2)
    expect(() => buildReplayIdentityKey('', 'op-1')).toThrow(/agentRunUid/i)
    expect(() => buildReplayIdentityKey('uid-1', '  ')).toThrow(/logicalOperationId/i)

    const digest1 = computeCanonicalInputDigest({ step: 'commit', args: { z: 1, a: [true, { d: 4, c: 3 }] } })
    const digest2 = computeCanonicalInputDigest({ args: { a: [true, { c: 3, d: 4 }], z: 1 }, step: 'commit' })
    const digest3 = computeCanonicalInputDigest({ args: { a: [true, { c: 3, d: 5 }], z: 1 }, step: 'commit' })
    expect(digest1).toMatch(/^[a-f0-9]{64}$/)
    expect(digest1).toBe(digest2)
    expect(digest1).not.toBe(digest3)
  })

  it('empirically probes live production modules for cross-branch integration hooks and makes missing hooks visible', async () => {
    const report = await probeDurableIntegrationHooks()
    const expectedHookIds: IntegrationHookId[] = [
      'logical-step-operation-replay-identity',
      'writer-attempt-generation-and-workspace-fencing',
      'retained-result-readback-digest-verification',
      'provider-step-indeterminate-write-guard',
      'exec-adapter-durable-workspace-and-steering',
      'runtime-ref-attempt-generation',
    ]

    expect(report.hooks.map((hook) => hook.id)).toEqual(expectedHookIds)
    for (const hook of report.hooks) {
      expect(hook.observableEvidence.trim().length).toBeGreaterThan(20)
      expect(hook.owningBoundary.trim().length).toBeGreaterThan(5)
    }

    // Prove the strict integration gate fails loudly and visibly whenever any hook is missing.
    if (report.missing.length > 0) {
      let caught: unknown
      try {
        assertIntegrationGateReady(report)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DurableIntegrationGateError)
      const gateError = caught as DurableIntegrationGateError
      expect(gateError.missingHooks.map((hook) => hook.id)).toEqual(report.missing.map((hook) => hook.id))
      for (const missingHook of report.missing) {
        expect(gateError.message).toContain(missingHook.id)
      }
    }

    // In strict integration mode (AGENTS_DURABLE_INTEGRATION_STRICT=1), any missing sibling hook fails CI loudly!
    if (isStrictIntegrationGateEnabled()) {
      assertIntegrationGateReady(report)
    }
  })
})
