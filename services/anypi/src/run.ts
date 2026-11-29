import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { applyRunnerArtifacts, loadRunnerSpec, loadRunSpec, resolveConfig, type AnypiConfig } from './config'
import { createLogger } from './logger'
import { runPiAgent } from './pi-session'
import { verifyRequiredRuntimeTools } from './runtime-preflight'
import {
  buildSteeringFollowUpPrompt,
  createAnypiSteering,
  createAnypiSteeringTransport,
  createAnypiTelemetry,
  createAnypiWorkspaceDiffReader,
  encodeAnypiRunnerStatus,
  formatSteeringPrompt,
  type AnypiSteeringController,
  type AnypiTelemetry,
} from './steering'
import {
  buildAgentPrompt,
  buildCiRepairPrompt,
  buildNoChangeRepairPrompt,
  buildValidationRepairPrompt,
  hashSystemPrompt,
  resolveValidationPlan,
} from './prompt'
import {
  commitIfNeeded,
  countCommitsAhead,
  createOrUpdatePullRequest,
  gitStatusShort,
  gitWorktreeContentHash,
  prepareRepository,
  pushBranch,
  resolveGitContext,
  runValidationCommands,
  validateChangedFilePolicy,
  waitForPullRequestChecks,
  type GitContext,
} from './git'
import type {
  AgentRunSpecPayload,
  AnypiStatus,
  CiWaitResult,
  PullRequestResult,
  ValidationPlan,
  ValidationResult,
} from './types'

const timestampUtc = () => new Date().toISOString()

const toErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const normalizeConventionalSummary = (raw: string | undefined, fallback: string) => {
  const summary = (raw?.trim() || fallback)
    .replace(/\s+/g, ' ')
    .replace(/[.。]+$/g, '')
    .toLowerCase()
  return summary.slice(0, 80)
}

const writeStatus = async (path: string, status: AnypiStatus) => {
  await mkdir(dirname(path), { recursive: true })
  const encoded = encodeAnypiRunnerStatus(status)
  if (encoded.logLine) {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(encoded.logLine!, (error) => (error ? reject(error) : resolve()))
    })
  }
  await writeFile(path, encoded.message, 'utf8')
}

export const buildCommitMessage = (runSpec: AgentRunSpecPayload) => {
  const summary = runSpec.implementation?.summary?.trim() || runSpec.issueTitle?.trim() || runSpec.agentRun?.name
  return `feat: ${normalizeConventionalSummary(summary, 'implement agent task')}`
}

export const buildPullRequestTitle = (runSpec: AgentRunSpecPayload) => {
  const title =
    process.env.VCS_PR_TITLE_TEMPLATE?.trim() || runSpec.issueTitle?.trim() || runSpec.implementation?.summary?.trim()
  return `feat: ${normalizeConventionalSummary(title, 'apply autonomous agent changes')}`
}

const DEFAULT_PULL_REQUEST_HEADINGS = [
  'Summary',
  'Related Issues',
  'Testing',
  'Screenshots (if applicable)',
  'Breaking Changes',
  'Checklist',
]

