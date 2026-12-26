import { readFile } from 'node:fs/promises'

import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import { asRecord, asString } from '../server/primitives'
import type { DeploymentBlocker } from './receipts'
import { redactSensitiveText } from './redact'

export type MergedPullRequestEvidence = {
  number: number
  title: string
  mergedAt: string
  mergeCommitSha: string | null
  draft: boolean
  reviewState: 'approved' | 'unapproved' | 'unknown'
}

export type CiCheckSummary = {
  total: number
  passed: number
  failed: string[]
  pending: string[]
  missingRequired: string[]
  workflowRuns: Array<{ id: string; name: string; status: string; conclusion: string | null }>
}

export type CiVerificationEvidence = {
  verified: boolean
  observedAt: string
  repository: string
  sourceCommit: string
  targetBranch: string
  targetBranchHeadSha: string | null
  mainHeadSha: string | null
  onMainBranch: boolean
  superseded: boolean
  mergedPr: MergedPullRequestEvidence | null
  checks: CiCheckSummary
  blockers: DeploymentBlocker[]
}

export type CiReleaseVerifier = {
  verifyCommitEligibility: (
    input: {
      repository: string
      sourceCommit: string
      targetBranch: string
      expectedTargetRevisionSha?: string
      requiredChecks?: readonly string[]
      requireCurrentHead?: boolean
    },
    signal: AbortSignal,
  ) => Promise<CiVerificationEvidence>
}

const PASSING_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])

const isAllowedGitHubApiUrl = (url: URL) => {
  if (url.username || url.password) return false
  if (url.protocol === 'https:' && url.hostname === 'api.github.com') return true
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  )
}

