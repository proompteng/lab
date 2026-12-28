import { z } from 'zod'
import {
  pageSize,
  parseReviewData,
  reviewEndpoint,
  type ReviewData,
  type ReviewPart,
  type PullDetails,
  type ReviewComment,
  type Reaction,
} from '@/lib/tengri/review-api'
import { parsePullRequest, reviewKey, type PullRequest } from '@/lib/tengri/review-target'
import type { GitHubCall, GitHubResult } from './cli-protocol'
import { workspaceGitHub, type ReviewAccount } from './workspace-github'

export type ReviewConnection = ReviewAccount & { login: string }
export type ReviewListItem = { pr: PullRequest; title: string; updated: string; state: string }
export type InboxFilter = 'requested' | 'team' | 'authored'
export type Feedback =
  | { kind: 'comment'; body: string }
  | { kind: 'review'; body: string; decision: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' }
  | { kind: 'inline'; body: string; path: string; line: number; side: 'LEFT' | 'RIGHT' }
  | { kind: 'reply'; body: string; id: number }
  | { kind: 'reaction'; reaction: Reaction; target: 'issue' | 'comment' | 'inline'; id?: number }
  | { kind: 'label'; label: string; remove: boolean }

function unwrap(result: GitHubResult) {
  if ('error' in result) throw new Error(result.error)
  return result.data
}
export async function connectWorkspace(account: ReviewAccount, signal: AbortSignal) {
  const profile = unwrap((await workspaceGitHub(account, [{ endpoint: 'user' }], signal))[0])
  const viewer = z.object({ id: z.number().int(), login: z.string().min(1) }).parse(profile)
  if (String(viewer.id) !== account.userId) throw new Error('Your GitHub CLI account changed. Connect again.')
  return { ...account, login: viewer.login }
}

const searchResults = z.object({
  total_count: z.number(),
  incomplete_results: z.boolean(),
  items: z.array(
    z.object({
      html_url: z.string(),
      title: z.string(),
      draft: z.boolean().optional(),
      updated_at: z.string(),
    }),
  ),
})
export async function searchReviews(account: ReviewConnection, filter: InboxFilter, page: number, signal: AbortSignal) {
  const qualifier = { requested: 'user-review-requested:', team: 'team-review-requested-user:', authored: 'author:' }[
    filter
  ]
  const query = 'is:pr is:open ' + qualifier + account.login
  const response = await workspaceGitHub(
    account,
    [{ endpoint: `search/issues?q=${encodeURIComponent(query)}&sort=updated&per_page=30&page=${page}` }],
    signal,
  )
  const data = searchResults.parse(unwrap(response[0]))
  return {
    items: data.items.map((item) => {
      const pr = parsePullRequest(item.html_url)
      if (!pr) throw new Error('GitHub returned an invalid pull request link.')
      return { pr, title: item.title, updated: item.updated_at, state: item.draft ? 'Draft' : 'Open' }
    }),
    more: page * 30 < Math.min(1000, data.total_count),
    incomplete: data.incomplete_results,
  }
}

type Read = { part: ReviewPart; sha?: string; page?: number }
type Batch = (requests: Read[], signal: AbortSignal) => Promise<GitHubResult[]>

function readBatch(pr: PullRequest, account?: ReviewConnection): Batch {
  return async (requests, signal) => {
    // A pane can be mounted and immediately abandoned (or remounted in dev).
    // Don’t consume GitHub requests for effects already cleaned up.
    await Promise.resolve()
    signal.throwIfAborted()
    if (account)
      return workspaceGitHub(
        account,
        requests.map((r) => ({ endpoint: reviewEndpoint({ pr, ...r }) })),
        signal,
      )
    const result = await fetch('/api/tengri/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(requests.map((r) => ({ ...r, pr: reviewKey(pr) }))),
      signal,
      cache: 'no-store',
    })
    if (!result.ok)
      throw new Error(
        result.status === 401 ? 'Sign in again to view reviews.' : 'Unable to reach GitHub through Tengri. Try again.',
      )
    const data: unknown = await result.json()
    if (
      !Array.isArray(data) ||
      data.length !== requests.length ||
      !data.every((x) => x && typeof x === 'object' && ('data' in x || typeof x.error === 'string'))
    )
      throw new Error('The GitHub response was incomplete.')
    return data as GitHubResult[]
  }
}

