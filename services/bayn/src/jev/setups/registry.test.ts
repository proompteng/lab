import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { XENON_ORDER_TAGS } from '../../strategy/xenon-intraday-core/signals'
import { effectiveXenonHoldMinutes, xenonWaveBaseHoldMinutes } from '../../strategy/xenon-intraday-core/policy'
import { resolveV59XenonAdmissionMode } from '../xenon-basket'
import { mapXenonTagToSemantics, resolveXenonV60SessionWindow } from '../v59-xenon-features'
import { prepareJevRequest, jevModel } from '../contract'
import {
  boundAdmittedSetupGroups,
  compileServingPolicy,
  compileServingPolicyResult,
  defaultExitAdviceJevRule,
  defaultExitAdviceManagementRule,
  incumbentXenonServingPolicy,
  lookupSetupById,
  lookupSetupByTag,
  openingDirectionalSetup,
  openingPairSetup,
  requireSetupById,
  requireSetupByTag,
  resolveExitControlsForExitPlanSource,
  resolveManagementRuleForExitPlanSource,
  resolveSetupGroupConflicts,
  rollingSetup,
  type ProposalBatch,
  type SetupDefinition,
} from './index'

const makeGroup = (
  setup: { readonly ref: SetupDefinition['ref']; readonly requiresCompletePair: boolean },
  groupKey: string,
  priority: number,
  legs: readonly {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly role?: string
  }[],
): ProposalBatch => ({
  kind: 'PROPOSAL',
  setupRef: setup.ref,
  groupKey,
  priority,
  requiresCompletePair: setup.requiresCompletePair,
  legs: legs.map((leg) => ({
    setupRef: setup.ref,
    symbol: leg.symbol,
    side: leg.side,
    ...(leg.role === undefined ? {} : { role: leg.role }),
  })),
})

