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
    const defaultControls = resolveExitControlsForExitPlanSource({})
    expect(defaultControls.kind).toBe('INCUMBENT')
    if (defaultControls.kind === 'INCUMBENT') {
      expect(defaultControls.exit).toBe(defaultExitAdviceJevRule)
    }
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

  test('recomputes companion symbols after discarding outranked required groups', () => {
    const aapl = makeGroup(openingDirectionalSetup, 'g-aapl-100', 100, [{ symbol: 'AAPL', side: 'LONG' }])
    const pair = makeGroup(openingPairSetup, 'g-pair-10', 10, [
      { symbol: 'AAPL', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const msft = makeGroup(rollingSetup, 'g-msft-5', 5, [{ symbol: 'MSFT', side: 'SHORT' }])

    const resolved = resolveSetupGroupConflicts([aapl, pair, msft])
    expect(resolved.admitted.map((g) => g.groupKey)).toEqual(['g-aapl-100', 'g-msft-5'])
    expect(resolved.abstained).toEqual([
      {
        groupKey: 'g-pair-10',
        setupId: openingPairSetup.ref.setupId,
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: [openingDirectionalSetup.ref.setupId],
        conflictingSymbols: ['AAPL'],
      },
    ])
  })

  test('preserves direct tie abstention while releasing non-tied companion legs', () => {
    const pair = makeGroup(openingPairSetup, 'g-pair-10', 10, [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'MSFT', side: 'SHORT' },
    ])
    const aaplTie = makeGroup(openingDirectionalSetup, 'g-aapl-10', 10, [{ symbol: 'AAPL', side: 'SHORT' }])

    const directTie = resolveSetupGroupConflicts([pair, aaplTie])
    expect(directTie.admitted).toEqual([])
    expect(directTie.abstained).toEqual([
      {
        groupKey: 'g-pair-10',
        setupId: openingPairSetup.ref.setupId,
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: [openingDirectionalSetup.ref.setupId, openingPairSetup.ref.setupId].toSorted(),
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'g-aapl-10',
        setupId: openingDirectionalSetup.ref.setupId,
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: [openingDirectionalSetup.ref.setupId, openingPairSetup.ref.setupId].toSorted(),
        conflictingSymbols: ['AAPL'],
      },
    ])

    const msftLow = makeGroup(rollingSetup, 'g-msft-5', 5, [{ symbol: 'MSFT', side: 'LONG' }])
    const aaplLow = makeGroup(rollingSetup, 'g-aapl-5', 5, [{ symbol: 'AAPL', side: 'LONG' }])
    const withLow = resolveSetupGroupConflicts([pair, aaplTie, msftLow, aaplLow])
    expect(withLow.admitted.map((g) => g.groupKey)).toEqual(['g-msft-5'])
    expect(
      withLow.abstained.map((a) => ({ key: a.groupKey, reason: a.reason, symbols: a.conflictingSymbols })),
    ).toEqual([
      { key: 'g-pair-10', reason: 'CONFLICT_TIE_ABSTAIN', symbols: ['AAPL'] },
      { key: 'g-aapl-10', reason: 'CONFLICT_TIE_ABSTAIN', symbols: ['AAPL'] },
      { key: 'g-aapl-5', reason: 'CONFLICT_TIE_ABSTAIN', symbols: ['AAPL'] },
    ])
  })

  test('handles transitive rollback chains, phantom-tie prevention, and tie cascades', () => {
    const setupFor = (id: string, requiresCompletePair: boolean) => ({
      ref: { ...rollingSetup.ref, setupId: id },
      requiresCompletePair,
    })

    // 5-group descending chain: G1(100,AAPL) beats G2(50,AAPL/MSFT), freeing G3(20,MSFT/NVDA),
    // which beats G4(10,NVDA/AMD), freeing G5(5,AMD).
    const g1 = makeGroup(setupFor('s-g1', false), 'g1', 100, [{ symbol: 'AAPL', side: 'LONG' }])
    const g2 = makeGroup(setupFor('s-g2', true), 'g2', 50, [
      { symbol: 'AAPL', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const g3 = makeGroup(setupFor('s-g3', true), 'g3', 20, [
      { symbol: 'MSFT', side: 'SHORT' },
      { symbol: 'NVDA', side: 'LONG' },
    ])
    const g4 = makeGroup(setupFor('s-g4', true), 'g4', 10, [
      { symbol: 'NVDA', side: 'SHORT' },
      { symbol: 'AMD', side: 'LONG' },
    ])
    const g5 = makeGroup(setupFor('s-g5', false), 'g5', 5, [{ symbol: 'AMD', side: 'SHORT' }])
    const chain = resolveSetupGroupConflicts([g1, g2, g3, g4, g5])
    expect(chain.admitted.map((g) => g.groupKey)).toEqual(['g1', 'g3', 'g5'])
    expect(chain.abstained).toEqual([
      {
        groupKey: 'g2',
        setupId: 's-g2',
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: ['s-g1'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'g4',
        setupId: 's-g4',
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: ['s-g3'],
        conflictingSymbols: ['NVDA'],
      },
    ])

    // Higher-priority disqualification prevents phantom same-tier tie on MSFT.
    const h = makeGroup(setupFor('s-h', false), 'h', 100, [{ symbol: 'AAPL', side: 'LONG' }])
    const p = makeGroup(setupFor('s-p', true), 'p', 50, [
      { symbol: 'AAPL', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const m = makeGroup(setupFor('s-m', true), 'm', 50, [
      { symbol: 'MSFT', side: 'SHORT' },
      { symbol: 'NVDA', side: 'LONG' },
    ])
    const n = makeGroup(setupFor('s-n', false), 'n', 10, [{ symbol: 'NVDA', side: 'SHORT' }])
    const noPhantom = resolveSetupGroupConflicts([h, p, m, n])
    expect(noPhantom.admitted.map((g) => g.groupKey)).toEqual(['h', 'm'])
    expect(noPhantom.abstained).toEqual([
      {
        groupKey: 'p',
        setupId: 's-p',
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: ['s-h'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'n',
        setupId: 's-n',
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: ['s-m'],
        conflictingSymbols: ['NVDA'],
      },
    ])

    // Transitive tie unblocks lower-tier pair which displaces even lower-tier standalone.
    const a = makeGroup(setupFor('s-a', false), 'a', 100, [{ symbol: 'AAPL', side: 'LONG' }])
    const p1 = makeGroup(setupFor('s-p1', true), 'p1', 100, [
      { symbol: 'AAPL', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const p2 = makeGroup(setupFor('s-p2', true), 'p2', 50, [
      { symbol: 'MSFT', side: 'SHORT' },
      { symbol: 'NVDA', side: 'LONG' },
    ])
    const nLow = makeGroup(setupFor('s-nlow', false), 'n-low', 10, [{ symbol: 'NVDA', side: 'SHORT' }])
    const tieUnblocks = resolveSetupGroupConflicts([a, p1, p2, nLow])
    expect(tieUnblocks.admitted.map((g) => g.groupKey)).toEqual(['p2'])
    expect(tieUnblocks.abstained).toEqual([
      {
        groupKey: 'a',
        setupId: 's-a',
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: ['s-a', 's-p1'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'p1',
        setupId: 's-p1',
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: ['s-a', 's-p1'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'n-low',
        setupId: 's-nlow',
        reason: 'OUTRANKED_BY_PRIORITY',
        conflictingSetupIds: ['s-p2'],
        conflictingSymbols: ['NVDA'],
      },
    ])

    // Same-tier chain tie frees non-tied companion leg.
    const t1 = makeGroup(setupFor('s-t1', false), 't1', 10, [{ symbol: 'AAPL', side: 'LONG' }])
    const t2 = makeGroup(setupFor('s-t2', true), 't2', 10, [
      { symbol: 'AAPL', side: 'SHORT' },
      { symbol: 'MSFT', side: 'LONG' },
    ])
    const t3 = makeGroup(setupFor('s-t3', true), 't3', 10, [
      { symbol: 'MSFT', side: 'SHORT' },
      { symbol: 'NVDA', side: 'LONG' },
    ])
    const nvdaLow = makeGroup(setupFor('s-nvda-low', false), 'nvda-low', 5, [{ symbol: 'NVDA', side: 'SHORT' }])
    const sameTierChain = resolveSetupGroupConflicts([t1, t2, t3, nvdaLow])
    expect(sameTierChain.admitted.map((g) => g.groupKey)).toEqual(['nvda-low'])
    expect(sameTierChain.abstained.map((entry) => entry.reason)).toEqual([
      'CONFLICT_TIE_ABSTAIN',
      'CONFLICT_TIE_ABSTAIN',
      'CONFLICT_TIE_ABSTAIN',
    ])

    // Higher-tier tie blocks mid-tier pair and frees low-tier companion.
    const a1 = makeGroup(setupFor('s-a1', false), 'a1', 100, [{ symbol: 'AAPL', side: 'LONG' }])
    const a2 = makeGroup(setupFor('s-a2', false), 'a2', 100, [{ symbol: 'AAPL', side: 'SHORT' }])
    const midPair = makeGroup(setupFor('s-mid-pair', true), 'mid-pair', 50, [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'MSFT', side: 'SHORT' },
    ])
    const msftFree = makeGroup(setupFor('s-msft-free', false), 'msft-free', 10, [{ symbol: 'MSFT', side: 'LONG' }])
    const higherTieBlocks = resolveSetupGroupConflicts([a1, a2, midPair, msftFree])
    expect(higherTieBlocks.admitted.map((g) => g.groupKey)).toEqual(['msft-free'])
    expect(higherTieBlocks.abstained).toEqual([
      {
        groupKey: 'a1',
        setupId: 's-a1',
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: ['s-a1', 's-a2'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'a2',
        setupId: 's-a2',
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: ['s-a1', 's-a2'],
        conflictingSymbols: ['AAPL'],
      },
      {
        groupKey: 'mid-pair',
        setupId: 's-mid-pair',
        reason: 'CONFLICT_TIE_ABSTAIN',
        conflictingSetupIds: ['s-a1', 's-a2'],
        conflictingSymbols: ['AAPL'],
      },
    ])
  })

  test('is deterministic and invariant across all input permutations', () => {
    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [[...items]]
      const result: T[][] = []
      for (let i = 0; i < items.length; i += 1) {
        const current = items[i]!
        const rest = [...items.slice(0, i), ...items.slice(i + 1)]
        for (const tail of permutations(rest)) {
          result.push([current, ...tail])
        }
      }
      return result
    }

    const setupFor = (id: string, requiresCompletePair: boolean) => ({
      ref: { ...rollingSetup.ref, setupId: id },
      requiresCompletePair,
    })

    const scenarios: readonly (readonly ProposalBatch[])[] = [
      // Direct rollback (24 permutations)
      [
        makeGroup(setupFor('s-aapl', false), 'aapl-100', 100, [{ symbol: 'AAPL', side: 'LONG' }]),
        makeGroup(setupFor('s-pair', true), 'pair-10', 10, [
          { symbol: 'AAPL', side: 'SHORT' },
          { symbol: 'MSFT', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-msft', false), 'msft-5', 5, [{ symbol: 'MSFT', side: 'SHORT' }]),
        makeGroup(setupFor('s-nvda', false), 'nvda-1', 1, [{ symbol: 'NVDA', side: 'LONG' }]),
      ],
      // Tie + companion + tied-symbol low-priority (24 permutations)
      [
        makeGroup(setupFor('s-pair', true), 'pair-10', 10, [
          { symbol: 'AAPL', side: 'LONG' },
          { symbol: 'MSFT', side: 'SHORT' },
        ]),
        makeGroup(setupFor('s-aapl', false), 'aapl-10', 10, [{ symbol: 'AAPL', side: 'SHORT' }]),
        makeGroup(setupFor('s-msft', false), 'msft-5', 5, [{ symbol: 'MSFT', side: 'LONG' }]),
        makeGroup(setupFor('s-aapl-low', false), 'aapl-5', 5, [{ symbol: 'AAPL', side: 'LONG' }]),
      ],
      // Transitive phantom-tie prevention (24 permutations)
      [
        makeGroup(setupFor('s-h', false), 'h', 100, [{ symbol: 'AAPL', side: 'LONG' }]),
        makeGroup(setupFor('s-p', true), 'p', 50, [
          { symbol: 'AAPL', side: 'SHORT' },
          { symbol: 'MSFT', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-m', true), 'm', 50, [
          { symbol: 'MSFT', side: 'SHORT' },
          { symbol: 'NVDA', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-n', false), 'n', 10, [{ symbol: 'NVDA', side: 'SHORT' }]),
      ],
      // 5-group descending chain (120 permutations)
      [
        makeGroup(setupFor('s-g1', false), 'g1', 100, [{ symbol: 'AAPL', side: 'LONG' }]),
        makeGroup(setupFor('s-g2', true), 'g2', 50, [
          { symbol: 'AAPL', side: 'SHORT' },
          { symbol: 'MSFT', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-g3', true), 'g3', 20, [
          { symbol: 'MSFT', side: 'SHORT' },
          { symbol: 'NVDA', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-g4', true), 'g4', 10, [
          { symbol: 'NVDA', side: 'SHORT' },
          { symbol: 'AMD', side: 'LONG' },
        ]),
        makeGroup(setupFor('s-g5', false), 'g5', 5, [{ symbol: 'AMD', side: 'SHORT' }]),
      ],
    ]

    for (const baselineInput of scenarios) {
      const baseline = resolveSetupGroupConflicts(baselineInput)
      const baselineAdmittedKeys = baseline.admitted.map((g) => g.groupKey).toSorted()
      const baselineAbstainedByKey = new Map(
        baseline.abstained.map((entry) => [
          entry.groupKey,
          {
            setupId: entry.setupId,
            reason: entry.reason,
            conflictingSetupIds: entry.conflictingSetupIds,
            conflictingSymbols: entry.conflictingSymbols,
          },
        ]),
      )
      const originalByKey = new Map(baselineInput.map((g) => [g.groupKey, g]))

      for (const perm of permutations(baselineInput)) {
        const result = resolveSetupGroupConflicts(perm)
        expect(result.admitted.map((g) => g.groupKey).toSorted()).toEqual(baselineAdmittedKeys)
        expect(result.admitted.length + result.abstained.length).toBe(perm.length)

        // Preserves permutation relative order among admitted groups.
        const admittedPositions = result.admitted.map((g) => perm.indexOf(g))
        expect(admittedPositions).toEqual([...admittedPositions].toSorted((a, b) => a - b))

        // Every admitted group is intact and admitted symbols are pairwise disjoint.
        const seenSymbols = new Set<string>()
        for (const group of result.admitted) {
          expect(group.legs).toEqual(originalByKey.get(group.groupKey)!.legs)
          for (const leg of group.legs) {
            expect(seenSymbols.has(leg.symbol)).toBe(false)
            seenSymbols.add(leg.symbol)
          }
        }

        // Abstention metadata is identical regardless of input order.
        const abstainedByKey = new Map(
          result.abstained.map((entry) => [
            entry.groupKey,
            {
              setupId: entry.setupId,
              reason: entry.reason,
              conflictingSetupIds: entry.conflictingSetupIds,
              conflictingSymbols: entry.conflictingSymbols,
            },
          ]),
        )
        expect(abstainedByKey).toEqual(baselineAbstainedByKey)
      }
    }
  })

  test('preserves incumbent order, empty input, and deduplicates intra-group symbols', () => {
    expect(resolveSetupGroupConflicts([])).toEqual({ admitted: [], abstained: [] })

    const f1Pair = makeGroup(openingDirectionalSetup, 'inc-f1', openingDirectionalSetup.priority, [
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'AMD', side: 'SHORT' },
    ])
    const f3Pair = makeGroup(openingPairSetup, 'inc-f3', openingPairSetup.priority, [
      { symbol: 'META', side: 'LONG' },
      { symbol: 'MSFT', side: 'SHORT' },
    ])
    const p2A = makeGroup(rollingSetup, 'inc-p2-a', rollingSetup.priority, [{ symbol: 'AAPL', side: 'LONG' }])
    const p2B = makeGroup(rollingSetup, 'inc-p2-b', rollingSetup.priority, [
      { symbol: 'QQQ', side: 'LONG' },
      { symbol: 'QQQ', side: 'SHORT' },
    ])
    const disjoint = resolveSetupGroupConflicts([p2A, f3Pair, p2B, f1Pair])
    expect(disjoint.admitted.map((g) => g.groupKey)).toEqual(['inc-p2-a', 'inc-f3', 'inc-p2-b', 'inc-f1'])
    expect(disjoint.admitted[1]!.legs).toEqual(f3Pair.legs)
    expect(disjoint.admitted[3]!.legs).toEqual(f1Pair.legs)
    expect(disjoint.abstained).toEqual([])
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
