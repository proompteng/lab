import * as restate from '@restatedev/restate-sdk'
import { Webhooks } from '@octokit/webhooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { approvalObjectKey, riskSignaturePayload } from './contracts'
import { flamingoModel } from './flamingo'
import { startGithubFixture } from './github.integration.test-support'
import { publishReview, readTarget } from './risk-github'
import type { ReviewTarget } from './risk-policy'
import { reviewBody, reviewMarker, reviewRevision, type RiskReport } from './risk-report'
import { makeRiskReviewer } from './risk-review'

const github = { apiBaseUrl: 'https://github.test', userAgent: 'test', ackReaction: '+1', token: 'fixture' }
const command = { repositoryFullName: 'proompteng/lab', pullNumber: 17, deliveryId: 'test' }
const issueUrl = 'https://github.test/repos/proompteng/lab/issues/17'
const target: ReviewTarget = {
  baseSha: 'c'.repeat(40),
  headSha: 'a'.repeat(40),
  changedFiles: 1,
  additions: 1,
  deletions: 0,
}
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
const posted = { id: 22, user: actor, body, issue_url: issueUrl }
const mockResponses = (...responses: unknown[]) => {
  const send = vi.fn()
  for (const response of responses) send.mockResolvedValueOnce(Response.json(response))
  vi.stubGlobal('fetch', send)
  return send
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const visibleBody = (text: string) => text.split('\n').slice(2).join('\n')
const parseBody = (init?: RequestInit) => {
  if (typeof init?.body !== 'string') throw new Error('Expected JSON string body')
  return JSON.parse(init.body) as { body: string }
}

describe('advisory PR comment', () => {
  it('renders clean results as one factual line without risk alarms, first person, or checked-category prose', () => {
    const fourteen = { ...target, changedFiles: 14 }
    const text = reviewBody(fourteen, {
      status: 'reviewed',
      risk: 'critical',
      reviewers: ['correctness', 'reliability', 'adversarial'],
      noTextDiff: [],
      findings: [],
    })
    expect(text).toBe(`${reviewMarker}\n${reviewRevision(fourteen)}\nNo issues found in 14 files.`)
    expect(visibleBody(text)).not.toMatch(
      /Critical|High|Medium|Low|risk|I found|I checked|correctness|reliability|security/i,
    )
    expect(reviewBody(target, report)).toBe(`${reviewMarker}\n${reviewRevision(target)}\nNo issues found in 1 file.`)
  })

  it('gives terse factual text without false all-clears, provider names, or semicolons when a review is incomplete', () => {
    const comparison = reviewBody(target, { status: 'unavailable', reason: 'comparison' })
    const inference = reviewBody(target, { status: 'unavailable', reason: 'inference' })
    expect(comparison).toBe(`${reviewMarker}\n${reviewRevision(target)}\nReview incomplete. Full diff unavailable.`)
    expect(inference).toBe(
      `${reviewMarker}\n${reviewRevision(target)}\nReview incomplete. Automated review unavailable.`,
    )
    expect(visibleBody(comparison)).not.toMatch(/No issues found|I couldn't|Flamingo|risk|;/i)
    expect(visibleBody(inference)).not.toMatch(/No issues found|I couldn't|Flamingo|risk|;/i)
  })

  it('lists findings with count and concise bullets, deduplicating exact matches without hiding distinct issues', () => {
    const issue = { kind: 'duplicate-effect', path: 'src/jobs.ts', line: 11 } as const
    const text = reviewBody(
      { ...target, changedFiles: 14 },
      {
        ...report,
        risk: 'high',
        reviewers: ['correctness', 'reliability', 'adversarial'],
        findings: [
          { ...issue, reviewer: 'correctness' },
          { ...issue, reviewer: 'reliability' },
          { reviewer: 'reliability', kind: 'lost-update', path: 'src/jobs.ts', line: 11 },
          { reviewer: 'adversarial', kind: 'access-control', path: 'src/auth.ts', line: 42 },
        ],
      },
    )
    expect(text).toBe(
      [
        reviewMarker,
        reviewRevision({ ...target, changedFiles: 14 }),
        '3 issues found in 14 files.',
        '',
        '- `src/jobs.ts:11` A retry may run this twice.',
        '- `src/jobs.ts:11` A concurrent write may overwrite this change.',
        "- `src/auth.ts:42` Check the caller's permissions.",
      ].join('\n'),
    )
    expect(visibleBody(text)).not.toMatch(/High risk|Critical risk|I found|;/i)
  })

  it('reports paths-only and missing diffs plainly without false all-clears or semicolons', () => {
    const docsOnly = reviewBody(target, { ...report, risk: 'low', reviewers: [], noTextDiff: [] })
    expect(docsOnly).toBe(`${reviewMarker}\n${reviewRevision(target)}\nChecked file paths only (1 file).`)
    expect(visibleBody(docsOnly)).not.toMatch(/No issues found|Low risk|I checked|Flamingo|;/i)

    const binaryOnly = reviewBody(
      { ...target, changedFiles: 3, additions: 0 },
      {
        ...report,
        noTextDiff: ['img/@team/poster.png', 'b/wall.png', 'other/hidden.png'],
        reviewers: [],
      },
    )
    expect(binaryOnly).toBe(
      [
        reviewMarker,
        reviewRevision({ ...target, changedFiles: 3, additions: 0 }),
        'Checked file paths only (3 files).',
        '',
        'No text diff for `poster.png`, `wall.png`, and 1 more.',
      ].join('\n'),
    )
    expect(visibleBody(binaryOnly)).not.toMatch(
      /@team|No issues found|Low risk|Medium risk|I checked|Flamingo|Reviewed with internal|;/,
    )

    const partial = reviewBody(
      { ...target, changedFiles: 3 },
      { ...report, noTextDiff: ['a/one.png', 'b/two.png'], findings: [] },
    )
    expect(partial).toBe(
      [
        reviewMarker,
        reviewRevision({ ...target, changedFiles: 3 }),
        'No issues found in 1 of 3 files.',
        '',
        'No text diff for `one.png` and `two.png`.',
      ].join('\n'),
    )
  })

  it('renders only controlled text and sanitized locations from the review', () => {
    const path = 'src/@team/`unsafe`\n[click](https://example.test)'
    const text = reviewBody(target, {
      ...report,
      findings: [{ reviewer: 'correctness', kind: 'data-loss', path, line: 42 }],
    })
    expect(text.startsWith(`${reviewMarker}\n${reviewRevision(target)}\n1 issue found in 1 file.`)).toBe(true)
    expect(text).toContain(':42')
    expect(text).toContain('discard data')
    expect(text).not.toMatch(/@team|https:|\[click\]|`unsafe`|No issues found/)
  })

  it('creates one comment on head 1 and edits it in place across successive heads, base changes, and statuses', async () => {
    const comments: Array<{ id: number; user: { login: string }; body: string; issue_url: string }> = [
      { id: 1, user: { login: 'chatgpt-codex-connector[bot]' }, body: `${reviewMarker}\nspoofed`, issue_url: issueUrl },
      { id: 2, user: { login: 'gregkonush' }, body: 'Looks good', issue_url: issueUrl },
      { id: 3, user: actor, body: 'Unrelated bot comment', issue_url: issueUrl },
    ]
    const reviews = [
      { id: 90, user: actor, state: 'APPROVED', commit_id: target.headSha, body: '<!-- codex:ready -->' },
    ]
    let currentPull = { ...pull, changed_files: 14 }
    let nextId = 100
    const requests: Array<{ method: string; path: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input)
        const method = init?.method ?? 'GET'
        requests.push({ method, path: url.pathname + url.search })
        if (url.pathname === '/user') return Response.json(actor)
        if (url.pathname === '/repos/proompteng/lab/pulls/17' && method === 'GET') return Response.json(currentPull)
        if (url.pathname === '/repos/proompteng/lab/issues/17/comments' && method === 'GET')
          return Response.json(comments)
        if (url.pathname === '/repos/proompteng/lab/issues/17/comments' && method === 'POST') {
          const parsed = parseBody(init)
          const created = { id: ++nextId, user: actor, body: parsed.body, issue_url: issueUrl }
          comments.push(created)
          return Response.json(created, { status: 201 })
        }
        const patchMatch = /^\/repos\/proompteng\/lab\/issues\/comments\/(\d+)$/.exec(url.pathname)
        if (patchMatch && method === 'PATCH') {
          const comment = comments.find((item) => item.id === Number(patchMatch[1]))
          if (!comment) return Response.json({ message: 'Not found' }, { status: 404 })
          comment.body = parseBody(init).body
          return Response.json(comment)
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`)
      }),
    )

    const head1: ReviewTarget = { ...target, headSha: '1'.repeat(40), changedFiles: 14 }
    currentPull = { ...pull, head: { sha: head1.headSha }, changed_files: 14 }
    const id1 = await publishReview(github, command, head1, {
      status: 'reviewed',
      risk: 'critical',
      reviewers: ['correctness', 'reliability', 'adversarial'],
      noTextDiff: [],
      findings: [],
    })

    const head2: ReviewTarget = { ...target, headSha: '2'.repeat(40), changedFiles: 15 }
    currentPull = { ...pull, head: { sha: head2.headSha }, changed_files: 15 }
    const id2 = await publishReview(github, command, head2, {
      status: 'reviewed',
      risk: 'critical',
      reviewers: ['correctness', 'reliability', 'adversarial'],
      noTextDiff: [],
      findings: [{ reviewer: 'reliability', kind: 'lost-update', path: 'src/state.ts', line: 19 }],
    })

    const head3: ReviewTarget = { ...target, headSha: '3'.repeat(40), changedFiles: 30 }
    currentPull = { ...pull, head: { sha: head3.headSha }, changed_files: 30 }
    const id3 = await publishReview(github, command, head3, {
      status: 'reviewed',
      risk: 'critical',
      reviewers: ['correctness', 'reliability', 'adversarial'],
      noTextDiff: [],
      findings: [],
    })

    expect(id1).toBe(101)
    expect(id2).toBe(101)
    expect(id3).toBe(101)
    expect(requests.filter((r) => r.method === 'POST')).toEqual([
      { method: 'POST', path: '/repos/proompteng/lab/issues/17/comments' },
    ])
    expect(requests.filter((r) => r.method === 'PATCH')).toEqual([
      { method: 'PATCH', path: '/repos/proompteng/lab/issues/comments/101' },
      { method: 'PATCH', path: '/repos/proompteng/lab/issues/comments/101' },
    ])
    expect(requests.filter((r) => r.method === 'GET')).toHaveLength(9)
    expect(comments.filter((c) => c.user.login === 'tuslagch' && c.body.startsWith(`${reviewMarker}\n`))).toHaveLength(
      1,
    )
    expect(comments[0]?.body).toBe(`${reviewMarker}\nspoofed`)
    expect(comments[1]?.body).toBe('Looks good')
    expect(comments[2]?.body).toBe('Unrelated bot comment')
    expect(reviews).toEqual([
      { id: 90, user: actor, state: 'APPROVED', commit_id: target.headSha, body: '<!-- codex:ready -->' },
    ])

    // Duplicate rerun on identical head 3 result performs zero writes.
    const beforeDuplicate = requests.length
    expect(
      await publishReview(github, command, head3, {
        status: 'reviewed',
        risk: 'critical',
        reviewers: ['correctness', 'reliability', 'adversarial'],
        noTextDiff: [],
        findings: [],
      }),
    ).toBe(101)
    expect(requests.slice(beforeDuplicate).every((r) => r.method === 'GET')).toBe(true)

    // Base change and status transitions (unavailable -> reviewed) edit the same comment in place.
    const rebased: ReviewTarget = { ...head3, baseSha: 'd'.repeat(40) }
    currentPull = { ...currentPull, base: { sha: rebased.baseSha } }
    expect(await publishReview(github, command, rebased, { status: 'unavailable', reason: 'inference' })).toBe(101)
    expect(comments.find((c) => c.id === 101)?.body).toBe(
      `${reviewMarker}\n${reviewRevision(rebased)}\nReview incomplete. Automated review unavailable.`,
    )
    expect(
      await publishReview(github, command, rebased, {
        status: 'reviewed',
        risk: 'low',
        reviewers: [],
        noTextDiff: [],
        findings: [],
      }),
    ).toBe(101)
    expect(comments.find((c) => c.id === 101)?.body).toBe(
      `${reviewMarker}\n${reviewRevision(rebased)}\nChecked file paths only (30 files).`,
    )
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
    expect(requests.filter((r) => r.method === 'PATCH')).toHaveLength(4)
  })

  it('never accepts comments owned by another actor, missing the line-1 marker, historical v2, or another PR', async () => {
    const send = mockResponses(
      actor,
      [
        { ...posted, id: 10, user: { login: 'other' } },
        { ...posted, id: 11, user: { login: 'chatgpt-codex-connector[bot]' } },
        { ...posted, id: 12, user: null },
        { ...posted, id: 13, body: `Prefix\n${body}` },
        { ...posted, id: 14, body: `${reviewMarker} trailing\nNo issues found in 1 file.` },
        { ...posted, id: 15, body: `<!-- froussard:risk:v2 ${target.baseSha}...${target.headSha} -->\nOld` },
        { ...posted, id: 16, body: null },
        { ...posted, id: 17, issue_url: 'https://github.test/repos/proompteng/lab/issues/99' },
      ],
      pull,
      posted,
    )
    expect(await publishReview(github, command, target, report)).toBe(22)
    const [url, init] = send.mock.calls.at(-1) ?? []
    expect(url).toBe('https://github.test/repos/proompteng/lab/issues/17/comments')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ body })
  })

  it('recovers from a lost POST response without creating a second comment or issuing a redundant PATCH', async () => {
    const comments: Array<{ id: number; user: { login: string }; body: string; issue_url: string }> = []
    let posts = 0
    let patches = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input)
        const method = init?.method ?? 'GET'
        if (url.pathname === '/user') return Response.json(actor)
        if (url.pathname === '/repos/proompteng/lab/pulls/17') return Response.json(pull)
        if (url.pathname === '/repos/proompteng/lab/issues/17/comments' && method === 'GET')
          return Response.json(comments)
        if (url.pathname === '/repos/proompteng/lab/issues/17/comments' && method === 'POST') {
          posts++
          const parsed = parseBody(init)
          comments.push({ id: 501, user: actor, body: parsed.body, issue_url: issueUrl })
          throw new Error('socket closed after GitHub committed POST')
        }
        if (method === 'PATCH') patches++
        throw new Error(`Unexpected ${method} ${url.pathname}`)
      }),
    )

    await expect(publishReview(github, command, target, report)).rejects.toThrow('socket closed')
    expect(await publishReview(github, command, target, report)).toBe(501)
    expect(posts).toBe(1)
    expect(patches).toBe(0)
    expect(comments).toHaveLength(1)
  })

  it('finds its previous comment on later pages for both no-op and in-place PATCH updates', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      user: { login: 'human' },
      body: 'Unrelated',
      issue_url: issueUrl,
    }))
    const noopSend = mockResponses(actor, page1, [posted], pull)
    expect(await publishReview(github, command, target, report)).toBe(22)
    expect(noopSend.mock.calls[2]?.[0]).toContain('page=2')
    expect(noopSend.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)

    const nextTarget = { ...target, headSha: 'b'.repeat(40) }
    const nextBody = reviewBody(nextTarget, report)
    const updateSend = mockResponses(
      actor,
      page1,
      [posted],
      { ...pull, head: { sha: nextTarget.headSha } },
      { ...posted, body: nextBody },
    )
    expect(await publishReview(github, command, nextTarget, report)).toBe(22)
    expect(updateSend.mock.calls[2]?.[0]).toContain('page=2')
    const [patchUrl, patchInit] = updateSend.mock.calls.at(-1) ?? []
    expect(patchUrl).toBe('https://github.test/repos/proompteng/lab/issues/comments/22')
    expect(patchInit.method).toBe('PATCH')
  })

  it('recognizes the same comment with GitHub line endings without writing', async () => {
    const send = mockResponses(actor, [{ ...posted, body: body.replaceAll('\n', '\r\n') }], pull)
    expect(await publishReview(github, command, target, report)).toBe(22)
    expect(send.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it('rejects unconfirmed writes on stale body, wrong id, wrong actor, or wrong issue_url', async () => {
    const stale = { ...posted, body: reviewBody(target, { status: 'unavailable', reason: 'inference' }) }
    const sendStale = mockResponses(actor, [stale], pull, stale)
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')
    expect(sendStale.mock.calls.at(-1)?.[1].method).toBe('PATCH')

    mockResponses(actor, [stale], pull, { ...posted, id: 999 })
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')

    mockResponses(actor, [], pull, { ...posted, user: { login: 'other' } })
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')

    mockResponses(actor, [], pull, {
      ...posted,
      issue_url: 'https://github.test/repos/proompteng/lab/issues/99',
    })
    await expect(publishReview(github, command, target, report)).rejects.toThrow('did not confirm')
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

  it('skips a stale comparison before writing even when an existing bot comment is present', async () => {
    const existing = { ...posted, body: reviewBody({ ...target, headSha: 'b'.repeat(40) }, report) }
    const send = mockResponses(actor, [existing], { ...pull, base: { sha: 'd'.repeat(40) } })
    expect(await publishReview(github, command, target, report)).toBeNull()
    expect(send.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it('preserves pre-cutover open PR receipts without posting a second notice and migrates cleanly on the next push', async () => {
    vi.spyOn(restate.RestatePromise, 'all').mockImplementation(
      (items) => Promise.all(items) as unknown as restate.RestatePromise<never>,
    )
    const fixture = await startGithubFixture()
    try {
      const secret = 'test-webhook-secret'
      const signer = new Webhooks({ secret })
      const reviewer = makeRiskReviewer(
        {
          github: { token: 'test-token', ackReaction: '+1', apiBaseUrl: fixture.origin, userAgent: 'froussard-test' },
          webhookSecret: secret,
        },
        `${fixture.origin}/v1/chat/completions`,
      )
      const assess = (reviewer as unknown as { object: { assess: (ctx: unknown, input: unknown) => Promise<unknown> } })
        .object.assess
      const store = new Map<string, unknown>()
      // Seed a pre-cutover v2 receipt (with historical PR reviewId) for an already-reviewed open PR.
      store.set('receipt', {
        target: {
          headSha: fixture.state.head,
          baseSha: fixture.state.base,
          changedFiles: 1,
          additions: 1,
          deletions: 0,
        },
        policy: `v3:${flamingoModel}`,
        risk: 'high',
        filesWithoutText: 0,
        findings: 0,
        reviewId: 6318283576,
      })
      const ctx = {
        key: approvalObjectKey(command),
        get: async (name: string) => store.get(name) ?? null,
        set: (name: string, value: unknown) => {
          store.set(name, value)
        },
        clear: (name: string) => {
          store.delete(name)
        },
        run: async <T>(_name: string, fn: () => Promise<T>) => fn(),
      }
      const signed = async (deliveryId: string) => ({
        ...command,
        deliveryId,
        signature: await signer.sign(riskSignaturePayload({ ...command, deliveryId })),
      })

      // Unchanged open PR hits the existing Restate receipt: no Flamingo call, no second notice.
      expect(await assess(ctx, await signed('d-1'))).toMatchObject({
        status: 'reviewed',
        risk: 'high',
        reviewId: 6318283576,
      })
      expect(fixture.state.feedbackPosts).toBe(0)
      expect(fixture.state.feedbackEdits).toBe(0)
      expect(fixture.state.assessments).toEqual([])

      // Next push creates ONE v3 issue comment (never touching old reviewId) and persists commentId.
      fixture.state.head = 'b'.repeat(40)
      const second = await assess(ctx, await signed('d-2'))
      expect(second).toMatchObject({ status: 'reviewed', risk: 'high', findings: 0, commentId: 1001 })
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(0)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${'b'.repeat(40)} -->\nNo issues found in 1 file.`,
      ])

      // Following push edits that exact same issue comment in place.
      fixture.state.head = 'e'.repeat(40)
      const third = await assess(ctx, await signed('d-3'))
      expect(third).toMatchObject({ status: 'reviewed', risk: 'high', findings: 0, commentId: 1001 })
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(1)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${'e'.repeat(40)} -->\nNo issues found in 1 file.`,
      ])
      expect(fixture.errors).toEqual([])
    } finally {
      await fixture.stop()
    }
  })

  it('invalidates the prior receipt on cache miss across A -> B (incomplete or unacknowledged write) -> force-push A while keeping successful replays cached', async () => {
    vi.spyOn(restate.RestatePromise, 'all').mockImplementation(
      (items) => Promise.all(items) as unknown as restate.RestatePromise<never>,
    )
    const fixture = await startGithubFixture()
    try {
      const secret = 'test-webhook-secret'
      const signer = new Webhooks({ secret })
      const reviewer = makeRiskReviewer(
        {
          github: { token: 'test-token', ackReaction: '+1', apiBaseUrl: fixture.origin, userAgent: 'froussard-test' },
          webhookSecret: secret,
        },
        `${fixture.origin}/v1/chat/completions`,
      )
      const assess = (reviewer as unknown as { object: { assess: (ctx: unknown, input: unknown) => Promise<unknown> } })
        .object.assess
      const store = new Map<string, unknown>()
      const ctx = {
        key: approvalObjectKey(command),
        get: async (name: string) => store.get(name) ?? null,
        set: (name: string, value: unknown) => {
          store.set(name, value)
        },
        clear: (name: string) => {
          store.delete(name)
        },
        run: async <T>(_name: string, fn: () => Promise<T>) => fn(),
      }
      const signed = async (deliveryId: string) => ({
        ...command,
        deliveryId,
        signature: await signer.sign(riskSignaturePayload({ ...command, deliveryId })),
      })

      const headA = 'a'.repeat(40)
      const headB = 'b'.repeat(40)
      const validPatch = fixture.state.patch

      // 1. Successful A posts comment #1001 and caches receipt for A.
      fixture.state.head = headA
      expect(await assess(ctx, await signed('a-1'))).toMatchObject({
        status: 'reviewed',
        risk: 'high',
        findings: 0,
        commentId: 1001,
      })
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(0)
      expect(fixture.state.compareCount).toBe(1)
      expect(fixture.state.assessments).toHaveLength(2)

      // Ordinary successful replay on A hits cache with zero extra work.
      expect(await assess(ctx, await signed('a-replay'))).toMatchObject({
        status: 'reviewed',
        risk: 'high',
        findings: 0,
        commentId: 1001,
      })
      expect(fixture.state.compareCount).toBe(1)
      expect(fixture.state.assessments).toHaveLength(2)
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(0)

      // 2. Push B with comparison unavailable: prior receipt is invalidated before PATCH writes B incomplete.
      fixture.state.head = headB
      fixture.state.patch = ''
      expect(await assess(ctx, await signed('b-incomplete'))).toMatchObject({
        status: 'unavailable',
        reason: 'comparison',
        commentId: 1001,
      })
      expect(store.has('receipt')).toBe(false)
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(1)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${headB} -->\nReview incomplete. Full diff unavailable.`,
      ])

      // 3. Force push back to A: must NOT serve stale cached A while comment says B incomplete.
      fixture.state.head = headA
      fixture.state.patch = validPatch
      expect(await assess(ctx, await signed('a-restored'))).toMatchObject({
        status: 'reviewed',
        risk: 'high',
        findings: 0,
        commentId: 1001,
      })
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(2)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${headA} -->\nNo issues found in 1 file.`,
      ])
      expect(store.has('receipt')).toBe(true)

      // 4. Push B where PATCH mutates the single comment on GitHub but the write fails unacknowledged.
      fixture.state.head = headB
      fixture.state.afterFeedback = async () => {
        // Simulate an unacknowledged write: comment #1001 was already mutated on GitHub before returning an error.
        throw new Error('dropped response after PATCH')
      }
      await expect(assess(ctx, await signed('b-unack'))).rejects.toThrow('GitHub risk review HTTP 500')
      fixture.state.afterFeedback = async () => {}
      fixture.errors.length = 0
      expect(store.has('receipt')).toBe(false)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${headB} -->\nNo issues found in 1 file.`,
      ])

      // 5. Force push back to A after the unacknowledged write: receipt was cleared, so A repairs the comment.
      fixture.state.head = headA
      expect(await assess(ctx, await signed('a-after-unack'))).toMatchObject({
        status: 'reviewed',
        risk: 'high',
        findings: 0,
        commentId: 1001,
      })
      expect(fixture.state.feedbackPosts).toBe(1)
      expect(fixture.state.feedbackEdits).toBe(4)
      expect(fixture.state.feedback).toEqual([
        `${reviewMarker}\n<!-- froussard:risk:revision ${fixture.state.base}...${headA} -->\nNo issues found in 1 file.`,
      ])
      expect(fixture.errors).toEqual([])
    } finally {
      await fixture.stop()
    }
  })
})
