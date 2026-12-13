import { afterEach, describe, expect, it, vi } from 'vitest'
import { publishReview, readTarget } from './risk-github'
import { reviewBody, reviewMarker, type RiskReport } from './risk-report'

const github = { apiBaseUrl: 'https://github.test', userAgent: 'test', ackReaction: '+1', token: 'fixture' }
const command = { repositoryFullName: 'proompteng/lab', pullNumber: 17, deliveryId: 'test' }
const target = { baseSha: 'c'.repeat(40), headSha: 'a'.repeat(40), changedFiles: 1, additions: 1, deletions: 0 }
const pull = {
  number: 17,
  head: { sha: target.headSha },
  base: { sha: target.baseSha },
  state: 'open',
  user: { login: 'author' },
  draft: false,
  merged: false,
  changed_files: 1,
  additions: 1,
  deletions: 0,
}
const actor = { login: 'tuslagch' }
const report: RiskReport = {
  status: 'reviewed',
  risk: 'medium',
  reviewers: ['correctness'],
  noTextDiff: [],
  findings: [],
}
const body = reviewBody(target, report)
const posted = { id: 22, user: actor, body, state: 'COMMENTED', commit_id: target.headSha }
const mockResponses = (...responses: unknown[]) => {
  const send = vi.fn()
  for (const response of responses) send.mockResolvedValueOnce(Response.json(response))
  vi.stubGlobal('fetch', send)
  return send
}
afterEach(() => vi.unstubAllGlobals())

describe('advisory PR review', () => {
  it('never accepts a different actor, pending draft or approval as an existing advisory', async () => {
    const send = mockResponses(
      actor,
      [
        { ...posted, user: { login: 'other' } },
        { ...posted, state: 'PENDING' },
        { ...posted, state: 'APPROVED' },
      ],
      pull,
      posted,
    )
    expect(await publishReview(github, command, target, report)).toBe(22)
    const [url, init] = send.mock.calls.at(-1) ?? []
    expect(url).toBe('https://github.test/repos/proompteng/lab/pulls/17/reviews')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ event: 'COMMENT', commit_id: target.headSha, body })
    expect(body).toBe(`${reviewMarker(target)}\n**Medium risk.** I found no correctness issues in 1 file.`)
  })

  it('keeps a clean review to one visible line', () => {
    const change = { ...target, changedFiles: 5 }
    expect(reviewBody(change, report)).toBe(
      `${reviewMarker(change)}\n**Medium risk.** I found no correctness issues in 5 files.`,
    )
  })

  it('gives a short reason when the review could not run', () => {
    expect(reviewBody(target, { status: 'unavailable', reason: 'comparison' })).toBe(
      `${reviewMarker(target)}\n**Review incomplete.** I couldn't read the full diff.`,
    )
    expect(reviewBody(target, { status: 'unavailable', reason: 'inference' })).toBe(
      `${reviewMarker(target)}\n**Review incomplete.** Flamingo couldn't finish the review.`,
    )
  })

  it('lists the same issue once when two checks find it', () => {
    const issue = { kind: 'duplicate-effect', path: 'src/jobs.ts', line: 11 } as const
    const text = reviewBody(target, {
      ...report,
      risk: 'high',
      reviewers: ['correctness', 'reliability'],
      findings: [
        { ...issue, reviewer: 'correctness' },
        { ...issue, reviewer: 'reliability' },
      ],
    })
    expect(text).toBe(
      `${reviewMarker(target)}\n**High risk.** I found 1 issue in 1 file.\n\n- \`src/jobs.ts:11\` A retry may run this twice.`,
    )
  })

  it('finds its previous comment on later pages without a second write', async () => {
    const send = mockResponses(
      actor,
      Array.from({ length: 100 }, () => ({ ...posted, body: 'Unrelated' })),
      [posted],
      pull,
    )
    expect(await publishReview(github, command, target, report)).toBe(22)
    expect(send.mock.calls[2]?.[0]).toContain('page=2')
    expect(send.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it('rejects a stale review body returned after updating an incomplete advisory', async () => {
    const stale = { ...posted, body: reviewBody(target, { status: 'unavailable', reason: 'inference' }) }
    const send = mockResponses(actor, [stale], pull, stale)
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')
    expect(send.mock.calls.at(-1)?.[1].method).toBe('PUT')
  })

  it('recognizes the same review with GitHub line endings', async () => {
    const send = mockResponses(actor, [{ ...posted, body: body.replaceAll('\n', '\r\n') }], pull)
    expect(await publishReview(github, command, target, report)).toBe(22)
    expect(send.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it('requires the intended GitHub account', async () => {
    const send = mockResponses({ login: 'other' })
    await expect(publishReview(github, command, target, report)).rejects.toThrow('Unexpected risk reviewer identity')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([{ draft: true }, { merged: true }, { state: 'closed' }, { user: actor }, { number: 99 }])(
    'ignores ineligible PRs %#',
    async (change) => {
      mockResponses({ ...pull, ...change })
      expect(await readTarget(github, command)).toBeNull()
    },
  )

  it('skips a comparison that became stale before the GitHub write', async () => {
    const send = mockResponses(actor, [], { ...pull, base: { sha: 'd'.repeat(40) } })
    expect(await publishReview(github, command, target, report)).toBeNull()
    expect(send.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it.each(['APPROVED', 'PENDING', 'CHANGES_REQUESTED'])('rejects a %s receipt', async (state) => {
    mockResponses(actor, [], pull, { ...posted, state })
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')
  })

  it('never claims a model ran when only metadata was available', () => {
    const text = reviewBody(
      { ...target, changedFiles: 3, additions: 0 },
      {
        ...report,
        noTextDiff: ['img/@team/poster.png', 'b/wall.png', 'other/hidden.png'],
        reviewers: [],
      },
    )
    expect(text).toContain('I checked file paths only')
    expect(text).toContain('GitHub provided no text diff for `poster.png`, `wall.png` and 1 more.')
    expect(text).not.toMatch(/@team|I found no|Low risk|Reviewed with internal/)
  })

  it('renders only controlled text and sanitized locations from the review', () => {
    const path = 'src/@team/`unsafe`\n[click](https://example.test)'
    const text = reviewBody(target, {
      ...report,
      findings: [{ reviewer: 'correctness', kind: 'data-loss', path, line: 42 }],
    })
    expect(text.startsWith(reviewMarker(target))).toBe(true)
    expect(text).toContain(':42')
    expect(text).toContain('discard data')
    expect(text).not.toMatch(/@team|https:|\[click\]|`unsafe`|I found no/)
  })
})