export const createGitHubCiVerifier = (options: {
  apiBaseUrl?: URL
  tokenPath?: string
  token?: string
  fetchImpl?: (url: URL, init: RequestInit) => Promise<Response>
  timeoutMs?: number
}): CiReleaseVerifier => {
  const baseUrl = options.apiBaseUrl ?? new URL('https://api.github.com')
  if (!isAllowedGitHubApiUrl(baseUrl)) {
    throw new Error('GitHub CI verifier requires https://api.github.com or localhost test endpoint')
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10_000

  const readToken = async (): Promise<string | null> => {
    if (options.token?.trim()) return options.token.trim()
    if (options.tokenPath) {
      const value = (await readFile(options.tokenPath, 'utf8')).trim()
      return value || null
    }
    return null
  }

  const githubGet = async (path: string, callerSignal: AbortSignal): Promise<unknown> => {
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([callerSignal, deadline])
    const token = await readToken()
    const url = new URL(path, baseUrl)
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'agents-deployment-mcp-gateway',
      'x-github-api-version': '2022-11-28',
    }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new Error(`GitHub API ${path} returned HTTP ${response.status}`)
    }
    const text = await readBoundedText(response, 2 * 1024 * 1024, signal)
    return JSON.parse(text) as unknown
  }

  return {
    verifyCommitEligibility: async (input, signal) => {
      const observedAt = new Date().toISOString()
      const blockers: DeploymentBlocker[] = []
      const [owner, repo] = input.repository.split('/')
      if (!owner || !repo) {
        return {
          verified: false,
          observedAt,
          repository: input.repository,
          sourceCommit: input.sourceCommit,
          targetBranch: input.targetBranch,
          targetBranchHeadSha: null,
          mainHeadSha: null,
          onMainBranch: false,
          superseded: false,
          mergedPr: null,
          checks: {
            total: 0,
            passed: 0,
            failed: [],
            pending: [],
            missingRequired: [...(input.requiredChecks ?? [])],
            workflowRuns: [],
          },
          blockers: [{ code: 'invalid_repository', stage: 'merge', message: 'Repository name is invalid' }],
        }
      }

      try {
        const [mainRefRaw, targetRefRaw, compareRaw, pullsRaw, checkRunsRaw] = await Promise.all([
          githubGet(`/repos/${owner}/${repo}/git/ref/heads/main`, signal),
          input.targetBranch === 'main'
            ? Promise.resolve(null)
            : githubGet(`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(input.targetBranch)}`, signal),
          githubGet(`/repos/${owner}/${repo}/compare/${input.sourceCommit}...main`, signal),
          githubGet(`/repos/${owner}/${repo}/commits/${input.sourceCommit}/pulls`, signal),
          githubGet(`/repos/${owner}/${repo}/commits/${input.sourceCommit}/check-runs?per_page=100`, signal),
        ])

        const mainHeadSha = asString(asRecord(asRecord(mainRefRaw)?.object)?.sha) ?? null
        const targetBranchHeadSha =
          input.targetBranch === 'main'
            ? mainHeadSha
            : (asString(asRecord(asRecord(targetRefRaw)?.object)?.sha) ?? null)

        const compare = asRecord(compareRaw)
        const compareStatus = asString(compare?.status)
        const onMainBranch = compareStatus === 'identical' || compareStatus === 'ahead'
        if (!onMainBranch) {
          blockers.push({
            code: 'commit_not_on_main',
            stage: 'merge',
            message: `Source commit ${input.sourceCommit.slice(0, 12)} is not merged onto main (compare status=${compareStatus ?? 'unknown'})`,
          })
        }

        let superseded = false
        if (input.requireCurrentHead !== false) {
          if (input.targetBranch === 'main' && mainHeadSha && mainHeadSha !== input.sourceCommit) {
            superseded = true
            blockers.push({
              code: 'superseded_revision',
              stage: 'reconciliation',
              message: `Source commit ${input.sourceCommit.slice(0, 12)} is superseded by main head ${mainHeadSha.slice(0, 12)}`,
            })
          }
          if (
            input.targetBranch !== 'main' &&
            input.expectedTargetRevisionSha &&
            targetBranchHeadSha &&
            targetBranchHeadSha !== input.expectedTargetRevisionSha
          ) {
            superseded = true
            blockers.push({
              code: 'superseded_revision',
              stage: 'promotion',
              message: `Target branch ${input.targetBranch} head ${targetBranchHeadSha.slice(0, 12)} differs from expected ${input.expectedTargetRevisionSha.slice(0, 12)}`,
            })
          }
        }

        const pulls = Array.isArray(pullsRaw)
          ? pullsRaw.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
          : []
        const mergedPrRaw = pulls.find(
          (pr) => asString(asRecord(pr.base)?.ref) === 'main' && Boolean(asString(pr.merged_at)) && pr.draft !== true,
        )
        let mergedPr: MergedPullRequestEvidence | null = null
        if (mergedPrRaw) {
          const prNumber = typeof mergedPrRaw.number === 'number' ? mergedPrRaw.number : 0
          let reviewState: MergedPullRequestEvidence['reviewState'] = 'unknown'
          if (prNumber > 0) {
            try {
              const reviewsRaw = await githubGet(`/repos/${owner}/${repo}/pulls/${prNumber}/reviews`, signal)
              const reviews = Array.isArray(reviewsRaw)
                ? reviewsRaw.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
                : []
              const latestByUser = new Map<string, string>()
              for (const review of reviews) {
                const login = asString(asRecord(review.user)?.login)
                const state = asString(review.state)
                if (login && state && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) {
                  latestByUser.set(login, state)
                }
              }
              const states = [...latestByUser.values()]
              if (states.includes('CHANGES_REQUESTED')) {
                reviewState = 'unapproved'
              } else if (states.includes('APPROVED')) {
                reviewState = 'approved'
              } else {
                reviewState = 'unapproved'
              }
            } catch {
              reviewState = 'unknown'
            }
          }
          mergedPr = {
            number: prNumber,
            title: redactSensitiveText(asString(mergedPrRaw.title) ?? '', 160),
            mergedAt: asString(mergedPrRaw.merged_at) ?? observedAt,
            mergeCommitSha: asString(mergedPrRaw.merge_commit_sha) ?? null,
            draft: mergedPrRaw.draft === true,
            reviewState,
          }
          if (mergedPr.draft) {
            blockers.push({
              code: 'draft_pr_not_eligible',
              stage: 'merge',
              message: `PR #${mergedPr.number} is a draft and is not eligible for release`,
            })
          }
          if (mergedPr.reviewState === 'unapproved') {
            blockers.push({
              code: 'pr_not_reviewed',
              stage: 'merge',
              message: `PR #${mergedPr.number} does not have an approved review state`,
            })
          }
        } else {
          blockers.push({
            code: 'unmerged_or_unreviewed_commit',
            stage: 'merge',
            message: `No merged non-draft pull request into main was found for commit ${input.sourceCommit.slice(0, 12)}`,
          })
        }

        const rawCheckRuns = asRecord(checkRunsRaw)?.check_runs
        const checkRuns = Array.isArray(rawCheckRuns)
          ? rawCheckRuns.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
          : []
        const latestByName = new Map<string, { id: string; name: string; status: string; conclusion: string | null }>()
        for (const run of checkRuns) {
          const name = asString(run.name)
          if (!name) continue
          const id = run.id != null ? String(run.id) : name
          const status = asString(run.status) ?? 'unknown'
          const conclusion = asString(run.conclusion) ?? null
          latestByName.set(name, { id, name, status, conclusion })
        }

        const failed: string[] = []
        const pending: string[] = []
        let passed = 0
        for (const run of latestByName.values()) {
          if (run.status !== 'completed') {
            pending.push(run.name)
          } else if (run.conclusion && PASSING_CHECK_CONCLUSIONS.has(run.conclusion)) {
            passed += 1
          } else {
            failed.push(`${run.name}:${run.conclusion ?? 'unknown'}`)
          }
        }

        const missingRequired = (input.requiredChecks ?? []).filter((requiredName) => {
          const found = latestByName.get(requiredName)
          return (
            !found ||
            found.status !== 'completed' ||
            !found.conclusion ||
            !PASSING_CHECK_CONCLUSIONS.has(found.conclusion)
          )
        })

        if (latestByName.size === 0) {
          blockers.push({
            code: 'ci_evidence_missing',
            stage: 'ci',
            message: `No CI check runs were found for commit ${input.sourceCommit.slice(0, 12)}`,
          })
        }
        if (failed.length > 0) {
          blockers.push({
            code: 'ci_checks_failed',
            stage: 'ci',
            message: `Failed CI checks: ${failed.slice(0, 8).join(', ')}`,
          })
        }
        if (pending.length > 0) {
          blockers.push({
            code: 'ci_checks_pending',
            stage: 'ci',
            message: `Pending CI checks: ${pending.slice(0, 8).join(', ')}`,
          })
        }
        if (missingRequired.length > 0) {
          blockers.push({
            code: 'required_ci_missing',
            stage: 'ci',
            message: `Required CI checks did not pass: ${missingRequired.join(', ')}`,
          })
        }

        return {
          verified: blockers.length === 0,
          observedAt,
          repository: input.repository,
          sourceCommit: input.sourceCommit,
          targetBranch: input.targetBranch,
          targetBranchHeadSha,
          mainHeadSha,
          onMainBranch,
          superseded,
          mergedPr,
          checks: {
            total: latestByName.size,
            passed,
            failed,
            pending,
            missingRequired,
            workflowRuns: [...latestByName.values()].slice(0, 40),
          },
          blockers,
        }
      } catch (error) {
        const message =
          error instanceof BodyTooLargeError
            ? 'GitHub CI verification response exceeded size limit'
            : redactSensitiveText(error instanceof Error ? error.message : 'GitHub CI verification failed', 300)
        return {
          verified: false,
          observedAt,
          repository: input.repository,
          sourceCommit: input.sourceCommit,
          targetBranch: input.targetBranch,
          targetBranchHeadSha: null,
          mainHeadSha: null,
          onMainBranch: false,
          superseded: false,
          mergedPr: null,
          checks: {
            total: 0,
            passed: 0,
            failed: [],
            pending: [],
            missingRequired: [...(input.requiredChecks ?? [])],
            workflowRuns: [],
          },
          blockers: [{ code: 'ci_evidence_unavailable', stage: 'ci', message }],
        }
      }
    },
  }
}
