import { expect, test } from 'bun:test'
import { diffAnchor, githubPullUrl, parsePullRequest, parseReviewLink, reviewKey } from '@/lib/tengri/review-target'
import { reviewReads, reviewEndpoint, reviewResponseLimit, type ReviewPart } from '@/lib/tengri/review-api'
import { publicReview } from '@/lib/tengri/public-review'
import { workspaceDestination } from '../workspace-tools-model'
import { checkState, cleanMarkdown, discussion, reviewers, reviewPrompt, threads, timeline, type Entry } from './model'
import { contextRows, deferredPatches, parsePatch, unified } from './patch'
import { feedbackCall, type Overview } from './client'
import { baseSha, headSha, fixture, pr } from './sample.fixture'

test('PR destinations stay in Tengri while normal links and local apps keep their existing behavior', () => {
  for (const link of [
    'Studio/Sunrise#42',
    'github.com/studio/sunrise/pull/42',
    'https://github.com/STUDIO/sunrise/pull/42/?x=1',
    'https://github.com/studio/sunrise/pull/42#not-a-thread',
  ]) {
    expect(parsePullRequest(link)).toEqual(pr)
    expect(workspaceDestination(link)).toEqual({ kind: 'review', pr })
  }
  for (const link of [
    'studio/..#42',
    'studio/.#42',
    '-x/repo#1',
    'a/b#0',
    'a/b#01',
    'a/b#1?foo',
    'a/x\\q#42',
    'a/b#42\nfoo',
    'https://git.example/studio/sunrise/pull/42',
    'https://github.com/studio/sunrise/issues/42',
    'http://github.com/studio/sunrise/pull/42',
    'github.com/a/b/pull/1/not-a-tab',
    'https://user@github.com/studio/sunrise/pull/42',
    'https://github.com/%2E%2E/x/pull/42',
  ]) {
    expect(parsePullRequest(link)).toBeNull()
  }
  expect(workspaceDestination('5173/cat')).toMatchObject({ kind: 'app' })
  expect(workspaceDestination('https://github.com/studio/sunrise')).toMatchObject({ kind: 'browser' })
  expect(githubPullUrl(pr)).toBe('https://github.com/studio/sunrise/pull/42')
})

test('deep links keep tab identity and jump to changes, checks and discussion lines', async () => {
  const url = githubPullUrl(pr)
  const hash = await diffAnchor('src/view.ts')
  expect(parseReviewLink(url + '/files#diff-' + hash + 'L42')).toEqual({
    ...pr,
    jump: { kind: 'diff', hash, side: 'LEFT', line: 42 },
  })
  expect(parseReviewLink(url + '/files')).toEqual({ ...pr, jump: { kind: 'diff' } })
  expect(parseReviewLink(url + '/checks')).toEqual({ ...pr, jump: { kind: 'checks' } })
  expect(parseReviewLink(url + '#discussion_r201')).toEqual({ ...pr, jump: { kind: 'thread', id: 201 } })
  expect(parseReviewLink(url + '#issuecomment-31')).toEqual({ ...pr, jump: { kind: 'comment', id: 31 } })
  expect(parseReviewLink(url + '#pullrequestreview-31')).toEqual({ ...pr, jump: { kind: 'review', id: 31 } })
  expect(parseReviewLink(url + '#issuecomment-3foo')).toEqual(pr)
})

test('review requests only allow bounded, independent reads for a single PR', () => {
  const pull = { pr: reviewKey(pr), part: 'pull' }
  const labels = { ...pull, part: 'labels' }
  expect(reviewReads.parse([pull, { ...labels, page: 2 }])).toHaveLength(2)
  for (const bad of [
    [],
    [pull, pull],
    [pull, { ...labels, pr: 'studio/sunrise#17' }],
    [pull, { ...pull, part: 'files' }],
    [{ ...pull, part: 'blob' }],
    [{ ...pull, sha: headSha }],
    [{ ...labels, page: 0 }],
    [{ ...labels, page: 31 }],
    [{ ...pull, part: 'submit' }],
    [{ ...pull, method: 'POST' }],
    [{ ...pull, url: 'https://example.com' }],
    [{ ...pull, part: 'checks', sha: 'main' }],
  ]) {
    expect(reviewReads.safeParse(bad).success).toBe(false)
  }
})

