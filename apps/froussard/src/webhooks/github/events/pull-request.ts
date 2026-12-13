import { Schema } from 'effect'
import { riskRepository } from '@/approvals/contracts'
import { deriveRepositoryFullName, type GithubRepository } from '@/github-payload'
import type { WebhookConfig } from '../../types'
import { shouldHandlePullRequestAction } from '../helpers'
import type { WorkflowExecutionContext } from '../workflow'

interface PullRequestBaseParams {
  parsedPayload: unknown
  headers: Record<string, string>
  config: WebhookConfig
  executionContext: WorkflowExecutionContext
  deliveryId: string
  actionValue?: string | null
  senderLogin?: string
  skipActionCheck?: boolean
}

export const handlePullRequestEvent = async (params: PullRequestBaseParams): Promise<void> => {
  const { parsedPayload, executionContext, actionValue, skipActionCheck } = params

  if (!skipActionCheck && !shouldHandlePullRequestAction(actionValue)) {
    return
  }

  const pullRequestPayload = (parsedPayload as { pull_request?: unknown }).pull_request
  if (!pullRequestPayload || typeof pullRequestPayload !== 'object') {
    return
  }

  let repositoryFullNameCandidate = deriveRepositoryFullName(
    (parsedPayload as { repository?: GithubRepository | null | undefined }).repository,
    undefined,
  )

  if (!repositoryFullNameCandidate) {
    const baseValue = (pullRequestPayload as { base?: unknown }).base
    if (baseValue && typeof baseValue === 'object') {
      const baseRepo = (baseValue as { repo?: unknown }).repo
      if (baseRepo && typeof baseRepo === 'object') {
        const fullNameValue = (baseRepo as { full_name?: unknown }).full_name
        if (typeof fullNameValue === 'string' && fullNameValue.length > 0) {
          repositoryFullNameCandidate = fullNameValue
        }
      }
    }
  }

  const repoFullName = repositoryFullNameCandidate
  const pullNumber = (pullRequestPayload as { number?: unknown }).number
  if (!repoFullName || typeof pullNumber !== 'number') {
    return
  }

  const target = { repositoryFullName: repoFullName, pullNumber }
  const deliveries = [executionContext.enqueueApproval(target)]
  if (
    !skipActionCheck &&
    repoFullName.toLowerCase() === riskRepository &&
    ['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited', 'review_requested'].includes(actionValue ?? '')
  )
    deliveries.push(executionContext.enqueueRiskReview(target))
  const results = await Promise.allSettled(deliveries)
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

const PASSING_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])

const PullRequestRefSchema = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  base: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        repo: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              url: Schema.optional(Schema.NullOr(Schema.String)),
              full_name: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
})

const ReviewMetaSchema = Schema.Struct({
  state: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.optional(Schema.NullOr(Schema.String)) }))),
})

const ReadinessEventSchema = Schema.Struct({
  repository: Schema.Struct({ full_name: Schema.String }),
  issue: Schema.optional(Schema.Struct({ number: Schema.Number, pull_request: Schema.optional(Schema.Unknown) })),
  pull_request: Schema.optional(Schema.Struct({ number: Schema.Number })),
  comment: Schema.optional(Schema.Struct({ user: Schema.Struct({ login: Schema.String }) })),
  review: Schema.optional(Schema.Unknown),
  check_run: Schema.optional(
    Schema.Struct({
      head_sha: Schema.String,
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      pull_requests: Schema.optional(Schema.Unknown),
      check_suite: Schema.optional(Schema.NullOr(Schema.Struct({ pull_requests: Schema.optional(Schema.Unknown) }))),
    }),
  ),
  check_suite: Schema.optional(
    Schema.Struct({
      head_sha: Schema.String,
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      pull_requests: Schema.optional(Schema.Unknown),
    }),
  ),
  sha: Schema.optional(Schema.String),
  state: Schema.optional(Schema.NullOr(Schema.String)),
})

const matchesRepository = (ref: typeof PullRequestRefSchema.Type, repositoryFullName: string): boolean => {
  const expected = repositoryFullName.toLowerCase()
  const baseFullName = ref.base?.repo?.full_name
  if (typeof baseFullName === 'string' && baseFullName.length > 0) {
    return baseFullName.toLowerCase() === expected
  }
  const baseUrl = ref.base?.repo?.url
  if (typeof baseUrl === 'string' && baseUrl.length > 0) {
    try {
      return new URL(baseUrl).pathname.replace(/\/+$/, '').toLowerCase().endsWith(`/repos/${expected}`)
    } catch {
      return false
    }
  }
  if (typeof ref.url === 'string' && ref.url.length > 0) {
    try {
      return new URL(ref.url).pathname
        .replace(/\/+$/, '')
        .toLowerCase()
        .endsWith(`/repos/${expected}/pulls/${ref.number}`)
    } catch {
      return false
    }
  }
  return true
}

