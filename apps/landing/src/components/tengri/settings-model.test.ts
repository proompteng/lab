import { describe, expect, test } from 'bun:test'

import type { TengriAgent } from '@/lib/tengri/types'

import {
  commitDesktopLifecycleAction,
  formatAgentDate,
  idleInterval,
  nextIdleCheck,
  formatAgentResources,
  formatAgentUptime,
  selectSleepRequestError,
  shouldRefreshCodexAccount,
  sleepDetail,
} from './settings-model'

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
  power: { idleTimeoutMinutes: 60 },
  nodeName: 'ryzen',
  message: '',
  createdAt: '2026-08-26T08:00:00.000Z',
  readyAt: '2026-08-26T09:00:00.000Z',
  lastActivityAt: '2026-08-26T10:00:00.000Z',
  idleDeadline: '2026-08-26T11:00:00.000Z',
  conditions: [],
}

describe('Tengri Settings model', () => {
  test('only attributes sleep to inactivity when the controller reports it for this stop', () => {
    const sleeping = { ...agent, phase: 'sleeping' as const }
    const claim = {
      type: 'AutomaticSleep',
      status: 'True',
      reason: 'IdleTimeout',
      message: '',
      lastTransitionAt: agent.idleDeadline,
    }
    expect(sleepDetail(sleeping)).toContain('1 hour')
    expect(sleepDetail(sleeping)).not.toContain('after inactivity')
    expect(sleepDetail({ ...sleeping, conditions: [{ ...claim, status: 'False' }] })).not.toContain('after inactivity')
    expect(sleepDetail({ ...sleeping, conditions: [claim] })).toContain('after inactivity')
    expect(sleepDetail({ ...sleeping, power: { idleTimeoutMinutes: 0 } })).toContain('Automatic sleep is off.')
  })

  test('shows the saved interval and only upcoming checks reported by the controller', () => {
    expect([0, 1, 15, 60, 90, 120].map(idleInterval)).toEqual([
      'Never',
      '1 minute',
      '15 minutes',
      '1 hour',
      '90 minutes',
      '2 hours',
    ])
    const before = Date.parse(agent.idleDeadline) - 1000
    expect(nextIdleCheck(agent, before)).toBe(formatAgentDate(agent.idleDeadline, true))
    expect(nextIdleCheck(agent, before + 1000)).toBeNull()
    expect(nextIdleCheck({ ...agent, power: { idleTimeoutMinutes: 0 } }, before)).toBeNull()
    expect(nextIdleCheck({ ...agent, phase: 'sleeping' }, before)).toBeNull()
    expect(nextIdleCheck({ ...agent, idleDeadline: '' }, before)).toBeNull()
    expect(nextIdleCheck(agent, null)).toBeNull()
  })
  test('gates the guest immediately after a lifecycle request commits', async () => {
    const events: string[] = []

    await commitDesktopLifecycleAction({
      action: 'sleep-agent',
      request: async () => {
        events.push('request')
      },
      onCommitted: (action) => events.push(`committed:${action}`),
    })

    expect(events).toEqual(['request', 'committed:sleep-agent'])
  })

  test('does not gate when the lifecycle request fails', async () => {
    const events: string[] = []
    let failure = ''

    try {
      await commitDesktopLifecycleAction({
        action: 'sleep-agent',
        request: async () => {
          throw new Error('rejected')
        },
        onCommitted: () => events.push('committed'),
      })
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause)
    }

    expect(failure).toBe('rejected')
    expect(events).toEqual([])
  })

  test('refreshes Codex only for a visible active Settings window', () => {
    expect(shouldRefreshCodexAccount({ active: true, documentVisible: true })).toBeTrue()
    expect(shouldRefreshCodexAccount({ active: false, documentVisible: true })).toBeFalse()
    expect(shouldRefreshCodexAccount({ active: true, documentVisible: false })).toBeFalse()
  })

  test('surfaces controller refresh failures while waiting for sleep', () => {
    expect(selectSleepRequestError('', 'Tengri control plane is unavailable')).toBe(
      'Tengri control plane is unavailable',
    )
    expect(selectSleepRequestError('Lifecycle request failed', 'Tengri control plane is unavailable')).toBe(
      'Lifecycle request failed',
    )
  })

  test('defers locale-dependent dates until hydration', () => {
    expect(formatAgentDate(agent.createdAt, false)).toBe('—')
    expect(formatAgentDate(agent.createdAt, true)).not.toBe('—')
    expect(formatAgentDate('not-a-date', true)).toBe('—')
  })

  test('formats runtime resources and ready uptime truthfully', () => {
    expect(formatAgentResources(agent)).toBe('2 CPU · 4 GiB RAM')
    expect(formatAgentUptime(agent, Date.parse('2026-08-26T10:31:00.000Z'))).toBe('1h 31m')
    expect(formatAgentUptime({ ...agent, phase: 'sleeping' }, Date.now())).toBe('—')
    expect(formatAgentUptime(agent, null)).toBe('—')
  })
})