test('only schema-selected GitHub data and fixed anonymous GETs cross the public review boundary', async () => {
  const [request] = reviewReads.parse([{ pr: reviewKey(pr), part: 'pull' }])
  const { pull } = fixture()
  const result = await publicReview(request, new AbortController().signal, async (url, init) => {
    expect(url).toBe('https://api.github.com/repos/studio/sunrise/pulls/42')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).has('Authorization')).toBe(false)
    expect(new Headers(init.headers).has('Cookie')).toBe(false)
    return Response.json({ ...pull, unused: 'redact', head: { ...pull.head, repositoryMetadata: {} } })
  })
  expect(result).toEqual({ data: pull })
  for (const [status, reason] of [
    [404, 'not found'],
    [429, 'limited'],
  ] as const) {
    const denied = await publicReview(
      request,
      AbortSignal.timeout(1000),
      async () => new Response('upstream text', { status }),
    )
    expect('error' in denied && denied.error).toContain(reason)
    expect(JSON.stringify(denied)).not.toContain('upstream text')
  }
  const oversize = await publicReview(
    request,
    AbortSignal.timeout(1000),
    async () => new Response(' '.repeat(reviewResponseLimit + 1)),
  )
  expect('error' in oversize && oversize.error).toContain('too large')
})

test('public and CLI read resources include exact file revisions and bounded page numbers', () => {
  const parts = Object.keys(fixture()) as ReviewPart[]
  for (const part of parts) {
    const endpoint = reviewEndpoint({ pr, part, page: 3, sha: baseSha })
    expect(endpoint).toStartWith('repos/studio/sunrise/')
    if (['checks', 'statuses', 'blob'].includes(part)) expect(endpoint).toContain(baseSha)
    if (!['pull', 'issue', 'blob'].includes(part)) expect(endpoint).toEndWith('per_page=100&page=3')
  }
})

test('aligns replacements by similarity, keeps deletions before additions in unified view and accounts for skipped lines', () => {
  const file = {
    ...fixture().files[0],
    patch:
      '@@ -9,3 +9,5 @@\n // before\n-const size = 1\n+const title = "Large"\n+const count = 3\n+const size = 2\n // after\n@@ -71 +73 @@\n-end()\n+finish()',
    deletions: 2,
    additions: 4,
  }
  const { hunks, incomplete, trailing } = parsePatch(file)
  expect(incomplete).toBe(false)
  expect(hunks[0].gap).toMatchObject({ left: 1, right: 1, count: 8 })
  expect(hunks[0].rows.map((row) => [row.left?.number, row.right?.number])).toEqual([
    [9, 9],
    [undefined, 10],
    [undefined, 11],
    [10, 12],
    [11, 13],
  ])
  expect(hunks[0].rows[3].right?.changed).toEqual([13, 14])
  expect(hunks[1].gap).toMatchObject({ left: 12, right: 14, count: 59 })
  expect(trailing).toMatchObject({ left: 72, right: 74 })
  const flat = unified(hunks[0].rows)
  expect(flat.map((r) => r.left?.text ?? r.right?.text)).toEqual([
    '// before',
    'const size = 1',
    'const title = "Large"',
    'const count = 3',
    'const size = 2',
    '// after',
  ])
  const expanded = contextRows(
    hunks[1].gap!,
    Array.from({ length: 80 }, (_, i) => 'row ' + (i + 1)),
    58,
    59,
  )
  expect(expanded[0]).toMatchObject({ left: { number: 70 }, right: { number: 72, text: 'row 72' } })
  expect(() => contextRows(hunks[1].gap!, [], 0, 1)).toThrow('context')
})

test('tracks additions, removals, partial patches, binary content and end-of-file markers', () => {
  const [file, added] = fixture().files
  const result = parsePatch(added)
  expect(result.incomplete).toBe(false)
  expect(result.trailing).toBeUndefined()
  expect(result.hunks[0].rows[0].right?.number).toBe(1)
  const removed = parsePatch({
    ...file,
    status: 'removed',
    patch: '@@ -1 +0,0 @@\n-end\n\\ No newline at end of file',
    additions: 0,
    deletions: 1,
  })
  expect(removed.incomplete).toBe(false)
  expect(removed.hunks[0].rows[0].left?.noNewline).toBe(true)
  expect(removed.trailing).toBeUndefined()
  expect(parsePatch({ ...file, patch: '@@ -1 +1 @@\n-left\n+right' }).incomplete).toBe(true)
  expect(parsePatch({ ...file, patch: '@@ -1 +1 @@\n ???' }).incomplete).toBe(true)
  expect(parsePatch({ ...file, patch: null }).hunks).toEqual([])
  expect(parsePatch({ ...file, patch: '+\n'.repeat(30_000) }).tooLarge).toBe(true)
})

