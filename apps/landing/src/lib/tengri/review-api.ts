import { z } from 'zod'
import { parsePullRequest, type PullRequest } from './review-target'

export const reviewResponseLimit = 4 * 1024 * 1024
export const pageSize = 100
const oid = z.string().regex(/^[0-9a-f]{40}$/)
const count = z.number().int().nonnegative()
const id = count.positive()
const text = z.string().nullish()
const user = z.object({ login: z.string(), id, type: z.string().optional(), avatar_url: text })
const label = z.object({ name: z.string(), color: z.string().regex(/^[\da-f]{6}$/i) })
export const reactions = ['+1', '-1', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes'] as const
const reactionCounts = z.object({
  '+1': count.optional(),
  '-1': count.optional(),
  laugh: count.optional(),
  hooray: count.optional(),
  confused: count.optional(),
  heart: count.optional(),
  rocket: count.optional(),
  eyes: count.optional(),
})
const branch = z.object({ ref: z.string(), sha: oid, repo: z.object({ full_name: z.string() }).nullish() })
const named = z.object({ name: text, date: text })

const pull = z.object({
  id,
  number: id,
  title: z.string(),
  body: text,
  state: z.enum(['open', 'closed']),
  draft: z.boolean().optional(),
  merged_at: text,
  merged_by: user.nullish(),
  mergeable: z.boolean().nullish(),
  user: user.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  head: branch,
  base: branch,
  additions: count,
  deletions: count,
  changed_files: count,
  labels: z.array(label),
  requested_reviewers: z.array(user).default([]),
  requested_teams: z.array(z.object({ name: z.string() })).default([]),
})
const activity = z.object({
  event: z.string(),
  id: id.optional(),
  created_at: text,
  submitted_at: text,
  actor: user.nullish(),
  user: user.nullish(),
  body: text,
  state: text,
  reactions: reactionCounts.nullish(),
  message: text,
  author: named.nullish(),
  sha: text,
  commit_id: text,
  label: z.object({ name: z.string() }).nullish(),
  requested_reviewer: user.nullish(),
  review_requester: user.nullish(),
  review_id: id.nullish(),
  dismissed_review: z.object({ review_id: id }).nullish(),
})
const file = z.object({
  filename: z.string(),
  previous_filename: text,
  status: z.string(),
  sha: oid.nullish(),
  patch: text,
  additions: count,
  deletions: count,
})
const note = z.object({
  id,
  user: user.nullable(),
  path: z.string(),
  line: id.nullish(),
  original_line: id.nullish(),
  side: z.enum(['LEFT', 'RIGHT']).nullish(),
  body: z.string(),
  created_at: z.string(),
  in_reply_to_id: id.nullish(),
  commit_id: oid,
  pull_request_review_id: id.nullish(),
  reactions: reactionCounts.nullish(),
  diff_hunk: text,
})
const check = z.object({
  id,
  name: z.string(),
  status: z.string(),
  conclusion: text,
  html_url: text,
  details_url: text,
})
const status = z.object({ id, context: z.string(), state: z.string(), target_url: text })
export const reviewResponses = {
  pull,
  timeline: z.array(activity),
  files: z.array(file),
  comments: z.array(note),
  checks: z.object({ total_count: count, check_runs: z.array(check) }),
  statuses: z.object({ total_count: count, statuses: z.array(status) }),
  issue: z.object({ reactions: reactionCounts.nullish() }),
  labels: z.array(label),
  blob: z.object({ sha: oid, content: z.string(), encoding: z.literal('base64'), size: count }),
  stack: z.array(z.object({ number: id, title: z.string(), head: branch, base: branch })),
}
export type PullDetails = z.infer<typeof pull>
export type GitUser = z.infer<typeof user>
export type Activity = z.infer<typeof activity>
export type ReviewComment = z.infer<typeof note>
export type ReviewFile = z.infer<typeof file>
export type ReactionCounts = z.infer<typeof reactionCounts>
export type Reaction = (typeof reactions)[number]
export type ReviewPart = keyof typeof reviewResponses
export type ReviewData<K extends ReviewPart> = z.infer<(typeof reviewResponses)[K]>

const ref = z
  .string()
  .max(160)
  .transform((s, ctx) => {
    const pr = parsePullRequest(s)
    if (pr) return pr
    ctx.addIssue({ code: 'custom', message: 'Invalid pull request' })
    return z.NEVER
  })
export const reviewRead = z
  .strictObject({
    pr: ref,
    part: z.enum(['pull', 'timeline', 'files', 'comments', 'checks', 'statuses', 'issue', 'labels', 'blob', 'stack']),
    page: z.number().int().min(1).max(30).optional(),
    sha: oid.optional(),
  })
  .refine((r) => Boolean(r.sha) === ['blob', 'checks', 'statuses'].includes(r.part))

export const reviewReads = z
  .array(reviewRead)
  .min(1)
  .max(4)
  .refine(
    (queries) =>
      queries.length === 1 ||
      (new Set(queries.map((q) => q.part)).size === queries.length &&
        queries.every(
          (q) =>
            q.part !== 'blob' &&
            q.part !== 'files' &&
            q.pr.owner === queries[0].pr.owner &&
            q.pr.repo === queries[0].pr.repo &&
            q.pr.number === queries[0].pr.number,
        )),
  )

// Both transports use this closed set of GitHub REST resources. No request
// supplies an origin, raw endpoint, arbitrary ref, headers or query string.
export function reviewEndpoint({
  pr,
  part,
  page = 1,
  sha,
}: {
  pr: PullRequest
  part: ReviewPart
  page?: number
  sha?: string
}) {
  const root = `repos/${pr.owner}/${pr.repo}`
  const pull = `${root}/pulls/${pr.number}`
  const issue = `${root}/issues/${pr.number}`
  const query = `per_page=${pageSize}&page=${page}`
  return {
    pull,
    issue,
    files: `${pull}/files?${query}`,
    comments: `${pull}/comments?${query}`,
    timeline: `${issue}/timeline?${query}`,
    labels: `${root}/labels?${query}`,
    checks: `${root}/commits/${sha}/check-runs?${query}`,
    statuses: `${root}/commits/${sha}/status?${query}`,
    blob: `${root}/git/blobs/${sha}`,
    stack: `${root}/pulls?state=open&sort=updated&${query}`,
  }[part]
}

export function parseReviewData<K extends ReviewPart>(part: K, raw: unknown): ReviewData<K> {
  const item = reviewResponses[part].safeParse(raw)
  if (!item.success) throw new Error('GitHub returned incomplete review data. Refresh this pull request.')
  return item.data as ReviewData<K>
}
