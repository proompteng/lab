import { Schema } from 'effect'
import type { AppConfig } from '@/config'
import { trimTrailingSlash } from '@/services/github/common'
import type { ApprovalCommand } from './contracts'
import { reviewPlan, sameTarget, type ReviewTarget } from './risk-policy'
import { reviewBody, reviewMarker, type RiskReport } from './risk-report'

type GitHub = AppConfig['github']

const request = async (
  github: GitHub,
  path: string,
  write?: { method: 'POST' | 'PATCH'; data: unknown },
): Promise<unknown> => {
  if (!github.token?.trim()) throw new Error('Missing risk review credential')
  const response = await fetch(`${trimTrailingSlash(github.apiBaseUrl)}${path}`, {
    method: write?.method ?? 'GET',
    body: write ? JSON.stringify(write.data) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': github.userAgent,
      Authorization: `Bearer ${github.token}`,
    },
  })
  if (!response.ok) throw new Error(`GitHub risk review HTTP ${response.status}`)
  return response.json().catch(() => {
    throw new Error('Invalid GitHub risk response')
  })
}

const Identity = Schema.Struct({ login: Schema.String })
const ref = Schema.Struct({ sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)) })
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Pull = Schema.Struct({
  number: Schema.Int,
  user: Identity,
  draft: Schema.Boolean,
  merged: Schema.Boolean,
  state: Schema.String,
  head: ref,
  base: ref,
  changed_files: count,
  additions: count,
  deletions: count,
})

const pullPath = (command: ApprovalCommand) => `/repos/${command.repositoryFullName}/pulls/${command.pullNumber}`
const issuePath = (command: ApprovalCommand) => `/repos/${command.repositoryFullName}/issues/${command.pullNumber}`
const commentPath = (command: ApprovalCommand, id: number) =>
  `/repos/${command.repositoryFullName}/issues/comments/${id}`

export const readTarget = async (github: GitHub, command: ApprovalCommand): Promise<ReviewTarget | null> => {
  const result = Schema.decodeUnknownResult(Pull)(await request(github, pullPath(command)))
  if (result._tag === 'Failure') throw new Error('Invalid risk review target')
  const pull = result.success
  if (
    pull.number !== command.pullNumber ||
    pull.draft ||
    pull.merged ||
    pull.state !== 'open' ||
    pull.user.login.toLowerCase() === 'tuslagch'
  )
    return null
  return {
    headSha: pull.head.sha,
    baseSha: pull.base.sha,
    changedFiles: pull.changed_files,
    additions: pull.additions,
    deletions: pull.deletions,
  }
}

export const readPlan = async (github: GitHub, command: ApprovalCommand, target: ReviewTarget) => {
  const comparison = await request(
    github,
    `/repos/${command.repositoryFullName}/compare/${target.baseSha}...${target.headSha}?per_page=1`,
  )
  return reviewPlan(target, comparison)
}

const Comment = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  user: Schema.NullOr(Identity),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  issue_url: Schema.optional(Schema.NullOr(Schema.String)),
})

const normalizeBody = (body: string) => body.replaceAll('\r\n', '\n')
const hasReviewMarker = (body: string | null | undefined) => {
  if (typeof body !== 'string') return false
  const normalized = normalizeBody(body)
  return normalized === reviewMarker || normalized.startsWith(`${reviewMarker}\n`)
}

export const publishReview = async (
  github: GitHub,
  command: ApprovalCommand,
  target: ReviewTarget,
  report: RiskReport,
) => {
  const identity = Schema.decodeUnknownResult(Identity)(await request(github, '/user'))
  if (identity._tag === 'Failure' || identity.success.login.toLowerCase() !== 'tuslagch')
    throw new Error('Unexpected risk reviewer identity')
  const commentsPath = `${issuePath(command)}/comments`
  const expectedIssuePathname =
    `${trimTrailingSlash(new URL(github.apiBaseUrl).pathname)}${issuePath(command)}`.toLowerCase()
  const matchesIssue = (row: typeof Comment.Type) => {
    if (row.issue_url === undefined || row.issue_url === null) return true
    try {
      return new URL(row.issue_url).pathname.toLowerCase() === expectedIssuePathname
    } catch {
      return false
    }
  }
  const matches = (row: typeof Comment.Type) =>
    row.user?.login.toLowerCase() === 'tuslagch' && hasReviewMarker(row.body) && matchesIssue(row)
  let previous: typeof Comment.Type | undefined
  for (let page = 1; ; page++) {
    const rows = Schema.decodeUnknownResult(Schema.Array(Comment))(
      await request(github, `${commentsPath}?per_page=100&page=${page}`),
    )
    if (rows._tag === 'Failure') throw new Error('Invalid GitHub comment list')
    previous = rows.success.find(matches)
    if (previous || rows.success.length < 100) break
  }
  const body = reviewBody(target, report)
  const current = await readTarget(github, command)
  if (!current || !sameTarget(current, target)) return null
  const sameBody = (row: typeof Comment.Type) => typeof row.body === 'string' && normalizeBody(row.body) === body
  if (previous && sameBody(previous)) return previous.id
  const response = previous
    ? await request(github, commentPath(command, previous.id), { method: 'PATCH', data: { body } })
    : await request(github, commentsPath, { method: 'POST', data: { body } })
  const written = Schema.decodeUnknownResult(Comment)(response)
  if (
    written._tag === 'Failure' ||
    !matches(written.success) ||
    !sameBody(written.success) ||
    (previous && previous.id !== written.success.id)
  )
    throw new Error('GitHub did not confirm the advisory comment')
  return written.success.id
}
