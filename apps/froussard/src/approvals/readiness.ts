import type { Effect } from 'effect'
import type { AppConfig } from '@/config'
import { logger } from '@/logger'
import type { GithubServiceDefinition } from '@/services/github/service.types'
import { approvalBody, type ReadyApproval } from './contracts'
import { isRetryableGitHubFailure } from './failures'

export interface ApprovalReadinessOptions {
  repositoryFullName: string
  pullNumber: number
  deliveryId: string
  github: AppConfig['github']
  githubService: Pick<
    GithubServiceDefinition,
    'fetchPullRequest' | 'listPullRequestReviewThreads' | 'listPullRequestBlockingChecks' | 'issueHasReaction'
  >
  runGithub: <A>(factory: () => Effect.Effect<A>) => Promise<A>
}

export const readReadyApproval = async (options: ApprovalReadinessOptions): Promise<ReadyApproval | null> => {
  const { repositoryFullName: repoFullName, pullNumber, deliveryId, github, githubService, runGithub } = options
  const logReadFailure = (stage: string, result: { reason: string; status?: number }) => {
    logger.warn(
      { repository: repoFullName, pullNumber, deliveryId, stage, reason: result.reason, status: result.status },
      'ready approval blocked by GitHub read failure',
    )
    if (isRetryableGitHubFailure(result))
      throw new Error(`GitHub ${stage} read failed: ${result.reason} ${result.status ?? ''}`)
  }
  const logBlocked = (details: {
    headSha: string
    draft: boolean
    mergeableState: string | null
    blockingChecks?: Array<{ name: string; conclusion?: string }>
    unresolvedThreadCount?: number
    hasThumbsUpReaction?: boolean
    authorLogin?: string | null
  }) => {
    logger.info(
      {
        repository: repoFullName,
        pullNumber,
        deliveryId,
        ...details,
      },
      'ready approval blocked',
    )
  }
  logger.info({ repository: repoFullName, pullNumber, action: 'reconcile' }, 'processing pull request')
  const pullResult = await runGithub(() =>
    githubService.fetchPullRequest({
      repositoryFullName: repoFullName,
      pullNumber,
      token: github.token,
      apiBaseUrl: github.apiBaseUrl,
      userAgent: github.userAgent,
    }),
  )

  if (!pullResult.ok) {
    logReadFailure('pull-request', pullResult)
    return null
  }

  const pull = pullResult.pullRequest
  if (pull.state !== 'open' || pull.merged) {
    logger.info(
      { repository: repoFullName, pullNumber, state: pull.state, merged: pull.merged },
      'ignoring closed pull request',
    )
    return null
  }

  if (!pull.headRef || !pull.headSha || !pull.baseRef) {
    logger.warn(
      { repository: repoFullName, pullNumber, deliveryId },
      'ready approval blocked by missing pull request refs',
    )
    return null
  }

  const mergeableState = pull.mergeableState ? pull.mergeableState.toLowerCase() : null
  // GitHub also reports 'blocked' when this approval is the missing requirement.
  const mergeStateRequiresAttention = mergeableState
    ? !['clean', 'unstable', 'blocked', 'unknown'].includes(mergeableState)
    : false
  const isSelfAuthored = pull.authorLogin?.toLowerCase() === 'tuslagch'
  if (pull.draft || mergeStateRequiresAttention || isSelfAuthored) {
    logBlocked({
      headSha: pull.headSha,
      draft: pull.draft,
      mergeableState,
      ...(isSelfAuthored ? { authorLogin: pull.authorLogin } : {}),
    })
    return null
  }

  const threadsResult = await runGithub(() =>
    githubService.listPullRequestReviewThreads({
      repositoryFullName: repoFullName,
      pullNumber,
      token: github.token,
      apiBaseUrl: github.apiBaseUrl,
      userAgent: github.userAgent,
    }),
  )

  if (!threadsResult.ok) {
    logReadFailure('review-threads', threadsResult)
    return null
  }

  const unresolvedThreads = threadsResult.threads
  if (unresolvedThreads.length > 0) {
    logBlocked({
      headSha: pull.headSha,
      draft: pull.draft,
      mergeableState,
      unresolvedThreadCount: unresolvedThreads.length,
    })
    return null
  }

  const checksResult = await runGithub(() =>
    githubService.listPullRequestBlockingChecks({
      repositoryFullName: repoFullName,
      headSha: pull.headSha,
      stopOnBlockingCheck: true,
      token: github.token,
      apiBaseUrl: github.apiBaseUrl,
      userAgent: github.userAgent,
    }),
  )

  if (!checksResult.ok) {
    logReadFailure('checks', checksResult)
    return null
  }

  const blockingChecks = checksResult.checks
  if (blockingChecks.length > 0) {
    logBlocked({
      headSha: pull.headSha,
      draft: pull.draft,
      mergeableState,
      unresolvedThreadCount: 0,
      blockingChecks: blockingChecks.map(({ name, conclusion }) => ({ name, conclusion })),
    })
    return null
  }

  const reactionsResult = await runGithub(() =>
    githubService.issueHasReaction({
      repositoryFullName: repoFullName,
      issueNumber: pull.number,
      reactionContent: '+1',
      token: github.token,
      apiBaseUrl: github.apiBaseUrl,
      userAgent: github.userAgent,
    }),
  )

  const hasThumbsUpReaction = reactionsResult.ok ? reactionsResult.hasReaction : false
  if (!reactionsResult.ok) {
    logReadFailure('reactions', reactionsResult)
  }

  if (!hasThumbsUpReaction) {
    logBlocked({
      headSha: pull.headSha,
      draft: pull.draft,
      mergeableState,
      unresolvedThreadCount: 0,
      blockingChecks: [],
      hasThumbsUpReaction: false,
    })
    return null
  }

  return {
    repositoryFullName: repoFullName,
    pullNumber,
    headSha: pull.headSha,
    body: approvalBody(pull.headSha),
  }
}