const extractPullRequestHeadings = (template: string | undefined) => {
  const headings = [...(template ?? '').matchAll(/^##\s+(.+?)\s*$/gm)]
    .map((match) => match[1]?.trim())
    .filter((heading): heading is string => Boolean(heading))
  return headings.length > 0 ? headings : DEFAULT_PULL_REQUEST_HEADINGS
}

const normalizeHeading = (heading: string) => heading.toLowerCase().replace(/\s+/g, ' ').trim()

const validationSummary = (status: AnypiStatus) => {
  const validations = status.validations
    .map((result) => `- \`${[result.command, ...result.args].join(' ')}\` exit ${result.exitCode}`)
    .join('\n')
  const ci = status.ci
    ? `${status.ci.status}: ${status.ci.summary}`
    : 'Pending: pull request checks have not completed yet.'
  return `${validations || '- N/A'}\n- CI: ${ci}`
}

const pullRequestSummary = (runSpec: AgentRunSpecPayload) => {
  const rawSummary = runSpec.implementation?.summary?.trim() || runSpec.issueTitle?.trim()
  const summary = rawSummary
    ? rawSummary.replace(/\s+/g, ' ').replace(/[.。]+$/g, '')
    : 'Implemented the requested repository changes'
  return [`- ${summary}.`, '- Validation commands and CI status are listed below.'].join('\n')
}

export const renderPullRequestBody = (input: {
  runSpec: AgentRunSpecPayload
  status: AnypiStatus
  git: GitContext
  piText: string
  template?: string
}) => {
  const sections = new Map([
    ['summary', pullRequestSummary(input.runSpec)],
    ['related issues', 'None'],
    ['testing', validationSummary(input.status)],
    ['screenshots (if applicable)', 'N/A'],
    ['breaking changes', 'None'],
    [
      'checklist',
      [
        '- [x] Testing section documents the exact validation performed.',
        '- [x] Screenshots and Breaking Changes sections are handled appropriately.',
        '- [x] Documentation, release notes, and follow-ups are updated or tracked.',
      ].join('\n'),
    ],
  ])

  return `${extractPullRequestHeadings(input.template)
    .map((heading) => `## ${heading}\n\n${sections.get(normalizeHeading(heading)) ?? 'N/A'}`)
    .join('\n\n')}\n`
}

const loadPullRequestTemplate = async (worktree: string) => {
  try {
    return await readFile(join(worktree, '.github/PULL_REQUEST_TEMPLATE.md'), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

const buildPullRequestBody = async (input: {
  runSpec: AgentRunSpecPayload
  status: AnypiStatus
  git: GitContext
  piText: string
}) =>
  renderPullRequestBody({
    ...input,
    template: await loadPullRequestTemplate(input.git.worktree),
  })

const baseStatus = (
  config: AnypiConfig,
  runSpec: AgentRunSpecPayload,
  git: GitContext | null,
  validationPlan: ValidationPlan,
): AnypiStatus => ({
  provider: 'anypi',
  status: 'running',
  startedAt: timestampUtc(),
  runName: runSpec.agentRun?.name,
  namespace: runSpec.agentRun?.namespace,
  repository: git?.repository,
  baseBranch: git?.baseBranch,
  headBranch: git?.headBranch,
  worktree: config.worktree,
  model: config.model,
  effort: config.thinkingLevel,
  providerModel: `${config.provider}/${config.model}`,
  thinkingLevel: config.thinkingLevel,
  contextWindow: config.contextWindow,
  maxTokens: config.maxTokens,
  piPromptTimeoutSeconds: config.piPromptTimeoutSeconds,
  promptVariant: config.promptVariant,
  promptHash: hashSystemPrompt(config.promptVariant),
  tools: [],
  requiredTools: config.requiredTools,
  validations: [],
  validationPlan,
  agentAttempts: 0,
  validationAttempts: 0,
  ciAttempts: 0,
  promptChars: 0,
})

const mergeTools = (left: string[], right: string[]) => [...new Set([...left, ...right])]

const failedValidation = (results: ValidationResult[]) => results.find((result) => !result.ok)

export type WorktreeProgressSnapshot = {
  status: string
  commitsAhead: number
  contentHash: string
}

export const hasWorktreeProgress = (before: WorktreeProgressSnapshot, after: WorktreeProgressSnapshot) =>
  before.status !== after.status ||
  before.commitsAhead !== after.commitsAhead ||
  before.contentHash !== after.contentHash

const getWorktreeProgress = async (git: GitContext | null, worktree: string): Promise<WorktreeProgressSnapshot> => ({
  status: await gitStatusShort(worktree, git?.env),
  commitsAhead: git ? await countCommitsAhead(git) : 0,
  contentHash: git ? await gitWorktreeContentHash(worktree, git.env) : '',
})

const formatValidationError = (result: ValidationResult) =>
  `validation failed (${result.exitCode}): ${[result.command, ...result.args].join(' ')}`

const formatCiError = (ci: CiWaitResult) => `ci checks ${ci.status}: ${ci.summary}`

export const shouldRunCiRepair = (ci: CiWaitResult) =>
  ci.status === 'failed' && ci.checks.some((check) => ['fail', 'cancel'].includes(check.bucket ?? ''))

const formatCiRepairSummary = (ci: CiWaitResult) => {
  const checks = ci.checks
    .map(
      (check) =>
        `- ${check.workflow ? `${check.workflow} / ` : ''}${check.name}: ${check.bucket ?? check.state ?? 'unknown'}`,
    )
    .slice(0, 30)
    .join('\n')
  return `${ci.status}: ${ci.summary}${checks ? `\n${checks}` : ''}`
}

const runValidationPass = async (
  commands: string[],
  git: GitContext | null,
  runSpec: AgentRunSpecPayload,
  worktree: string,
  log: (message: string) => Promise<void>,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted()
  const rawResults = await runValidationCommands(commands, git, worktree, log, signal)
  signal?.throwIfAborted()
  const results = rawResults.map((result): ValidationResult => ({ ...result, ok: result.exitCode === 0 }))
  if (!failedValidation(results) && git) {
    const policyFailure = await validateChangedFilePolicy(git, runSpec)
    if (policyFailure) {
      await log(policyFailure.stdout)
      results.push(policyFailure)
    }
  }
  return results
}

const waitForModelEndpoint = async (
  config: AnypiConfig,
  log: (message: string) => Promise<void>,
  signal?: AbortSignal,
) => {
  const modelsUrl = `${config.baseUrl.replace(/\/+$/, '')}/models`
  const deadline = Date.now() + config.modelReadyTimeoutSeconds * 1000
  let lastError = 'not checked'

  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    try {
      const response = await fetch(modelsUrl, {
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
        },
        signal,
      })
      if (response.ok) {
        await log(`model endpoint ready: ${modelsUrl}`)
        return
      }
      lastError = `${response.status} ${response.statusText}`.trim()
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = toErrorMessage(error)
    }
    await log(`model endpoint not ready: ${modelsUrl} (${lastError})`)
    await delay(10_000, undefined, { signal })
  }

  throw new Error(`model endpoint not ready after ${config.modelReadyTimeoutSeconds}s: ${modelsUrl} (${lastError})`)
}

export const runAnypi = async (env: NodeJS.ProcessEnv = process.env): Promise<AnypiStatus> => {
  let config = resolveConfig(env)
  const runnerSpec = await loadRunnerSpec(config)
  config = applyRunnerArtifacts(config, runnerSpec)
  const logger = await createLogger(config.logPath)
  const runSpec = await loadRunSpec(config)
  const git = await resolveGitContext(config, runSpec)
  const validationPlan = resolveValidationPlan(runSpec, config.validationCommands, config.validationPolicy)
  const status = baseStatus(config, runSpec, git, validationPlan)

  const abortController = new AbortController()
  const onSignal = (signal: NodeJS.Signals) => {
    abortController.abort(new Error(`Anypi received ${signal}`))
  }
  const steeringTransport = createAnypiSteeringTransport(env)
  const telemetryEnabled = Boolean(steeringTransport || env.AGENT_RUN_UID?.trim())
  const telemetry: AnypiTelemetry | undefined = telemetryEnabled
    ? createAnypiTelemetry({
        model: config.model,
        effort: config.thinkingLevel,
        podName: env.AGENT_RUN_POD_NAME,
        signal: abortController.signal,
      })
    : undefined
  const steering: AnypiSteeringController | undefined = steeringTransport
    ? createAnypiSteering({
        transport: steeringTransport,
        telemetry,
        signal: abortController.signal,
      })
    : undefined

  const finish = async () => {
    abortController.signal.throwIfAborted()
    await steering?.close()
    if (telemetry) status.telemetry = await telemetry.finish()
    status.status = 'succeeded'
    status.finishedAt = timestampUtc()
    await writeStatus(config.statusPath, status)
    await logger.info(`Anypi finished with status ${status.status}`)
    return status
  }

  if (telemetryEnabled) {
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
  }

  try {
    telemetry?.start()
    steering?.start()
    await writeStatus(config.statusPath, status)
    await logger.info(`starting Anypi for ${status.runName ?? 'unknown run'}`)
    await logger.info(`prompt variant: ${status.promptVariant} ${status.promptHash}`)
    if (runSpec.systemPrompt && !config.allowSystemPromptOverride) {
      await logger.info('run systemPrompt ignored because ANYPI_ALLOW_SYSTEM_PROMPT_OVERRIDE is false')
    }
    await verifyRequiredRuntimeTools(config.requiredTools, config.workspace, logger.info)
    await prepareRepository(config, git, logger.info)
    if (telemetry) {
      telemetry.setDiffReader(await createAnypiWorkspaceDiffReader(config.worktree, abortController.signal))
      await telemetry.refreshDiff(abortController.signal)
    }
    await waitForModelEndpoint(config, logger.info, abortController.signal)
    const prompt = buildAgentPrompt(runSpec, config.worktree)
    status.promptChars = prompt.length
    const systemPrompt = config.allowSystemPromptOverride ? runSpec.systemPrompt : undefined

    let piText = ''
    let turnCounter = 0
    let followUpCounter = 0
    const sessionFiles: string[] = []
    const recordPiResult = async (result: Awaited<ReturnType<typeof runPiAgent>>, label?: string) => {
      piText = piText ? `${piText}\n\n${label ? `## ${label}\n` : ''}${result.text}` : result.text
      status.tools = mergeTools(status.tools, result.tools)
      if (result.sessionFile) {
        sessionFiles.push(result.sessionFile)
        status.sessionFile = result.sessionFile
        status.sessionFiles = sessionFiles
      }
    }

    const drainFollowUpDirectives = async (labelPrefix: string): Promise<boolean> => {
      if (!steering) return false
      let ranFollowUp = false
      while (true) {
        const followUpDirectives = await steering.boundary()
        if (followUpDirectives.length === 0) break
        ranFollowUp = true
        const followUpIndex = ++followUpCounter
        let started = false
        try {
          const followUpResult = await runPiAgent(
            config,
            buildSteeringFollowUpPrompt(followUpDirectives, config.worktree),
            logger.info,
            {
              sessionLabel: `${labelPrefix}-steering-${followUpIndex}`,
              systemPrompt,
              steering,
              telemetry,
              turnId: `turn-${++turnCounter}`,
              abortSignal: abortController.signal,
              onTurnStart: () => {
                started = true
                steering.settle(followUpDirectives, 'applied')
              },
            },
          )
          await recordPiResult(followUpResult, `Supervisor steering ${followUpIndex}`)
          status.agentAttempts += 1
          await writeStatus(config.statusPath, status)
        } catch (error) {
          if (!started) steering.settle(followUpDirectives, 'rejected', 'Follow-up turn did not start')
          throw error
        }
      }
      return ranFollowUp
    }

    const runSteeredPiTurn = async (basePrompt: string, sessionLabel: string, label?: string) => {
      const preDirectives = (await steering?.boundary()) ?? []
      const effectivePrompt =
        preDirectives.length > 0 ? `${basePrompt}\n\n${formatSteeringPrompt(preDirectives)}` : basePrompt
      let started = false
      try {
        const result = await runPiAgent(config, effectivePrompt, logger.info, {
          sessionLabel,
          systemPrompt,
          steering,
          telemetry,
          turnId: `turn-${++turnCounter}`,
          abortSignal: abortController.signal,
          onTurnStart: () => {
            started = true
            if (preDirectives.length > 0) steering?.settle(preDirectives, 'applied')
          },
        })
        await recordPiResult(result, label)
        status.agentAttempts += 1
        await writeStatus(config.statusPath, status)
      } catch (error) {
        if (!started && preDirectives.length > 0) {
          steering?.settle(preDirectives, 'rejected', 'Follow-up turn did not start')
        }
        throw error
      }
      await drainFollowUpDirectives(sessionLabel)
    }

    if (config.swarmBridge) {
      await runSteeredPiTurn(prompt, 'swarm')
      return await finish()
    }

    for (let attempt = 0; attempt <= config.noChangeRepairAttempts; attempt += 1) {
      const nextPrompt =
        attempt === 0
          ? prompt
          : buildNoChangeRepairPrompt({
              attempt,
              maxAttempts: config.noChangeRepairAttempts,
              worktree: config.worktree,
            })
      await runSteeredPiTurn(
        nextPrompt,
        attempt === 0 ? 'initial' : `no-change-repair-${attempt}`,
        attempt === 0 ? undefined : `No-change repair ${attempt}`,
      )

      const changed = await gitStatusShort(config.worktree, git?.env)
      const commitsAhead = git ? await countCommitsAhead(git) : 0
      if (changed || !git || commitsAhead > 0) break
      if (attempt >= config.noChangeRepairAttempts) {
        throw new Error('Anypi completed without leaving code changes in the worktree')
      }
      await logger.error(
        `Anypi completed without leaving code changes; starting no-change repair ${attempt + 1}/${config.noChangeRepairAttempts}`,
      )
    }

    const validationCommands = status.validationPlan.commands
    let validationResults: ValidationResult[] = []
    const runValidationWithRepairs = async () => {
      for (let attempt = 0; attempt <= config.validationRepairAttempts; attempt += 1) {
        await drainFollowUpDirectives('pre-validation')
        validationResults = await runValidationPass(
          validationCommands,
          git,
          runSpec,
          config.worktree,
          logger.info,
          abortController.signal,
        )
        status.validationAttempts += 1
        status.validations = validationResults
        await writeStatus(config.statusPath, status)

        const failed = failedValidation(validationResults)
        if (!failed) return
        if (attempt >= config.validationRepairAttempts) throw new Error(formatValidationError(failed))

        await logger.error(
          `${formatValidationError(failed)}; starting validation repair ${attempt + 1}/${config.validationRepairAttempts}`,
        )
        const beforeRepair = await getWorktreeProgress(git, config.worktree)
        const repairPrompt = buildValidationRepairPrompt({
          attempt: attempt + 1,
          maxAttempts: config.validationRepairAttempts,
          worktree: config.worktree,
          results: validationResults,
        })
        await runSteeredPiTurn(repairPrompt, `validation-repair-${attempt + 1}`, `Validation repair ${attempt + 1}`)
        const afterRepair = await getWorktreeProgress(git, config.worktree)
        if (!hasWorktreeProgress(beforeRepair, afterRepair)) {
          throw new Error(
            `${formatValidationError(failed)}; validation repair ${attempt + 1} produced no worktree changes`,
          )
        }
      }
    }

    await runValidationWithRepairs()
    while (await drainFollowUpDirectives('pre-commit')) {
      await runValidationWithRepairs()
    }

    let pullRequest: PullRequestResult | undefined
    if (git) {
      abortController.signal.throwIfAborted()
      const commit = await commitIfNeeded(git, buildCommitMessage(runSpec))
      if (!commit) throw new Error('Anypi produced no commits relative to the base branch')
      status.commit = commit
      abortController.signal.throwIfAborted()
      await pushBranch(git)
      abortController.signal.throwIfAborted()
      pullRequest = await createOrUpdatePullRequest(git, {
        title: buildPullRequestTitle(runSpec),
        body: await buildPullRequestBody({ runSpec, status, git, piText }),
      })
      status.pullRequest = pullRequest
      await writeStatus(config.statusPath, status)

      if (pullRequest.enabled) {
        for (let attempt = 0; attempt <= config.ciRepairAttempts; attempt += 1) {
          const ci = await waitForPullRequestChecks(
            git,
            {
              timeoutSeconds: config.ciCheckTimeoutSeconds,
              intervalSeconds: config.ciCheckIntervalSeconds,
              requiredOnly: config.ciRequiredOnly,
              signal: abortController.signal,
            },
            logger.info,
          )
          abortController.signal.throwIfAborted()
          status.ciAttempts = attempt + 1
          status.ci = ci
          await writeStatus(config.statusPath, status)
          if (ci.ok) break
          if (!shouldRunCiRepair(ci)) throw new Error(formatCiError(ci))
          if (attempt >= config.ciRepairAttempts) throw new Error(formatCiError(ci))

          await logger.error(`${formatCiError(ci)}; starting ci repair ${attempt + 1}/${config.ciRepairAttempts}`)
          await runSteeredPiTurn(
            buildCiRepairPrompt({
              attempt: attempt + 1,
              maxAttempts: config.ciRepairAttempts,
              worktree: config.worktree,
              summary: formatCiRepairSummary(ci),
            }),
            `ci-repair-${attempt + 1}`,
            `CI repair ${attempt + 1}`,
          )

          validationResults = await runValidationPass(
            validationCommands,
            git,
            runSpec,
            config.worktree,
            logger.info,
            abortController.signal,
          )
          status.validationAttempts += 1
          status.validations = validationResults
          await writeStatus(config.statusPath, status)
          const failed = failedValidation(validationResults)
          if (failed) throw new Error(formatValidationError(failed))

          while (await drainFollowUpDirectives(`ci-pre-commit-${attempt + 1}`)) {
            validationResults = await runValidationPass(
              validationCommands,
              git,
              runSpec,
              config.worktree,
              logger.info,
              abortController.signal,
            )
            status.validationAttempts += 1
            status.validations = validationResults
            await writeStatus(config.statusPath, status)
            const steeredFailed = failedValidation(validationResults)
            if (steeredFailed) throw new Error(formatValidationError(steeredFailed))
          }

          abortController.signal.throwIfAborted()
          const previousCommit: string | undefined = status.commit
          const repairedCommit = await commitIfNeeded(git, buildCommitMessage(runSpec))
          if (!repairedCommit || repairedCommit === previousCommit) throw new Error('CI repair produced no new commit')
          status.commit = repairedCommit
          abortController.signal.throwIfAborted()
          await pushBranch(git)
          abortController.signal.throwIfAborted()
          pullRequest = await createOrUpdatePullRequest(git, {
            title: buildPullRequestTitle(runSpec),
            body: await buildPullRequestBody({ runSpec, status, git, piText }),
          })
          status.pullRequest = pullRequest
          await writeStatus(config.statusPath, status)
        }

        abortController.signal.throwIfAborted()
        pullRequest = await createOrUpdatePullRequest(git, {
          title: buildPullRequestTitle(runSpec),
          body: await buildPullRequestBody({ runSpec, status, git, piText }),
        })
        status.pullRequest = pullRequest
        await writeStatus(config.statusPath, status)
      }
    }

    return await finish()
  } catch (error) {
    status.status = 'failed'
    status.finishedAt = timestampUtc()
    status.error = toErrorMessage(error)
    telemetry?.recordError(status.error)
    await steering?.close()
    if (telemetry) {
      status.telemetry = await telemetry.finish()
    }
    await writeStatus(config.statusPath, status)
    await logger.error(status.error)
    throw error
  } finally {
    if (telemetryEnabled) {
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
    }
    await steering?.close()
    await telemetry?.finish()
  }
}
