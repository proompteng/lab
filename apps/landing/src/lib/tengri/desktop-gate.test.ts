import { describe, expect, test } from 'bun:test'

import { createAgentFormSchema } from '@/schemas/tengri-agent'
import {
  applyAuthorizedReadyAgent,
  desktopRefreshDelay,
  resolveDesktopGate,
  shouldRenderTengriDesktop,
} from './desktop-gate'
import type { AgentPhase, TengriAgent, TengriDesktopSnapshot } from './types'

const agent: TengriAgent = {
  id: 'agent-1',
  displayName: 'Tengri',
  phase: 'ready',
  architecture: 'amd64',
  cpuMillis: 2_000,
  memoryMib: 4_096,
  workspaceGib: 32,
  uid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  runtimeEpoch: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  policyVersion: '1',
  nodeName: 'ryzen',
  message: '',
  createdAt: '2026-08-26T00:00:00Z',
  readyAt: '2026-08-26T00:01:00Z',
  lastActivityAt: '2026-08-26T00:01:00Z',
  conditions: [],
}

const snapshot: TengriDesktopSnapshot = {
  authConfigured: true,
  controlPlaneConfigured: true,
  previewGatewayOrigin: 'https://tengri.proompteng.ai',
  authenticated: true,
  user: { id: '1', name: 'Greg', email: '', image: null },
  agents: [agent],
}

