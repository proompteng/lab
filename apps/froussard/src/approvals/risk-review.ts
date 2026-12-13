import * as restate from '@restatedev/restate-sdk'
import type { AppConfig } from '@/config'
import { logger } from '@/logger'
import type { SignedApprovalCommand } from './contracts'
import { flamingoModel, reviewWithFlamingo, type RiskFinding } from './flamingo'
import { readPlan, readTarget } from './risk-github'
import { higherRisk, requiredReviewers, sameTarget, type ReviewTarget, type Risk } from './risk-policy'

const policy = `v1:${flamingoModel}`
export const riskRepository = 'proompteng/lab'
export const reviewRetry = { maxRetryAttempts: 2, initialRetryInterval: 1000 }

interface RiskReceipt {
  target: ReviewTarget
  policy: string
  risk: Risk
  findings: RiskFinding[]
}

export const makeRiskReviewer = (
  github: AppConfig['github'],
  endpoint: string,
  authenticate: (key: string, input: unknown) => Promise<SignedApprovalCommand>,
) =>
  restate.object({
    name: 'FroussardRiskReviews',
    handlers: {
      assess: async (ctx: restate.ObjectContext<{ receipt: RiskReceipt }>, input: unknown) => {
        const command = await authenticate(ctx.key, input)
        if (command.repositoryFullName.toLowerCase() !== riskRepository)
          throw new restate.TerminalError('Repository is outside the review policy', { errorCode: 403 })
        const target = await ctx.run('Read risk review target', () => readTarget(github, command), reviewRetry)
        if (!target) return null
        const cached = await ctx.get('receipt')
        if (cached?.policy === policy && sameTarget(target, cached.target)) return cached
        const plan = await ctx.run(
          'Verify immutable GitHub comparison',
          () => readPlan(github, command, target),
          reviewRetry,
        )
        if (!plan) {
          logger.warn(
            { repository: command.repositoryFullName, pullNumber: command.pullNumber, ...target },
            'Risk comparison incomplete',
          )
          return null
        }
        let risk = plan.risk
        let reviewed = 0
        const findings: RiskFinding[] = []
        while (reviewed < requiredReviewers(risk).length) {
          const wave = requiredReviewers(risk).slice(reviewed)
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
          reviewed += wave.length
        }
        const receipt = { target, policy, risk, findings }
        ctx.set('receipt', receipt)
        logger.info(
          {
            repository: command.repositoryFullName,
            pullNumber: command.pullNumber,
            ...target,
            policy,
            risk,
            reviewers: requiredReviewers(risk),
            batches: plan.batches.length,
            findings: findings.length,
          },
          'Internal risk review completed',
        )
        return receipt
      },
    },
  })
