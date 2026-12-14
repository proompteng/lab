import { afterEach, describe, expect, it, vi } from 'vitest'
import { flamingoEndpoint, flamingoModel, reviewWithFlamingo } from './flamingo'
import type { ReviewFile } from './risk-policy'

const file: ReviewFile = {
  filename: 'src/a.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: '@@ -16 +22 @@\n-16|return first * second\n+22|return first + second',
}
const finding = {
  file: 1,
  line: 22,
  kind: 'incorrect-result',
  reason: 'The area of a 2 by 3 rectangle is returned as 5.',
}
const assessment = { risk: 'medium', findings: [finding] }
const completion = (value: unknown, model = flamingoModel, finish = 'stop') =>
  Response.json({ model, choices: [{ finish_reason: finish, message: { content: JSON.stringify(value) } }] })
const review = () => reviewWithFlamingo(flamingoEndpoint, 'correctness', [file])
afterEach(() => vi.unstubAllGlobals())

describe('internal Flamingo review', () => {
  it('uses a credential-free structured request and checks concrete claims against the numbered diff', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(completion(assessment))
      .mockResolvedValueOnce(completion({ confirmed: [1] }))
    vi.stubGlobal('fetch', fetch)
    expect(await review()).toEqual({
      risk: 'medium',
      findings: [{ path: file.filename, line: 22, reviewer: 'correctness', kind: 'incorrect-result' }],
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, options] of fetch.mock.calls) {
      expect(url).toBe('http://flamingo.flamingo.svc.cluster.local/v1/chat/completions')
      expect(options.redirect).toBe('error')
      expect(options.headers).toEqual({ 'content-type': 'application/json' })
      const request = JSON.parse(options.body)
      expect(request.model).toBe('qwen38-flash-next-flamingo')
      expect(request.response_format.json_schema.strict).toBe(true)
      expect(request.messages[1].content).toContain('+22|return')
    }
  })

  it('skips verification for a clean review and never escalates a disproved finding into a blocker', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(completion({ risk: 'high', findings: [] }))
      .mockResolvedValueOnce(completion(assessment))
      .mockResolvedValueOnce(completion({ confirmed: [] }))
    vi.stubGlobal('fetch', fetch)
    expect(await review()).toEqual({ risk: 'high', findings: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await review()).toEqual({ risk: 'medium', findings: [] })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['truncated', () => completion(assessment, flamingoModel, 'length')],
    ['another model', () => completion(assessment, 'wrong-model')],
    ['malformed transport', () => new Response('unexpected private output')],
    ['missing findings', () => completion({ risk: 'high' })],
    ['extra approval command', () => completion({ ...assessment, approve: true })],
    ['invalid category', () => completion({ ...assessment, risk: 'pass' })],
    ['empty reason', () => completion({ ...assessment, findings: [{ ...finding, reason: ' ' }] })],
    ['unknown file', () => completion({ ...assessment, findings: [{ ...finding, file: 2 }] })],
  ] as const)('blocks %s without leaking model output', async (_, response) => {
    const fetch = vi.fn().mockResolvedValueOnce(response())
    vi.stubGlobal('fetch', fetch)
    await expect(review()).rejects.toThrow(/^Flamingo review (invalid|incomplete)$/)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    [finding, { confirmed: [2] }],
    [finding, { confirmed: [1, 1] }],
    [finding, { approved: true }],
    [{ ...finding, line: 23 }, { confirmed: [1] }],
  ] as const)('rejects invalid confirmation evidence %#', async (candidate, confirmation) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(completion({ ...assessment, findings: [candidate] }))
        .mockResolvedValueOnce(completion(confirmation)),
    )
    await expect(review()).rejects.toThrow('Flamingo review invalid')
  })
})
