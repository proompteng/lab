import { Effect, Schema } from 'effect'
import type { AppConfig } from '@/config'
import { trimTrailingSlash } from '@/services/github/common'
import { createIssueComment } from '@/services/github/issues'
import { fetchPullRequest } from '@/services/github/pull-requests'
import type { ApprovalCommand } from './contracts'
import type { RiskFinding } from './flamingo'
import { reviewPlan, sameTarget, type ReviewTarget } from './risk-policy'

type GitHub = AppConfig['github']

const get = async (github: GitHub, path: string): Promise<unknown> => {
  const response = await fetch(`${trimTrailingSlash(github.apiBaseUrl)}${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': github.userAgent,
      Authorization: `Bearer ${github.token}`,
    },
  })
  if (!response.ok) throw new Error(`GitHub risk review HTTP ${response.status}`)
  return response.json().catch(() => {
    throw new Error('Invalid GitHub risk response')
  })
}

export const readTarget = async (github: GitHub, command: ApprovalCommand): Promise<ReviewTarget | null> => {
  const result = await Effect.runPromise(fetchPullRequest({ ...command, ...github }))
  if (!result.ok) throw new Error(`Risk review PR read failed: ${result.reason}`)
  const pull = result.pullRequest
  if (
    pull.number !== command.pullNumber ||
    pull.draft ||
    pull.merged ||
    pull.state !== 'open' ||
    pull.authorLogin?.toLowerCase() === 'tuslagch'
  )
    return null
  const { headSha, baseSha, changedFiles, additions, deletions } = pull
  if (![headSha, baseSha].every((sha) => /^[0-9a-f]{40}$/.test(sha))) return null
  return { headSha, baseSha, changedFiles, additions, deletions }
}

export const readPlan = async (github: GitHub, command: ApprovalCommand, target: ReviewTarget) => {
  const comparison = await get(
    github,
    `/repos/${command.repositoryFullName}/compare/${target.baseSha}...${target.headSha}?per_page=1`,
  )
  return reviewPlan(target, comparison)
}

const Identity = Schema.Struct({ login: Schema.String })
const Comments = Schema.Array(Schema.Struct({ user: Schema.NullOr(Identity), body: Schema.String }))
export const reportFindings = async (
  github: GitHub,
  command: ApprovalCommand,
  target: ReviewTarget,
  findings: readonly RiskFinding[],
) => {
  const marker = `<!-- froussard:risk:v1 ${target.baseSha}...${target.headSha} -->`
  const identity = Schema.decodeUnknownResult(Identity)(await get(github, '/user'))
  if (identity._tag === 'Failure' || identity.success.login.toLowerCase() !== 'tuslagch')
    throw new Error('Unexpected risk reporter identity')
  for (let page = 1; ; page++) {
    const comments = Schema.decodeUnknownResult(Comments)(
      await get(
        github,
        `/repos/${command.repositoryFullName}/issues/${command.pullNumber}/comments?per_page=100&page=${page}`,
      ),
    )
    if (comments._tag === 'Failure') throw new Error('Invalid risk report history')
    if (comments.success.some((c) => c.user?.login.toLowerCase() === 'tuslagch' && c.body.startsWith(marker)))
      return true
    if (comments.success.length < 100) break
  }
  const latest = await readTarget(github, command)
  if (!latest || !sameTarget(latest, target)) return false
  const bullets = findings.map((f) => {
    const path = f.path.replace(/[^a-zA-Z0-9_./-]/g, '_')
    return `- \`${path}:${f.line}\` — ${f.reviewer} flagged ${f.kind.replaceAll('-', ' ')}`
  })
  const body = [
    marker,
    `Internal risk review blocked approval for \`${target.headSha}\`.`,
    '',
    ...new Set(bullets),
    '',
    'Push a fix to run the checks again.',
  ].join('\n')
  const result = await Effect.runPromise(
    createIssueComment({
      ...github,
      repositoryFullName: command.repositoryFullName,
      issueNumber: command.pullNumber,
      body,
    }),
  )
  if (!result.ok) throw new Error(`Risk report failed: ${result.reason}`)
  return true
}