describe('Tengri desktop lifecycle gate', () => {
  test('prioritizes connectivity, configuration, and identity before agent state', () => {
    expect(resolveDesktopGate(null, '').kind).toBe('loading')
    expect(resolveDesktopGate(null, 'offline').kind).toBe('error')
    expect(resolveDesktopGate({ ...snapshot, authConfigured: false }, '').kind).toBe('auth-unconfigured')
    expect(resolveDesktopGate({ ...snapshot, authenticated: false, user: null }, '').kind).toBe('sign-in')
    expect(resolveDesktopGate({ ...snapshot, controlPlaneConfigured: false }, '').kind).toBe(
      'control-plane-unconfigured',
    )
    expect(resolveDesktopGate({ ...snapshot, agents: [] }, '').kind).toBe('create')
  })

  test('keeps the last usable agent snapshot through transient polling errors', () => {
    expect(resolveDesktopGate(snapshot, 'temporary timeout')).toEqual({ kind: 'ready', agent })
  })

  test('maps every control-plane phase to a truthful lifecycle state', () => {
    const expected: Array<[AgentPhase, ReturnType<typeof resolveDesktopGate>['kind']]> = [
      ['ready', 'ready'],
      ['stopped', 'opening'],
      ['failed', 'failed'],
      ['unknown', 'unknown'],
      ['pending', 'transitioning'],
      ['booting', 'transitioning'],
      ['terminating', 'transitioning'],
    ]
    for (const [phase, kind] of expected) {
      expect(resolveDesktopGate({ ...snapshot, agents: [{ ...agent, phase }] }, '').kind).toBe(kind)
    }
  })

  test('never starts a workspace paused by an access check', () => {
    const paused: TengriAgent = {
      ...agent,
      phase: 'stopped',
      conditions: [
        {
          type: 'Ready',
          status: 'False',
          reason: 'AuthorizationPaused',
          message: 'Authorization is recovering',
          lastTransitionAt: '2026-08-26T00:01:00Z',
        },
      ],
    }
    const gate = resolveDesktopGate({ ...snapshot, agents: [paused] }, '')
    expect(gate).toEqual({ kind: 'paused', agent: paused })
    expect(desktopRefreshDelay(gate)).toBe(2_000)
    expect(resolveDesktopGate({ ...snapshot, agents: [{ ...paused, conditions: [] }] }, '').kind).toBe('opening')
  })

  test('normalizes valid agent names and rejects empty or oversized names', () => {
    expect(createAgentFormSchema.parse({ displayName: '  Tengri  ' })).toEqual({ displayName: 'Tengri' })
    expect(createAgentFormSchema.safeParse({ displayName: '   ' }).success).toBe(false)
    expect(createAgentFormSchema.safeParse({ displayName: 'a'.repeat(65) }).success).toBe(false)
  })

  test('keeps the public homepage until auth and the control plane are both configured', () => {
    expect(shouldRenderTengriDesktop(false, false)).toBe(false)
    expect(shouldRenderTengriDesktop(true, false)).toBe(false)
    expect(shouldRenderTengriDesktop(false, true)).toBe(false)
    expect(shouldRenderTengriDesktop(true, true)).toBe(true)
  })

  test('polls transitions quickly without scheduling a refresh from a retired idle deadline', () => {
    const oldAgent = {
      ...agent,
      idleDeadline: new Date(Date.now() + 1_000).toISOString(),
      power: { idleTimeoutMinutes: 1 },
    }
    expect(desktopRefreshDelay({ kind: 'transitioning', agent })).toBe(2_000)
    expect(desktopRefreshDelay({ kind: 'failed', agent: { ...agent, phase: 'failed' } })).toBe(30_000)
    expect(desktopRefreshDelay({ kind: 'ready', agent: oldAgent })).toBe(30_000)
    expect(desktopRefreshDelay({ kind: 'opening', agent })).toBe(30_000)
    expect(desktopRefreshDelay({ kind: 'create' })).toBeNull()
  })

  test('applies an authorized ready agent immediately only when identity and policy version match', () => {
    const stoppedSnapshot: TengriDesktopSnapshot = {
      ...snapshot,
      agents: [{ ...agent, phase: 'stopped', policyVersion: '5' }],
    }
    const resumed: TengriAgent = {
      ...agent,
      phase: 'ready',
      runtimeEpoch: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      policyVersion: '6',
    }
    const expected = {
      principalId: snapshot.user!.id,
      id: agent.id,
      uid: agent.uid,
      minPolicyVersion: '5',
    }

    const applied = applyAuthorizedReadyAgent(stoppedSnapshot, resumed, expected)
    expect(applied?.agents).toEqual([resumed])
    expect(resolveDesktopGate(applied, '')).toEqual({ kind: 'ready', agent: resumed })

    // Rejects switched account, missing principal, newer snapshot observation (e.g. stop/recreate from another tab), mismatched UID, regressed policy version, non-ready phase, Unknown Ready condition, and unauthenticated state.
    expect(
      applyAuthorizedReadyAgent(
        { ...stoppedSnapshot, user: { ...snapshot.user!, id: 'other-user' } },
        resumed,
        expected,
      ),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent(
        { ...stoppedSnapshot, agents: [{ ...agent, phase: 'stopped', policyVersion: '7' }] },
        resumed,
        expected,
      ),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent(
        { ...stoppedSnapshot, agents: [{ ...agent, uid: 'recreated-uid', policyVersion: '1' }] },
        resumed,
        expected,
      ),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent(
        { ...stoppedSnapshot, agents: [{ ...agent, phase: 'terminating', policyVersion: '6' }] },
        resumed,
        expected,
      ),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent({ ...stoppedSnapshot, agents: [{ ...resumed, phase: 'stopped' }] }, resumed, expected),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent({ ...stoppedSnapshot, agents: [{ ...resumed, phase: 'booting' }] }, resumed, expected)
        ?.agents,
    ).toEqual([resumed])
    expect(
      applyAuthorizedReadyAgent({ ...stoppedSnapshot, agents: [] }, resumed, { principalId: snapshot.user!.id }),
    ).toEqual({
      ...stoppedSnapshot,
      agents: [resumed],
    })
    expect(applyAuthorizedReadyAgent(stoppedSnapshot, resumed, { ...expected, principalId: undefined })).toBeNull()
    expect(applyAuthorizedReadyAgent(stoppedSnapshot, { ...resumed, uid: 'other-uid' }, expected)).toBeNull()
    expect(applyAuthorizedReadyAgent(stoppedSnapshot, { ...resumed, policyVersion: '4' }, expected)).toBeNull()
    expect(applyAuthorizedReadyAgent(stoppedSnapshot, { ...resumed, phase: 'stopped' }, expected)).toBeNull()
    expect(
      applyAuthorizedReadyAgent(
        stoppedSnapshot,
        {
          ...resumed,
          conditions: [
            {
              type: 'Ready',
              status: 'Unknown',
              reason: 'ReconcileUnavailable',
              message: 'Runtime status cannot be confirmed',
              lastTransitionAt: '2026-08-26T00:01:00Z',
            },
          ],
        },
        expected,
      ),
    ).toBeNull()
    expect(
      applyAuthorizedReadyAgent({ ...stoppedSnapshot, authenticated: false, user: null }, resumed, expected),
    ).toBeNull()
  })
})
