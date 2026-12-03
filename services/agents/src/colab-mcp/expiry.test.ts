import { describe, expect, it, vi } from 'vitest'

import { expireBaynColabLeases } from './expiry'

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

  it('deletes only expired, gateway-scoped Bayn runtimes after a runner disappears', async () => {
    const callTool = vi.fn().mockResolvedValueOnce(listResult()).mockResolvedValue({ content: [] })
    const upstream = { initialize: vi.fn(), listTools: vi.fn(), callTool, getToken: vi.fn(async () => 'test-token') }
    expect(await expireBaynColabLeases(upstream, signal, now)).toBe(1)
    expect(callTool.mock.calls.map(([name, args]) => [name, args])).toEqual([
      ['list_runtimes', {}],
      ['delete_runtime', { name: expired, allowMissing: true }],
    ])
  })

  it.each([{ nextPageToken: 'other-page' }, { unreachable: [expired] }, { runtimes: [null] }])(
    'does not delete when the result cannot establish a complete list (%j)',
    async (extra) => {
      const callTool = vi.fn().mockResolvedValueOnce(listResult(extra))
      const upstream = { initialize: vi.fn(), listTools: vi.fn(), callTool, getToken: vi.fn(async () => 'test-token') }
      await expect(expireBaynColabLeases(upstream, signal, now)).rejects.toThrow(/runtime list/)
      expect(callTool).toHaveBeenCalledTimes(1)
    },
  )
})