function pullDetails(pr: PullRequest, raw: GitHubResult) {
  const pull = parseReviewData('pull', unwrap(raw))
  if (pull.number !== pr.number || pull.base.repo?.full_name.toLowerCase() !== pr.owner + '/' + pr.repo)
    throw new Error('The repository or pull request changed. Check the link.')
  return pull
}
function sameRevision(before: PullDetails, after: PullDetails) {
  if (before.id !== after.id || before.head.sha !== after.head.sha || before.base.sha !== after.base.sha)
    throw new Error('The pull request changed. Refresh to load the latest diff.')
}

type Paged = 'files' | 'timeline' | 'comments' | 'labels' | 'stack'
async function pages<K extends Paged>(source: Batch, part: K, signal: AbortSignal, first?: GitHubResult) {
  const rows: ReviewData<K>[number][] = []
  let size = 0
  for (let page = 1; page <= 30; page++) {
    const value = first && page === 1 ? first : (await source([{ part, page }], signal))[0]
    const items = parseReviewData(part, unwrap(value))
    size += JSON.stringify(items).length
    if (size > 12 * 1024 * 1024) break
    rows.push(...items)
    if (items.length < pageSize || (page === 30 && part === 'files')) return rows
  }
  throw new Error('This list is too large to display in full. Open it on GitHub.')
}

export function reviewClient(pr: PullRequest, account?: ReviewConnection) {
  const source = readBatch(pr, account)
  return {
    async overview(signal: AbortSignal) {
      const [header, timeline, comments, issue] = await source(
        [{ part: 'pull' }, { part: 'timeline' }, { part: 'comments' }, { part: 'issue' }],
        signal,
      )
      const pull = pullDetails(pr, header)
      const warnings: string[] = []
      const activity: ReviewData<'timeline'> = await pages(source, 'timeline', signal, timeline).catch(
        (error: Error) => {
          warnings.push('Activity unavailable. ' + error.message)
          return []
        },
      )
      const notes: ReviewData<'comments'> = await pages(source, 'comments', signal, comments).catch((error: Error) => {
        warnings.push('Inline comments unavailable. ' + error.message)
        return []
      })
      if ('error' in issue) warnings.push('Reactions unavailable. ' + issue.error)
      return {
        pull,
        activity,
        notes,
        warnings,
        reactions: 'data' in issue ? parseReviewData('issue', issue.data).reactions : null,
      }
    },
    async checks(sha: string, signal: AbortSignal) {
      const all: Check[] = []
      let moreChecks = true,
        moreStatuses = true
      for (let page = 1; page <= 30; page++) {
        const requests: Read[] = []
        if (moreChecks) requests.push({ part: 'checks', sha, page })
        if (moreStatuses) requests.push({ part: 'statuses', sha, page })
        const responses = await source(requests, signal)
        if (moreChecks) {
          const runs = parseReviewData('checks', unwrap(responses[0]))
          all.push(
            ...runs.check_runs.map((r) => ({
              key: 'run' + r.id,
              name: r.name,
              state: r.conclusion ?? r.status,
              url: r.html_url ?? r.details_url,
            })),
          )
          moreChecks = runs.total_count > page * pageSize
        }
        if (moreStatuses) {
          const statuses = parseReviewData('statuses', unwrap(responses.at(-1)!))
          all.push(
            ...statuses.statuses.map((s) => ({
              key: 'status' + s.id,
              name: s.context,
              state: s.state,
              url: s.target_url,
            })),
          )
          moreStatuses = statuses.total_count > page * pageSize
        }
        if (!moreChecks && !moreStatuses) return all
      }
      throw new Error('Too many checks. See the full list on GitHub.')
    },
    async files(pull: PullDetails, signal: AbortSignal) {
      if (pull.changed_files > 3000)
        throw new Error('GitHub returns at most 3,000 changed files. Open the full diff on GitHub.')
      const files = await pages(source, 'files', signal)
      // Files come from a moving PR number. Confirm both revisions before
      // exposing any line actions or assigning viewed markers to this diff.
      if (!pull.merged_at) sameRevision(pull, pullDetails(pr, (await source([{ part: 'pull' }], signal))[0]))
      if (files.length !== pull.changed_files || new Set(files.map((f) => f.filename)).size !== files.length)
        throw new Error('GitHub returned an incomplete file list. Refresh this review.')
      return files
    },
    async context(sha: string, signal: AbortSignal) {
      const blob = parseReviewData('blob', unwrap((await source([{ part: 'blob', sha }], signal))[0]))
      if (blob.sha !== sha || blob.size > 2 * 1024 * 1024)
        throw new Error('This file cannot be expanded. Open the source on GitHub.')
      const bytes = Uint8Array.from(atob(blob.content), (c) => c.charCodeAt(0))
      if (bytes.length !== blob.size || bytes.includes(0)) throw new Error('The file is binary or incomplete.')
      return new TextDecoder('utf-8', { fatal: true })
        .decode(bytes)
        .replace(/\r?\n$/, '')
        .split(/\r?\n/)
    },
    async stack(pull: PullDetails, signal: AbortSignal) {
      const open = await pages(source, 'stack', signal)
      return open.filter(
        (s) =>
          s.number !== pr.number &&
          ((s.base.repo?.full_name === pull.head.repo?.full_name && s.base.ref === pull.head.ref) ||
            (s.head.repo?.full_name === pull.base.repo?.full_name && s.head.ref === pull.base.ref)),
      )
    },
    labels: (signal: AbortSignal) => pages(source, 'labels', signal),
    async submit(pull: PullDetails, feedback: Feedback, signal: AbortSignal) {
      if (!account) throw new Error('Connect workspace GitHub to post.')
      const call = feedbackCall(pr, pull, feedback)
      unwrap((await workspaceGitHub(account, [call], signal))[0])
    },
  }
}