const extractPayloadPullNumbers = (raw: unknown, repositoryFullName: string): number[] | null => {
  const decoded = Schema.decodeUnknownResult(Schema.Array(PullRequestRefSchema))(raw)
  if (decoded._tag === 'Failure' || decoded.success.length === 0) return null
  if (!decoded.success.every((ref) => matchesRepository(ref, repositoryFullName))) return null
  return decoded.success.map((ref) => ref.number)
}

const isSelfApprovedReview = (rawReview: unknown): boolean => {
  const decoded = Schema.decodeUnknownResult(ReviewMetaSchema)(rawReview)
  if (decoded._tag === 'Failure') return false
  return (
    decoded.success.user?.login?.toLowerCase() === 'tuslagch' && decoded.success.state?.toLowerCase() === 'approved'
  )
}

export const handleReadinessEvent = async (params: PullRequestBaseParams & { eventName: string }): Promise<void> => {
  const { eventName, actionValue } = params
  const isCheck = (eventName === 'check_run' || eventName === 'check_suite') && actionValue === 'completed'
  const isStatus = eventName === 'status'
  const isComment = eventName === 'issue_comment' && (actionValue === 'created' || actionValue === 'edited')
  const isReview = eventName === 'pull_request_review' && ['submitted', 'dismissed'].includes(actionValue ?? '')
  const isThread = eventName === 'pull_request_review_thread' && actionValue === 'resolved'
  if (!isCheck && !isStatus && !isComment && !isReview && !isThread) return
  const decoded = Schema.decodeUnknownResult(ReadinessEventSchema)(params.parsedPayload)
  if (decoded._tag === 'Failure') return
  const payload = decoded.success
  if (
    isComment &&
    (payload.issue?.pull_request === undefined || payload.comment?.user.login !== 'chatgpt-codex-connector[bot]')
  )
    return
  if (isReview && actionValue === 'submitted' && isSelfApprovedReview(payload.review)) return
  if (eventName === 'check_run') {
    const conclusion = payload.check_run?.conclusion
    if (conclusion !== undefined && (conclusion === null || !PASSING_CHECK_CONCLUSIONS.has(conclusion))) return
  }
  if (eventName === 'check_suite') {
    const conclusion = payload.check_suite?.conclusion
    if (conclusion !== undefined && (conclusion === null || !PASSING_CHECK_CONCLUSIONS.has(conclusion))) return
  }
  if (isStatus && payload.state !== undefined && payload.state !== 'success') return
  let pullNumbers: readonly number[]
  if (isCheck || isStatus) {
    const payloadPullNumbers = isCheck
      ? (extractPayloadPullNumbers(payload.check_run?.pull_requests, payload.repository.full_name) ??
        extractPayloadPullNumbers(payload.check_run?.check_suite?.pull_requests, payload.repository.full_name) ??
        extractPayloadPullNumbers(payload.check_suite?.pull_requests, payload.repository.full_name))
      : null
    if (payloadPullNumbers !== null) {
      pullNumbers = payloadPullNumbers
    } else {
      const headSha = payload.check_run?.head_sha ?? payload.check_suite?.head_sha ?? payload.sha
      if (!headSha) return
      const result = await params.executionContext.runGithub(() =>
        params.executionContext.githubService.listCommitPullRequests({
          repositoryFullName: payload.repository.full_name,
          headSha,
          token: params.config.github.token,
          apiBaseUrl: params.config.github.apiBaseUrl,
          userAgent: params.config.github.userAgent,
        }),
      )
      if (!result.ok) throw new Error(`Could not resolve pull requests for completed checks: ${result.reason}`)
      pullNumbers = result.pullNumbers
    }
  } else {
    const number = isComment ? payload.issue?.number : payload.pull_request?.number
    pullNumbers = number === undefined ? [] : [number]
  }
  for (const number of new Set(pullNumbers)) {
    await handlePullRequestEvent({
      ...params,
      skipActionCheck: true,
      parsedPayload: { repository: payload.repository, pull_request: { number } },
    })
  }
}
