import * as restate from '@restatedev/restate-sdk'
import { Effect, Schema } from 'effect'
import { Webhooks } from '@octokit/webhooks'
import type { AppConfig } from '@/config'
import { logger } from '@/logger'
import { GithubService, GithubServiceLayer } from '@/services/github/service'
import {
  preparePullRequestApproval,
  submitPullRequestApproval,
  verifyApprovedPullRequestReview,
} from '@/services/github/reviews'
import type { ApprovalReviewResult } from '@/services/github/types'
import {
  ApprovalStateSchema,
  PendingApprovalSchema,
  SignedApprovalCommandSchema,
  approvalBody,
  approvalObjectKey,
  approvalServiceName,
  approvalSignaturePayload,
  type ApprovalState,
  type PendingApproval,
  type SignedApprovalCommand,
} from './contracts'
import { readReadyApproval, type ApprovalReadinessOptions } from './readiness'
import { isRetryableGitHubFailure } from './failures'

const stateKey = 'review'
const pendingKey = 'pending'
export const defaultApprovalCoalesceDelayMs = 5_000
export const maxApprovalCoalesceDelayMs = 60_000

export type ApprovalObjectState = {
  review: ApprovalState
  pending: PendingApproval
}

export interface ApprovalOwnerConfig {
  github: AppConfig['github']
  webhookSecret: string
  coalesceDelayMs?: number
  githubService?: ApprovalReadinessOptions['githubService']
  verifyApprovedReview?: typeof verifyApprovedPullRequestReview
  prepareApproval?: typeof preparePullRequestApproval
  submitApproval?: typeof submitPullRequestApproval
}

const verifyApprovalCommand = async (
  ctx: restate.ObjectContext<ApprovalObjectState>,
  candidate: unknown,
  webhooks: Webhooks,
): Promise<SignedApprovalCommand> => {
  const decoded = Schema.decodeUnknownResult(SignedApprovalCommandSchema, { onExcessProperty: 'error' })(candidate)
  if (decoded._tag === 'Failure') throw new restate.TerminalError('Invalid approval command', { errorCode: 400 })
  const command = decoded.success
  if (
    ctx.key !== approvalObjectKey(command) ||
    !(await webhooks.verify(approvalSignaturePayload(command), command.signature))
  )
    throw new restate.TerminalError('Approval command authentication failed', { errorCode: 403 })
  return command
}

const readLivePending = async (
  ctx: restate.ObjectContext<ApprovalObjectState>,
  webhooks: Webhooks,
): Promise<PendingApproval | null> => {
  const raw = await ctx.get(pendingKey)
  if (raw === null) return null
  const decoded = Schema.decodeUnknownResult(PendingApprovalSchema, { onExcessProperty: 'error' })(raw)
  if (decoded._tag === 'Failure') return null
  const pending = decoded.success
  if (
    ctx.key !== approvalObjectKey(pending.command) ||
    !(await webhooks.verify(approvalSignaturePayload(pending.command), pending.command.signature))
  )
    return null
  return pending
}