function sampleOverview(): Overview {
  const { pull, timeline, issue, comments } = fixture()
  return { pull, activity: timeline, notes: comments, warnings: [], reactions: issue.reactions }
}
test('defers expensive patches across the whole pull request and leaves room for small changes', () => {
  const file = fixture().files[0]
  const patches = [801, 730, 730, 730, 2].map((length, i) => ({
    ...file,
    filename: String(i),
    patch: 'line\n'.repeat(length),
  }))
  expect([...deferredPatches(patches)]).toEqual(['0', '3'])
})

test('groups replies, review decisions, bot comments and merge actions without double-counting', () => {
  const model = sampleOverview()
  const { pull, activity, notes } = model
  pull.merged_at = '2026-01-10T10:00:00Z'
  pull.state = 'closed'
  activity.push(
    { event: 'merged', actor: pull.user, created_at: pull.merged_at },
    { event: 'closed', actor: pull.user, created_at: pull.merged_at },
  )
  const feed = timeline(model)
  expect(feed[0]).toMatchObject({ key: 'merged', person: pull.user })
  expect(feed.filter((e) => e.action === 'closed this pull request')).toHaveLength(0)
  expect(feed.filter(discussion).reduce((n, e: Entry) => n + 1 + (e.thread?.replies.length ?? 0), 0)).toBe(4)
  expect(threads([...notes].reverse())).toEqual([{ note: notes[0], replies: [notes[1]] }])
  expect(reviewers(model).map((r) => [r.user.login, r.decision, r.comments])).toEqual([
    ['teammate', 'Approved', 1],
    ['review-agent[bot]', 'Commented', 1],
  ])
  activity.push({ event: 'review_dismissed', dismissed_review: { review_id: 201 } })
  expect(reviewers(model)[0].decision).toBe('Dismissed')
  pull.requested_reviewers = [{ id: 101, login: 'teammate' }]
  expect(reviewers(model)[0].decision).toBe('Requested')
  expect(cleanMarkdown('<!-- private metadata -->\nvisible')).toBe('visible')
  expect(cleanMarkdown(' <!-- a --> \n<!-- b -->')).toBe('')
  const code = '~~~html\n<!-- example -->\n~~~'
  expect(cleanMarkdown('<!-- metadata -->\n' + code)).toBe(code)
  expect(checkState({ key: '1', name: 'Test', state: 'skipped' })).toBe('passed')
  expect(checkState({ key: '1', name: 'Test', state: 'timed_out' })).toBe('failed')
  expect(checkState({ key: '1', name: 'Test', state: 'queued' })).toBe('pending')
})

test('keeps chat reviews private and sends explicit feedback to the right revision and endpoint', () => {
  const { pull } = fixture()
  const prompt = reviewPrompt(pr, pull, 'Check for missing tests.')
  expect(prompt).toContain(githubPullUrl(pr))
  expect(prompt).toContain(headSha)
  expect(prompt).toContain('Check for missing tests.')
  expect(prompt).toContain('Do not post')
  expect(feedbackCall(pr, pull, { kind: 'inline', line: 7, side: 'LEFT', body: 'fix', path: 'view.ts' })).toMatchObject(
    {
      endpoint: 'repos/studio/sunrise/pulls/42/comments',
      revision: { sha: headSha },
      body: { commit_id: headSha, line: 7, side: 'LEFT' },
    },
  )
  expect(feedbackCall(pr, pull, { kind: 'reply', id: 123, body: 'done' }).endpoint).toBe(
    'repos/studio/sunrise/pulls/42/comments/123/replies',
  )
  expect(feedbackCall(pr, pull, { kind: 'reaction', target: 'comment', id: 4, reaction: 'heart' }).endpoint).toBe(
    'repos/studio/sunrise/issues/comments/4/reactions',
  )
  expect(feedbackCall(pr, pull, { kind: 'label', label: 'needs a test', remove: true })).toEqual({
    method: 'DELETE',
    endpoint: 'repos/studio/sunrise/issues/42/labels/needs%20a%20test',
  })
  expect(() => feedbackCall(pr, pull, { kind: 'review', decision: 'REQUEST_CHANGES', body: ' ' })).toThrow('comment')
  expect(() =>
    feedbackCall(pr, { ...pull, state: 'closed' }, { kind: 'review', decision: 'APPROVE', body: '' }),
  ).toThrow('closed')
})