export type ReviewClient = ReturnType<typeof reviewClient>
export type Overview = Awaited<ReturnType<ReviewClient['overview']>>
export type Check = { key: string; name: string; state: string; url?: string | null }
export type CommentThread = { note: ReviewComment; replies: ReviewComment[] }

export function feedbackCall(pr: PullRequest, pull: PullDetails, feedback: Feedback): GitHubCall {
  const root = `repos/${pr.owner}/${pr.repo}`
  const issue = `${root}/issues/${pr.number}`
  const endpoint = `${root}/pulls/${pr.number}`
  const revision = { endpoint, sha: pull.head.sha }
  if ('body' in feedback && !feedback.body.trim() && !(feedback.kind === 'review' && feedback.decision === 'APPROVE'))
    throw new Error('Write a comment first.')
  switch (feedback.kind) {
    case 'comment':
      return { method: 'POST', endpoint: issue + '/comments', body: { body: feedback.body } }
    case 'review':
      if (pull.state !== 'open') throw new Error('This pull request is closed.')
      if (feedback.decision !== 'COMMENT' && pull.draft) throw new Error('This pull request is still a draft.')
      return {
        method: 'POST',
        endpoint: endpoint + '/reviews',
        revision,
        body: { event: feedback.decision, body: feedback.body, commit_id: pull.head.sha },
      }
    case 'inline':
      if (pull.state !== 'open') throw new Error('This pull request is closed.')
      return {
        method: 'POST',
        endpoint: endpoint + '/comments',
        revision,
        body: {
          body: feedback.body,
          commit_id: pull.head.sha,
          path: feedback.path,
          line: feedback.line,
          side: feedback.side,
        },
      }
    case 'reply':
      return { method: 'POST', endpoint: `${endpoint}/comments/${feedback.id}/replies`, body: { body: feedback.body } }
    case 'reaction': {
      const target =
        feedback.target === 'issue'
          ? issue
          : `${root}/${feedback.target === 'inline' ? 'pulls' : 'issues'}/comments/${feedback.id}`
      return { method: 'POST', endpoint: target + '/reactions', body: { content: feedback.reaction } }
    }
    case 'label':
      return feedback.remove
        ? {
            method: 'DELETE',
            endpoint:
              issue +
              '/labels/' +
              encodeURIComponent(feedback.label).replace(
                /[!'()*~]/g,
                (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
              ),
          }
        : { method: 'POST', endpoint: issue + '/labels', body: { labels: [feedback.label] } }
  }
}
