import { describe, expect, test } from 'bun:test'

import {
  classifyProtectionReleaseFrontierMismatch,
  type ProtectionReleaseFrontierDiff,
  type ReleaseFrontier,
} from './protection-release'

const baseFrontier: ReleaseFrontier = {
  authorityGenerationHash: 'a'.repeat(64),
  authorityVersion: '2',
  cycleVersion: '3',
  reconciliationId: 'b'.repeat(64),
  observationGeneration: '11',
  brokerEvents: '0',
  mutations: '0',
  protectionCommands: '1',
  latestCommand: {
    intentId: 'c'.repeat(64),
    accountId: 'paper-account-12345',
    brokerOrderId: 'order-stop-98765',
    requestedAt: '2026-12-11T15:30:00.123Z',
  },
  notifications: '0',
}

const allowedDiffs = new Set<ProtectionReleaseFrontierDiff>([
  'authority-generation',
  'authority-version',
  'cycle-version',
  'reconciliation',
  'observation-generation',
  'broker-events',
  'mutations',
  'protection-commands',
  'latest-command',
  'notifications',
  'canonical-only',
  'multiple',
])

const sensitiveValues = [
  baseFrontier.authorityGenerationHash,
  baseFrontier.reconciliationId,
  baseFrontier.latestCommand!.intentId,
  baseFrontier.latestCommand!.accountId,
  baseFrontier.latestCommand!.brokerOrderId,
  baseFrontier.latestCommand!.requestedAt,
]

describe('protection-release record frontier diagnostics', () => {
  test.each([
    [
      'authority-generation',
      { ...baseFrontier, authorityGenerationHash: 'f'.repeat(64) },
      'bayn.protection_release.record.frontier.authority_generation_changed',
    ],
    [
      'authority-version',
      { ...baseFrontier, authorityVersion: '3' },
      'bayn.protection_release.record.frontier.authority_version_changed',
    ],
    [
      'cycle-version',
      { ...baseFrontier, cycleVersion: '4' },
      'bayn.protection_release.record.frontier.cycle_version_changed',
    ],
    [
      'reconciliation',
      { ...baseFrontier, reconciliationId: 'd'.repeat(64) },
      'bayn.protection_release.record.frontier.reconciliation_changed',
    ],
    [
      'observation-generation',
      { ...baseFrontier, observationGeneration: '12' },
      'bayn.protection_release.record.frontier.observation_generation_changed',
    ],
    [
      'broker-events',
      { ...baseFrontier, brokerEvents: '1' },
      'bayn.protection_release.record.frontier.broker_events_changed',
    ],
    ['mutations', { ...baseFrontier, mutations: '1' }, 'bayn.protection_release.record.frontier.mutations_changed'],
    [
      'protection-commands',
      { ...baseFrontier, protectionCommands: '2' },
      'bayn.protection_release.record.frontier.protection_commands_changed',
    ],
    [
      'latest-command',
      { ...baseFrontier, latestCommand: { ...baseFrontier.latestCommand!, brokerOrderId: 'order-stop-other' } },
      'bayn.protection_release.record.frontier.latest_command_changed',
    ],
    [
      'latest-command',
      { ...baseFrontier, latestCommand: null },
      'bayn.protection_release.record.frontier.latest_command_changed',
    ],
    [
      'notifications',
      { ...baseFrontier, notifications: '1' },
      'bayn.protection_release.record.frontier.notifications_changed',
    ],
  ] as const)('classifies single changed frontier field %s without exporting identifiers', (diff, current, flagKey) => {
    const attrs = classifyProtectionReleaseFrontierMismatch(baseFrontier, current)
    expect(attrs).toEqual({
      'bayn.protection_release.record.outcome': 'rejected',
      'bayn.protection_release.record.reason': 'frontier-changed',
      'bayn.protection_release.record.frontier_diff': diff,
      [flagKey]: true,
    })
    expect(
      allowedDiffs.has(attrs['bayn.protection_release.record.frontier_diff'] as ProtectionReleaseFrontierDiff),
    ).toBe(true)
    const serialized = JSON.stringify(attrs)
    for (const sensitive of sensitiveValues) {
      expect(serialized).not.toContain(sensitive)
    }
  })

  test('classifies simultaneous trade_updates notification, generation, and broker-event races as multiple', () => {
    const attrs = classifyProtectionReleaseFrontierMismatch(baseFrontier, {
      ...baseFrontier,
      observationGeneration: '12',
      notifications: '1',
      brokerEvents: '1',
    })
    expect(attrs).toEqual({
      'bayn.protection_release.record.outcome': 'rejected',
      'bayn.protection_release.record.reason': 'frontier-changed',
      'bayn.protection_release.record.frontier_diff': 'multiple',
      'bayn.protection_release.record.frontier.observation_generation_changed': true,
      'bayn.protection_release.record.frontier.broker_events_changed': true,
      'bayn.protection_release.record.frontier.notifications_changed': true,
    })
  })

  test('classifies fieldwise-identical non-canonical mismatch as canonical-only', () => {
    const attrs = classifyProtectionReleaseFrontierMismatch(baseFrontier, { ...baseFrontier })
    expect(attrs).toEqual({
      'bayn.protection_release.record.outcome': 'rejected',
      'bayn.protection_release.record.reason': 'frontier-changed',
      'bayn.protection_release.record.frontier_diff': 'canonical-only',
      'bayn.protection_release.record.frontier.canonical_only': true,
    })
  })
})