export const makeApprovalOwner = (config: ApprovalOwnerConfig) => {
  const coalesceDelayMs = config.coalesceDelayMs ?? defaultApprovalCoalesceDelayMs
  if (!Number.isInteger(coalesceDelayMs) || coalesceDelayMs < 0 || coalesceDelayMs > maxApprovalCoalesceDelayMs) {
    throw new Error(`Invalid approval coalesceDelayMs: ${coalesceDelayMs}`)
  }
  const githubService =
    config.githubService ??
    Effect.runSync(
      Effect.gen(function* () {
        return yield* GithubService
      }).pipe(Effect.provide(GithubServiceLayer)),
    )
  const verifyApprovedReview = config.verifyApprovedReview ?? verifyApprovedPullRequestReview
  const prepareApproval = config.prepareApproval ?? preparePullRequestApproval
  const submitApproval = config.submitApproval ?? submitPullRequestApproval
  const webhooks = new Webhooks({ secret: config.webhookSecret })
  return restate.object({
    name: approvalServiceName,
    handlers: {
      approve: async (ctx: restate.ObjectContext<ApprovalObjectState>, candidate: unknown) => {
        const command = await verifyApprovalCommand(ctx, candidate, webhooks)
        const existing = await readLivePending(ctx, webhooks)
        if (existing !== null) {
          ctx.set(pendingKey, { command, reconcileKey: existing.reconcileKey })
          logger.debug(
            {
              repository: command.repositoryFullName,
              pullNumber: command.pullNumber,
              deliveryId: command.deliveryId,
              reconcileKey: existing.reconcileKey,
            },
            'ready approval coalesced into scheduled reconciliation',
          )
          return { status: 'COALESCED' as const, deliveryId: command.deliveryId, reconcileKey: existing.reconcileKey }
        }
        const reconcileKey = `reconcile:${ctx.request().id}`
        ctx.set(pendingKey, { command, reconcileKey })
        ctx.genericSend({
          service: approvalServiceName,
          key: ctx.key,
          method: 'reconcile',
          parameter: command,
          inputSerde: restate.serde.json,
          delay: { milliseconds: coalesceDelayMs },
          idempotencyKey: reconcileKey,
        })
        logger.debug(
          {
            repository: command.repositoryFullName,
            pullNumber: command.pullNumber,
            deliveryId: command.deliveryId,
            reconcileKey,
            coalesceDelayMs,
          },
          'ready approval reconciliation scheduled',
        )
        return { status: 'SCHEDULED' as const, deliveryId: command.deliveryId, reconcileKey }
      },
      reconcile: restate.handlers.object.exclusive(
        { idempotencyRetention: { minutes: 10 } },
        async (ctx: restate.ObjectContext<ApprovalObjectState>, candidate: unknown) => {
          await verifyApprovalCommand(ctx, candidate, webhooks)
          const pending = await readLivePending(ctx, webhooks)
          if (pending === null || pending.reconcileKey !== ctx.request().idempotencyKey) {
            return { status: 'NOOP' as const }
          }
          const command = pending.command
          ctx.clear(pendingKey)
          const readiness = () =>
            readReadyApproval({
              ...command,
              github: config.github,
              githubService,
              runGithub: (factory) => Effect.runPromise(factory()),
            })
          const previousValue = await ctx.get(stateKey)
          const previousReview =
            previousValue === null
              ? null
              : Schema.decodeUnknownSync(ApprovalStateSchema, { onExcessProperty: 'error' })(previousValue)
          const prepared = await ctx.run('prepare GitHub review', async () => {
            if (previousReview?.state === 'APPROVED') {
              const verified = await Effect.runPromise(
                verifyApprovedReview({
                  repositoryFullName: command.repositoryFullName,
                  pullNumber: command.pullNumber,
                  previousReview,
                  ...config.github,
                }),
              )
              if (!verified.ok) {
                logger.warn(
                  {
                    repository: command.repositoryFullName,
                    pullNumber: command.pullNumber,
                    reason: verified.reason,
                    status: verified.status,
                  },
                  'ready approval verification failed',
                )
                if (isRetryableGitHubFailure(verified))
                  throw new Error(`GitHub review verification failed: ${verified.reason} ${verified.status ?? ''}`)
                return null
              }
              if (verified.status === 'NOT_READY') return null
              if (verified.status === 'APPROVED') {
                const body = approvalBody(verified.headSha)
                return {
                  ready: {
                    repositoryFullName: command.repositoryFullName,
                    pullNumber: command.pullNumber,
                    headSha: verified.headSha,
                    body,
                  },
                  review: {
                    id: verified.reviewId,
                    commit_id: verified.headSha,
                    state: 'APPROVED',
                    body,
                    user: { login: 'tuslagch' },
                    html_url: verified.reviewUrl,
                  },
                }
              }
            }
            const ready = await readiness()
            if (!ready) return null
            const result = await Effect.runPromise(prepareApproval({ ...ready, ...config.github, previousReview }))
            if (!result.ok)
              logger.warn(
                {
                  repository: command.repositoryFullName,
                  pullNumber: command.pullNumber,
                  reason: result.reason,
                  status: result.status,
                },
                'ready approval preparation failed',
              )
            if (!result.ok && isRetryableGitHubFailure(result))
              throw new Error(`GitHub review preparation failed: ${result.reason} ${result.status ?? ''}`)
            return result.ok ? { ready, review: result.review } : null
          })
          if (prepared === null) return { status: 'NOT_READY' as const }
          const checkpoint = Schema.decodeUnknownSync(ApprovalStateSchema)({
            headSha: prepared.ready.headSha,
            reviewId: prepared.review.id,
            state: prepared.review.state === 'APPROVED' ? 'APPROVED' : 'PENDING',
          })
          ctx.set(stateKey, checkpoint)
          if (checkpoint.state === 'APPROVED') {
            logger.info(
              {
                repository: command.repositoryFullName,
                pullNumber: command.pullNumber,
                headSha: checkpoint.headSha,
                reviewUrl: prepared.review.html_url,
                deliveryId: command.deliveryId,
              },
              'ready approval confirmed',
            )
            return { status: 'APPROVED' as const, reviewId: checkpoint.reviewId, reviewUrl: prepared.review.html_url }
          }
          const result = await ctx.run('submit persisted GitHub review', async (): Promise<ApprovalReviewResult> => {
            const ready = await readiness()
            if (!ready) return { ok: false, reason: 'not-ready' }
            if (ready.headSha !== checkpoint.headSha) return { ok: false, reason: 'head-changed' }
            const submitted = await Effect.runPromise(
              submitApproval({ ...ready, ...config.github, reviewId: checkpoint.reviewId }),
            )
            if (!submitted.ok && isRetryableGitHubFailure(submitted))
              throw new Error(`GitHub review submission failed: ${submitted.reason} ${submitted.status ?? ''}`)
            return submitted
          })
          if (result.ok) {
            ctx.set(stateKey, { ...checkpoint, state: 'APPROVED' })
            logger.info(
              {
                repository: command.repositoryFullName,
                pullNumber: command.pullNumber,
                headSha: checkpoint.headSha,
                reviewUrl: result.reviewUrl,
                deliveryId: command.deliveryId,
              },
              'ready approval confirmed',
            )
            return { status: 'APPROVED' as const, reviewId: checkpoint.reviewId, reviewUrl: result.reviewUrl }
          }
          logger.warn(
            {
              repository: command.repositoryFullName,
              pullNumber: command.pullNumber,
              reason: result.reason,
              deliveryId: command.deliveryId,
            },
            'ready approval was not submitted',
          )
          return { status: 'NOT_READY' as const, reason: result.reason }
        },
      ),
    },
  })
}