describe('typed Jev setup registry & startup validation', () => {
  test('registers strictly the 3 incumbent families covering all 9 active Xenon tags with no experimental setups', () => {
    expect(incumbentXenonServingPolicy.setups.map((s) => s.ref.family)).toEqual([
      'OPENING_DIRECTIONAL',
      'OPENING_PAIR',
      'ROLLING',
    ])
    expect(incumbentXenonServingPolicy.setupByTag.size).toBe(XENON_ORDER_TAGS.length)
    for (const tag of XENON_ORDER_TAGS) {
      expect(Result.isSuccess(lookupSetupByTag(incumbentXenonServingPolicy, tag))).toBe(true)
    }
    expect(Result.isSuccess(lookupSetupById(incumbentXenonServingPolicy, openingDirectionalSetup.ref.setupId))).toBe(
      true,
    )
    expect(requireSetupById(incumbentXenonServingPolicy, rollingSetup.ref.setupId)).toBe(rollingSetup)
    // No experimental PR7 alternate or PR8 minute-17 breakout registered in serving.
    for (const setup of incumbentXenonServingPolicy.setups) {
      expect(setup.schedule.fixedMinutes.some((m) => m.minute === 17)).toBe(false)
      expect(setup.ref.setupId).not.toMatch(/breakout|minute-?17|alternate|same-cluster/i)
    }
  })

  test('compiles a non-Xenon setup with no tags cleanly', () => {
    const taglessSetup: SetupDefinition<
      { readonly symbol: string },
      { readonly requestHash: string },
      { readonly symbol: string },
      boolean,
      { readonly symbol: string },
      { readonly requestHash: string },
      { readonly symbol: string },
      'HOLD' | 'EXIT'
    > = {
      ref: {
        setupId: 'custom-tagless-setup',
        family: 'CUSTOM_TEST',
        version: '0.1.0',
        behaviorHash: '1'.repeat(64),
        parameterHash: '2'.repeat(64),
        versionHash: '3'.repeat(64),
      },
      priority: 10,
      schedule: {
        fixedMinutes: [{ minute: 17 }],
        rolling: null,
        graceMinutes: 0,
        hardFlatBeforeCloseMinutes: 5,
        concurrentWindowRule: 'SAME_WINDOW_ONLY',
      },
      inputs: {
        symbols: ['QQQ'],
        requiredPriorSessions: 0,
        requiredLookbackMinutes: 17,
        requiresOpeningHistory: false,
        requiresObservedQuotes: true,
        requiresOrderFlow: false,
      },
      requiresCompletePair: false,
      entry: {
        questions: { questionSetId: 'custom.entry.v1', questionNames: ['ok'] },
        present: (input) =>
          prepareJevRequest({
            model: jevModel,
            state: { symbol: input.symbol },
            questions: { ok: { type: 'noul', instructions: 'Check setup.' } },
          }).pipe(Result.map((prepared) => ({ requestHash: prepared.requestHash }))),
        interpret: () => false,
      },
      management: defaultExitAdviceManagementRule,
      exit: {
        questions: { questionSetId: 'custom.exit.v1', questionNames: ['exit_now'] },
        present: (input) =>
          prepareJevRequest({
            model: jevModel,
            state: { symbol: input.symbol },
            questions: { exit_now: { type: 'noul', instructions: 'Check exit.' } },
          }).pipe(Result.map((prepared) => ({ requestHash: prepared.requestHash }))),
        interpret: () => 'HOLD',
      },
    }

    const compiled = compileServingPolicy([taglessSetup])
    expect(compiled.setupById.get('custom-tagless-setup')).toBe(taglessSetup)
    expect(compiled.setupByTag.size).toBe(0)
  })

  test('rejects empty policy, duplicate setupId, duplicate tags, missing required tags, and invalid bounds at startup', () => {
    expect(Result.isFailure(compileServingPolicyResult([]))).toBe(true)
    expect(Result.isFailure(compileServingPolicyResult([openingDirectionalSetup, openingDirectionalSetup]))).toBe(true)
    expect(
      Result.isFailure(
        compileServingPolicyResult([openingDirectionalSetup, openingPairSetup], { requiredTags: XENON_ORDER_TAGS }),
      ),
    ).toBe(true)

    const dupTagSetup = {
      ...rollingSetup,
      ref: { ...rollingSetup.ref, setupId: 'dup-tag-setup' },
      tags: [openingDirectionalSetup.tags[0]!],
    }
    expect(Result.isFailure(compileServingPolicyResult([openingDirectionalSetup, dupTagSetup]))).toBe(true)

    expect(
      Result.isFailure(compileServingPolicyResult([openingDirectionalSetup], { maxAdmittedGroupsPerBatch: 0 })),
    ).toBe(true)
    expect(
      Result.isFailure(compileServingPolicyResult([openingDirectionalSetup], { maxAdmittedLegsPerBatch: -1 })),
    ).toBe(true)
    expect(() => compileServingPolicy([])).toThrow()
  })

  test('fails closed on unknown tags across registry, admission, semantics, hold, and management lookups', () => {
    const unknown = 'EXPERIMENTAL_UNKNOWN_TAG' as unknown as (typeof XENON_ORDER_TAGS)[number]
    expect(Result.isFailure(lookupSetupByTag(incumbentXenonServingPolicy, unknown))).toBe(true)
    expect(() => requireSetupByTag(incumbentXenonServingPolicy, unknown)).toThrow(/Unknown Jev setup leg tag/)
    expect(() =>
      resolveV59XenonAdmissionMode({ protocol: { schemaVersion: 'bayn.jev.protocol.v60' }, tag: unknown }),
    ).toThrow(/Unknown Jev setup leg tag/)
    expect(Result.isFailure(mapXenonTagToSemantics(unknown))).toBe(true)
    expect(() =>
      resolveXenonV60SessionWindow({
        tag: unknown,
        signalMinute: 60,
        effectiveHoldMinutes: 90,
        policyBaseHoldMinutes: 149,
      }),
    ).toThrow(/Unknown Xenon order tag/)
    expect(() => xenonWaveBaseHoldMinutes(unknown)).toThrow(/Unknown Xenon order tag/)
    expect(() => effectiveXenonHoldMinutes({ tag: unknown, effectiveMinute: 60, totalMinutes: 390 })).toThrow(
      /Unknown Xenon order tag/,
    )
    expect(() => resolveManagementRuleForExitPlanSource({ tag: unknown })).toThrow(/Unknown Jev setup leg tag/)
    expect(() => resolveExitControlsForExitPlanSource({ tag: unknown })).toThrow(/Unknown Jev setup leg tag/)
    // Non-Xenon legacy/chart Jev positions without a tag explicitly resolve to the default controls.
    expect(resolveManagementRuleForExitPlanSource({})).toBe(defaultExitAdviceManagementRule)
    expect(resolveExitControlsForExitPlanSource({}).exit).toBe(defaultExitAdviceJevRule)
  })

  test('resolves overlapping symbol conflicts by priority, abstains ties, and never splits required pairs', () => {
    const highPair = makeGroup(openingDirectionalSetup, 'g-f1', 300, [
      { symbol: 'NVDA', side: 'LONG', role: 'DIRECTIONAL_CORE' },
      { symbol: 'AAPL', side: 'SHORT', role: 'COUNTER_HEDGE' },
    ])
    const lowRolling = makeGroup(rollingSetup, 'g-p2', 100, [{ symbol: 'NVDA', side: 'SHORT' }])
    const disjointRolling = makeGroup(rollingSetup, 'g-p2-ok', 100, [{ symbol: 'QQQ', side: 'LONG' }])

    const byPriority = resolveSetupGroupConflicts([highPair, lowRolling, disjointRolling])
    expect(byPriority.admitted.map((g) => g.groupKey)).toEqual(['g-f1', 'g-p2-ok'])
    expect(byPriority.abstained).toEqual([
      {
        groupKey: 'g-p2',
        setupId: rollingSetup.ref.setupId,
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: [openingDirectionalSetup.ref.setupId],
        conflictingSymbols: ['NVDA'],
      },
    ])

    // Tie on priority abstains BOTH groups without splitting the required pair.
    const tiedA = makeGroup(openingDirectionalSetup, 'g-tie-a', 200, [
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'AAPL', side: 'SHORT' },
    ])
    const tiedB = makeGroup(openingPairSetup, 'g-tie-b', 200, [
      { symbol: 'NVDA', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const tied = resolveSetupGroupConflicts([tiedA, tiedB])
    expect(tied.admitted).toEqual([])
    expect(tied.abstained.map((entry) => entry.reason)).toEqual(['CONFLICT_TIE_ABSTAIN', 'CONFLICT_TIE_ABSTAIN'])
    expect(tied.abstained.every((entry) => entry.conflictingSymbols.includes('NVDA'))).toBe(true)
  })

  test('bounds admitted groups and legs before dispatch without splitting a pair', () => {
    const pair1 = makeGroup(openingDirectionalSetup, 'g-1', 300, [
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'AAPL', side: 'SHORT' },
    ])
    const pair2 = makeGroup(openingPairSetup, 'g-2', 200, [
      { symbol: 'MSFT', side: 'LONG' },
      { symbol: 'AMD', side: 'SHORT' },
    ])
    const single = makeGroup(rollingSetup, 'g-3', 100, [{ symbol: 'QQQ', side: 'LONG' }])

    const bounded = boundAdmittedSetupGroups([pair1, pair2, single], {
      maxAdmittedGroupsPerBatch: 2,
      maxAdmittedLegsPerBatch: 3,
    })
    // Pair2 (2 legs) cannot fit in remaining 1-leg budget so it is abstained atomically; single (1 leg) fits.
    expect(bounded.admitted.map((g) => g.groupKey)).toEqual(['g-1', 'g-3'])
    expect(bounded.abstained.map((a) => ({ key: a.groupKey, reason: a.reason }))).toEqual([
      { key: 'g-2', reason: 'BATCH_LEG_LIMIT' },
    ])
  })
})
