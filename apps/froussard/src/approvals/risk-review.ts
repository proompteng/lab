import * as restate from '@restatedev/restate-sdk'
import { Webhooks } from '@octokit/webhooks'
import { Schema } from 'effect'
import type { AppConfig } from '@/config'
import { logger } from '@/logger'
import {
  SignedApprovalCommandSchema,
  approvalObjectKey,
  riskRepository,
  riskServiceName,
  riskSignaturePayload,
  type ApprovalCommand,
} from './contracts'
import { flamingoEndpoint, flamingoModel, reviewWithFlamingo, type RiskFinding } from './flamingo'
import { publishReview, readPlan, readTarget } from './risk-github'
import {
  higherRisk,
  requiredReviewers,
  pathRisk,
  sameTarget,
  type Reviewer,
  type ReviewTarget,
  type Risk,
} from './risk-policy'
import type { RiskReport } from './risk-report'

const policy = `v3:${flamingoModel}`
const reviewRetry = { maxRetryAttempts: 2, initialRetryInterval: 1000 }

interface Receipt {
  target: ReviewTarget
  policy: string
  risk: Risk
  filesWithoutText: number
  findings: number
  reviewId: number
}

type ReviewContext = restate.ObjectContext<{ receipt: Receipt }>

const assess = async (
  ctx: ReviewContext,
  github: AppConfig['github'],
  endpoint: string,
  command: ApprovalCommand,
  target: ReviewTarget,
): Promise<RiskReport> => {
  const plan = await ctx
    .run('Verify immutable GitHub comparison', () => readPlan(github, command, target), reviewRetry)
    .catch((error: unknown) => {
      if (!(error instanceof restate.TerminalError)) throw error
      return null
    })
  if (!plan) return { status: 'unavailable', reason: 'comparison' }
  let risk = plan.risk
  const reviewers: Reviewer[] = []
  const findings: RiskFinding[] = []
  try {
    while (plan.batches.length && reviewers.length < requiredReviewers(risk).length) {
      const wave = requiredReviewers(risk).slice(reviewers.length)
      for (const [index, files] of plan.batches.entries()) {
        const results = await restate.RestatePromise.all(
          wave.map((reviewer) =>
            ctx.run(
              `Flamingo ${reviewer} batch ${index + 1}`,
              () => reviewWithFlamingo(endpoint, reviewer, files),
              reviewRetry,
            ),
          ),
        )
        for (const result of results) {
          risk = higherRisk(risk, result.risk)
          findings.push(...result.findings)
        }
      }
      reviewers.push(...wave)
    }
  } catch (error) {
    if (!(error instanceof restate.TerminalError)) throw error
    return { status: 'unavailable', reason: 'inference' }
  }
  const examples = plan.batches
    .flat()
    .flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]))
    .filter((path) => pathRisk(path) === plan.risk)
    .slice(0, 2)
  return { status: 'reviewed', risk, pathRisk: plan.risk, examples, findings, reviewers, noTextDiff: plan.noTextDiff }
}

export const makeRiskReviewer = (
  { github, webhookSecret }: Pick<AppConfig, 'github'> & { webhookSecret: string },
  endpoint = flamingoEndpoint,
) => {
  const webhooks = new Webhooks({ secret: webhookSecret })
  return restate.object({
    name: riskServiceName,
    handlers: {
      assess: async (ctx: ReviewContext, input: unknown) => {
        const decoded = Schema.decodeUnknownResult(SignedApprovalCommandSchema, { onExcessProperty: 'error' })(input)
        if (decoded._tag === 'Failure')
          throw new restate.TerminalError('Invalid risk review command', { errorCode: 400 })
        const command = decoded.success
        if (
          command.repositoryFullName.toLowerCase() !== riskRepository ||
          ctx.key !== approvalObjectKey(command) ||
          !(await webhooks.verify(riskSignaturePayload(command), command.signature))
        )
          throw new restate.TerminalError('Risk review command authentication failed', { errorCode: 403 })
        const target = await ctx.run('Read review target', () => readTarget(github, command), reviewRetry)
        if (!target) return { status: 'skipped' }
        const cached = await ctx.get('receipt')
        if (cached?.policy === policy && sameTarget(target, cached.target)) return { status: 'reviewed', ...cached }
        const report = await assess(ctx, github, endpoint, command, target)
        const reviewId = await ctx.run(
          'Publish advisory GitHub review',
          () => publishReview(github, command, target, report),
          { maxRetryAttempts: 5, initialRetryInterval: 1500 },
        )
        if (reviewId === null) return { status: 'skipped' }
        const meta = {
          repository: command.repositoryFullName,
          pullNumber: command.pullNumber,
          ...target,
          policy,
          reviewId,
        }
        if (report.status === 'unavailable') {
          logger.warn({ ...meta, reason: report.reason }, 'Advisory review incomplete')
          return { ...report, reviewId }
        }
        const receipt = {
          target,
          policy,
          risk: report.risk,
          findings: report.findings.length,
          filesWithoutText: report.noTextDiff.length,
          reviewId,
        }
        ctx.set('receipt', receipt)
        logger.info(
          {
            ...meta,
            risk: receipt.risk,
            reviewers: report.reviewers,
            filesWithoutText: receipt.filesWithoutText,
            findings: receipt.findings,
          },
          'Advisory review published',
        )
        return { status: 'reviewed', ...receipt }
      },
    },
  })
}
