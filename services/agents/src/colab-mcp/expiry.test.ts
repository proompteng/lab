import { afterEach, describe, expect, it, vi } from 'vitest'

import { RESOURCE_MAP } from '../server/kube-types'
import { __private, renderAgentsPrometheusMetrics } from '../server/metrics'
import { createColabRuntimeReaper, expireBaynColabLeases } from './expiry'
import { colabCaller, ownerPrefix } from './policy'

const expired = 'runtimes/run-1234567890ab-bayn-exp-1795910400-9876543210aabbcc'
const now = 1795910500_000
const listResult = (extra = {}) => ({
  content: [],
  structuredContent: {
    runtimes: [
      { name: expired, connectionInfo: { token: 'not logged' } },
      { name: 'runtimes/run-1234567890ab-bayn-exp-1795910600-9876543210aabbcc' },
      { name: 'runtimes/run-1234567890ab-bayn-smoke' },
      { name: 'runtimes/bayn-exp-1795910400-9876543210aabbcc' },
    ],
    ...extra,
  },
})

describe('Colab lease expiry', () => {
  const signal = new AbortController().signal
  afterEach(__private.resetMetricsForTest)

  it('deletes only expired, gateway-scoped Bayn runtimes after a runner disappears', async () => {
    const callTool = vi.fn().mockResolvedValueOnce(listResult()).mockResolvedValue({ content: [] })
    const upstream = { initialize: vi.fn(), listTools: vi.fn(), callTool, getToken: vi.fn(async () => 'test-token') }
    expect(await expireBaynColabLeases(upstream, signal, now)).toBe(1)
    expect(callTool.mock.calls.map(([name, args]) => [name, args])).toEqual([
      ['list_runtimes', {}],
      ['delete_runtime', { name: expired, allowMissing: true }],
    ])
  })

  it.each([
    { nextPageToken: 'other-page' },
    { next_page_token: 'next' },
    { unreachable: [expired] },
    { runtimes: [null] },
  ])('does not delete when the result cannot establish a complete list (%j)', async (extra) => {
    const callTool = vi.fn().mockResolvedValueOnce(listResult(extra))
    const upstream = { initialize: vi.fn(), listTools: vi.fn(), callTool, getToken: vi.fn(async () => 'test-token') }
    await expect(expireBaynColabLeases(upstream, signal, now)).rejects.toThrow(/runtime list/)
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  const identity = { namespace: 'research', agentRun: 'job', agentRunUid: 'original', serviceAccount: 'runner' }
  const owned = `runtimes/${ownerPrefix('research/job/original')}gpu`
  const fixture = (runtimes: { name: string; createTime?: string }[], phase = 'Running') => {
    const get = vi.fn<() => Promise<Record<string, unknown> | null>>(async () => ({
      metadata: { uid: identity.agentRunUid },
      status: { phase },
    }))
    const callTool = vi
      .fn()
      .mockImplementation(async (tool) => (tool === 'list_runtimes' ? listResult({ runtimes }) : { content: [] }))
    const upstream = { initialize: vi.fn(), listTools: vi.fn(), callTool, getToken: vi.fn(async () => 'test-token') }
    const reaper = createColabRuntimeReaper(upstream, { get })
    reaper.rememberOwner(identity, now)
    const deletions = () => callTool.mock.calls.filter(([name]) => name === 'delete_runtime').map(([, args]) => args)
    return { ...reaper, get, callTool, deletions }
  }

  it('keeps a running research pod and reaps its own runtimes after replacement', async () => {
    const dashboard = {
      namespace: 'openresearch',
      serviceAccount: 'openresearch-colab',
      podName: 'dashboard',
      podUid: 'original',
    } as const
    const name = 'runtimes/' + ownerPrefix(colabCaller(dashboard)) + 'trial'
    const { rememberOwner, sweep, get, deletions } = fixture([{ name }])
    rememberOwner(dashboard, now)
    expect(await sweep(signal, now)).toBe(0)
    expect(get).toHaveBeenCalledWith('pod', 'dashboard', 'openresearch')
    get.mockResolvedValueOnce({ metadata: { uid: 'new' }, status: { phase: 'Running' } })
    expect(await sweep(signal, now)).toBe(1)
    expect(deletions()).toEqual([{ name, allowMissing: true }])
  })

  it.each(['Succeeded', 'Failed', 'Cancelled'])('reclaims only runtimes of the verified %s owner', async (phase) => {
    const { sweep, get, deletions } = fixture(
      [
        { name: owned },
        { name: `${owned}-2` },
        { name: 'runtimes/personal' },
        { name: 'runtimes/run-1234567890ab-unknown' },
        { name: `${owned}/sessions/one` },
      ],
      phase,
    )
    expect(await sweep(signal, now)).toBe(2)
    expect(get).toHaveBeenCalledWith(RESOURCE_MAP.AgentRun, 'job', 'research')
    expect(get).toHaveBeenCalledTimes(1)
    expect(deletions()).toEqual([
      { name: owned, allowMissing: true },
      { name: `${owned}-2`, allowMissing: true },
    ])
    expect(renderAgentsPrometheusMetrics()).toContain(
      'agents_colab_mcp_runtimes_reaped_total{reason="owner_terminal"} 2\n',
    )
  })

  it('requires evidence of a missing UID, not an unknown phase or a failed lookup', async () => {
    const { sweep, get, deletions } = fixture([{ name: owned }])
    await sweep(signal, now)
    get.mockResolvedValueOnce({ metadata: { uid: 'original' } })
    await sweep(signal, now)
    get.mockRejectedValueOnce(new Error('forbidden'))
    await expect(sweep(signal, now)).rejects.toThrow()
    expect(deletions()).toEqual([])
    get.mockResolvedValueOnce(null)
    expect(await sweep(signal, now)).toBe(1)
    get.mockResolvedValueOnce({ metadata: { uid: 'replacement' }, status: { phase: 'Running' } })
    expect(await sweep(signal, now)).toBe(1)
    expect(renderAgentsPrometheusMetrics()).toContain(
      'agents_colab_mcp_runtimes_reaped_total{reason="owner_missing"} 2\n',
    )
  })

  it('keeps the original Bayn lease deadline independent of a failed owner check', async () => {
    const { sweep, get, deletions } = fixture([{ name: owned }, { name: expired }])
    get.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'))
    await expect(sweep(signal, now)).rejects.toThrow(/runtime owners/)
    expect(deletions()).toEqual([{ name: expired, allowMissing: true }])
  })

  it('bounds age from provider creation or first complete observation, never for personal runtimes', async () => {
    const day = 24 * 60 * 60 * 1000
    const createTime = new Date(now - day).toISOString()
    const runtimes = [
      { name: owned, createTime },
      { name: 'runtimes/personal', createTime },
      { name: 'runtimes/run-1234567890ab-no-clock' },
      { name: 'runtimes/run-1234567890ab-', createTime },
    ]
    const { sweep, get, deletions } = fixture(runtimes)
    expect(await sweep(signal, now)).toBe(1)
    runtimes.shift()
    expect(await sweep(signal, now + day - 1)).toBe(0)
    expect(await sweep(signal, now + day)).toBe(1)
    expect(get).not.toHaveBeenCalled()
    expect(deletions()).toEqual([
      { name: owned, allowMissing: true },
      { name: 'runtimes/run-1234567890ab-no-clock', allowMissing: true },
    ])
    expect(renderAgentsPrometheusMetrics()).toContain('agents_colab_mcp_runtimes_reaped_total{reason="max_age"} 2\n')
  })

  it('does not check owners on partial lists or count unconfirmed deletes', async () => {
    const { sweep, get, callTool, deletions } = fixture([{ name: owned }], 'Failed')
    callTool.mockResolvedValueOnce(listResult({ runtimes: [{ name: owned }], unreachable: ['region'] }))
    await expect(sweep(signal, now)).rejects.toMatchObject({ code: 'colab_lease_list_incomplete' })
    expect(get).not.toHaveBeenCalled()
    expect(deletions()).toEqual([])
    callTool
      .mockResolvedValueOnce(listResult({ runtimes: [{ name: expired }, { name: owned }] }))
      .mockResolvedValueOnce({ content: [] })
      .mockResolvedValueOnce({ content: [], isError: true })
    await expect(sweep(signal, now)).rejects.toMatchObject({ code: 'colab_lease_delete_failed' })
    const metrics = renderAgentsPrometheusMetrics()
    expect(metrics).toContain('agents_colab_mcp_runtimes_reaped_total{reason="bayn_expired"} 1\n')
    expect(metrics).not.toContain('reason="owner_terminal"} 1')
  })
})
