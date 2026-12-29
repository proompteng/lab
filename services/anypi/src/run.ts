import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { applyRunnerArtifacts, loadRunnerSpec, loadRunSpec, resolveConfig, type AnypiConfig } from './config'
import { createLogger } from './logger'
import { runPiAgent, type PiRunResult } from './pi-session'
import { verifyRequiredRuntimeTools } from './runtime-preflight'
import {
  assertJournalSafeCheckpoint,
  buildAnypiOperationCorrelationId,
  computeCanonicalInputDigest,
  DurableSessionRecoveryError,
  EMPTY_STEERING_RECOVERY_STATE,
  evaluateSessionRecovery,
  exportPiSessionState,
  inspectPiNativeSession,
  isDurableSessionRecoveryError,
  readPiCompletedTurnResult,
  resolveAnypiRecoveryCapabilities,
  resolveAnypiRecoveryOptions,
  resolveDurableWriterFenceFromEnv,
  restorePiSessionState,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  verifyArtifactBodyIntegrity,
  type AnypiSessionRecoveryOptions,
  type LogicalOperationIdentity,
  type NativeSessionInspection,
  type OpaqueArtifactReference,
  type PendingApprovalRecord,
  type SessionCheckpoint,
  type SessionCheckpointStatus,
  type SessionRecoveryRefusalCode,
  type ToolCallIdentity,
  type TurnIdentity,
} from './session-recovery'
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
  type SteeringTransport,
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

export type RunAnypiOptions = {
  readonly recovery?: AnypiSessionRecoveryOptions
  readonly steeringTransport?: SteeringTransport
  readonly steeringPollIntervalMs?: number
  readonly runPiAgent?: typeof runPiAgent
  readonly prepareRepository?: typeof prepareRepository
  readonly waitForModelEndpoint?: typeof waitForModelEndpoint
  readonly verifyRequiredRuntimeTools?: typeof verifyRequiredRuntimeTools
  readonly now?: () => Date
}

export const runAnypi = async (
  env: NodeJS.ProcessEnv = process.env,
  options: RunAnypiOptions = {},
): Promise<AnypiStatus> => {
  const now = options.now ?? (() => new Date())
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
  const steeringTransport = options.steeringTransport ?? createAnypiSteeringTransport(env)
  const telemetryEnabled = Boolean(steeringTransport || env.AGENT_RUN_UID?.trim())
  const telemetry: AnypiTelemetry | undefined = telemetryEnabled
    ? createAnypiTelemetry({
        model: config.model,
        effort: config.thinkingLevel,
        podName: env.AGENT_RUN_POD_NAME,
        now,
        signal: abortController.signal,
      })
    : undefined
  const steering: AnypiSteeringController | undefined = steeringTransport
    ? createAnypiSteering({
        transport: steeringTransport,
        telemetry,
        signal: abortController.signal,
        pollIntervalMs: options.steeringPollIntervalMs,
      })
    : undefined

  const recovery = options.recovery ?? resolveAnypiRecoveryOptions(env)
  const recoveryFence = recovery ? resolveDurableWriterFenceFromEnv(env, recovery.fence) : null
  const recoveryCapabilities = recovery ? resolveAnypiRecoveryCapabilities(recovery) : null
  const inspectNative = recovery?.inspectNativeSession ?? inspectPiNativeSession
  const runPiAgentImpl = options.runPiAgent ?? runPiAgent
  const prepareRepositoryImpl = options.prepareRepository ?? prepareRepository
  const waitForModelEndpointImpl = options.waitForModelEndpoint ?? waitForModelEndpoint
  const verifyRequiredRuntimeToolsImpl = options.verifyRequiredRuntimeTools ?? verifyRequiredRuntimeTools

  let checkpointRevision: string | null = null
  let checkpointState: SessionCheckpoint | null = null
  let checkpointTurns: TurnIdentity[] = []
  let pendingApprovals: PendingApprovalRecord[] = []
  let currentSessionId: string | undefined
  let activeSessionFile: string | undefined = recovery?.resumeSessionFile
  let currentStateRef: OpaqueArtifactReference | undefined
  let currentResultRef: OpaqueArtifactReference | undefined
  let currentOperation: LogicalOperationIdentity | undefined
  let writerFenceRejected = false
  let reusedTerminalResult = false
  let piText = ''

  const isFenceRejectionCode = (code: SessionRecoveryRefusalCode) =>
    code === 'stale_writer_fence' ||
    code === 'fence_agent_run_mismatch' ||
    code === 'fence_workspace_mismatch' ||
    code === 'provider_mismatch'

  const saveRecoveryCheckpoint = async (
    checkpointStatus: SessionCheckpointStatus,
    patch?: { readonly refusalReason?: SessionRecoveryRefusalCode; readonly signal?: AbortSignal },
  ): Promise<void> => {
    if (!recovery || !recoveryFence || !recoveryCapabilities || writerFenceRejected) return
    const checkpoint: SessionCheckpoint = {
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'anypi',
      fence: recoveryFence,
      ...(currentSessionId ? { conversationId: currentSessionId } : {}),
      status: checkpointStatus,
      ...(currentStateRef ? { stateRef: currentStateRef } : {}),
      ...(currentResultRef ? { resultRef: currentResultRef } : {}),
      ...(currentOperation ? { currentOperation } : {}),
      turns: checkpointTurns,
      steering: steering?.exportRecoveryState() ?? checkpointState?.steering ?? EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals,
      capabilities: recoveryCapabilities,
      updatedAt: now().toISOString(),
      ...(patch?.refusalReason ? { refusalReason: patch.refusalReason } : {}),
    }
    try {
      const saved = await recovery.checkpointStore.save(checkpoint, {
        expectedRevision: checkpointRevision,
        signal: patch?.signal ?? abortController.signal,
      })
      checkpointRevision = saved.revision
      checkpointState = saved.checkpoint
    } catch (error) {
      if (isDurableSessionRecoveryError(error) && isFenceRejectionCode(error.code)) {
        writerFenceRejected = true
      }
      throw error
    }
  }

  const finish = async () => {
    abortController.signal.throwIfAborted()
    await steering?.close()
    if (telemetry) status.telemetry = await telemetry.finish()
    status.status = 'succeeded'
    status.finishedAt = now().toISOString()
    if (recovery && recoveryFence && !reusedTerminalResult) {
      if (recovery.checkpointStore.putResultBlob && currentOperation) {
        currentResultRef = await recovery.checkpointStore.putResultBlob(
          {
            fence: recoveryFence,
            operationId: currentOperation.operationId,
            body: new TextEncoder().encode(
              `${JSON.stringify({
                schemaVersion: 'agents.proompteng.ai/result/v1',
                sessionId: currentSessionId,
                responseText: piText,
                tools: status.tools,
              })}\n`,
            ),
            contentType: 'application/json',
          },
          abortController.signal,
        )
        const latestIdx = checkpointTurns.findLastIndex((turn) => turn.operationId === currentOperation?.operationId)
        if (latestIdx >= 0 && checkpointTurns[latestIdx]) {
          checkpointTurns[latestIdx] = {
            ...checkpointTurns[latestIdx]!,
            resultRef: currentResultRef,
          }
        }
      }
      await saveRecoveryCheckpoint('completed')
    }
    await writeStatus(config.statusPath, status)
    await logger.info(`Anypi finished with status ${status.status}`)
    return status
  }

  if (telemetryEnabled) {
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
  }

  try {
    if (recovery && recoveryFence) {
      const loaded = await recovery.checkpointStore.load(recoveryFence, abortController.signal)
      if (loaded) {
        assertJournalSafeCheckpoint(loaded.checkpoint)
        checkpointRevision = loaded.revision
        checkpointState = loaded.checkpoint
        checkpointTurns = [...loaded.checkpoint.turns]
        pendingApprovals = [...loaded.checkpoint.pendingApprovals]
        currentStateRef = loaded.checkpoint.stateRef
        currentResultRef = loaded.checkpoint.resultRef
        currentOperation = loaded.checkpoint.currentOperation
        if (loaded.checkpoint.conversationId) {
          currentSessionId = loaded.checkpoint.conversationId
          status.sessionId = currentSessionId
        }
        steering?.hydrateRecoveryState(loaded.checkpoint.steering)
      }
    }

    telemetry?.start()
    steering?.start()
    await writeStatus(config.statusPath, status)
    await logger.info(`starting Anypi for ${status.runName ?? 'unknown run'}`)
    await logger.info(`prompt variant: ${status.promptVariant} ${status.promptHash}`)
    if (runSpec.systemPrompt && !config.allowSystemPromptOverride) {
      await logger.info('run systemPrompt ignored because ANYPI_ALLOW_SYSTEM_PROMPT_OVERRIDE is false')
    }
    await verifyRequiredRuntimeToolsImpl(config.requiredTools, config.workspace, logger.info)
    await prepareRepositoryImpl(config, git, logger.info)
    if (recovery && recoveryFence && !checkpointState) {
      await saveRecoveryCheckpoint('idle')
    }
    if (telemetry) {
      telemetry.setDiffReader(await createAnypiWorkspaceDiffReader(config.worktree, abortController.signal))
      await telemetry.refreshDiff(abortController.signal)
    }
    await waitForModelEndpointImpl(config, logger.info, abortController.signal)
    const prompt = buildAgentPrompt(runSpec, config.worktree)
    status.promptChars = prompt.length
    const systemPrompt = config.allowSystemPromptOverride ? runSpec.systemPrompt : undefined

    let turnCounter = 0
    let followUpCounter = 0
    const sessionFiles: string[] = []
    const recordPiResult = async (result: PiRunResult, label?: string) => {
      piText = piText ? `${piText}\n\n${label ? `## ${label}\n` : ''}${result.text}` : result.text
      status.tools = mergeTools(status.tools, result.tools)
      if (result.sessionId) {
        currentSessionId = result.sessionId
        status.sessionId = result.sessionId
      }
      if (result.sessionFile) {
        activeSessionFile = result.sessionFile
        if (!sessionFiles.includes(result.sessionFile)) sessionFiles.push(result.sessionFile)
        status.sessionFile = result.sessionFile
        status.sessionFiles = sessionFiles
      }
    }

    const executeRecoveredPiTurn = async ({
      operationId,
      turnPrompt,
      sessionLabel,
      onTurnStart,
      inProcessPendingDirectiveIds = [],
    }: {
      readonly operationId: string
      readonly turnPrompt: string
      readonly sessionLabel: string
      readonly onTurnStart: () => void
      readonly inProcessPendingDirectiveIds?: readonly string[]
    }): Promise<PiRunResult> => {
      const turnId = `turn-${++turnCounter}`
      if (!recovery || !recoveryFence || !recoveryCapabilities) {
        return runPiAgentImpl(config, turnPrompt, logger.info, {
          sessionLabel,
          systemPrompt,
          steering,
          telemetry,
          turnId,
          abortSignal: abortController.signal,
          onTurnStart,
        })
      }

      if (checkpointState?.steering.paused && !steering) {
        throw new DurableSessionRecoveryError(
          'needs_reconciliation',
          'Recovered AnyPi session is paused without an active steering transport to lift the pause gate',
        )
      }

      const inputDigest = computeCanonicalInputDigest({
        provider: config.provider,
        adapter: 'anypi',
        model: config.model,
        thinkingLevel: config.thinkingLevel,
        worktree: config.worktree,
        operationId,
        prompt: turnPrompt,
      })
      const operation: LogicalOperationIdentity = {
        agentRunUid: recoveryFence.agentRunUid,
        operationId,
        inputDigest,
      }

      let resultBodyVerified = false
      let reusedResult: PiRunResult | undefined
      const matchedCompletedTurn = checkpointState?.turns.findLast(
        (turn) => turn.operationId === operationId && turn.status === 'completed',
      )
      const matchedCurrentOp =
        checkpointState?.currentOperation?.operationId === operationId ? checkpointState.currentOperation : undefined
      const matchingResultRef = matchedCurrentOp
        ? (matchedCompletedTurn?.resultRef ?? checkpointState?.resultRef)
        : matchedCompletedTurn?.resultRef
      const inputDigestMatches =
        (!matchedCurrentOp || matchedCurrentOp.inputDigest === inputDigest) &&
        (!matchedCompletedTurn || matchedCompletedTurn.inputDigest === inputDigest)
      const isCompletedOperation =
        Boolean(matchedCompletedTurn || (matchedCurrentOp && checkpointState?.status === 'completed')) &&
        checkpointState?.status !== 'needs_reconciliation'

      if (isCompletedOperation && inputDigestMatches && matchingResultRef) {
        if (!recovery.checkpointStore.getResultBlob) {
          throw new DurableSessionRecoveryError(
            'missing_result_body',
            `Completed operation ${operationId} cannot verify its result body without getResultBlob`,
          )
        }
        const rawBody = await recovery.checkpointStore.getResultBlob(
          { fence: recoveryFence, ref: matchingResultRef },
          abortController.signal,
        )
        const verifiedBytes = verifyArtifactBodyIntegrity(rawBody, matchingResultRef, 'result')
        let parsedBody: unknown
        try {
          parsedBody = JSON.parse(new TextDecoder().decode(verifiedBytes))
        } catch (error) {
          throw new DurableSessionRecoveryError(
            'result_digest_mismatch',
            `Verified result body for operation ${operationId} is not valid JSON`,
            { cause: error },
          )
        }
        if (
          !parsedBody ||
          typeof parsedBody !== 'object' ||
          typeof (parsedBody as { responseText?: unknown }).responseText !== 'string'
        ) {
          throw new DurableSessionRecoveryError(
            'result_digest_mismatch',
            `Verified result body for operation ${operationId} is missing responseText`,
          )
        }
        const record = parsedBody as { sessionId?: unknown; responseText: string; tools?: unknown }
        reusedResult = {
          text: record.responseText,
          tools: Array.isArray(record.tools) ? record.tools.filter((t): t is string => typeof t === 'string') : [],
          sessionId: typeof record.sessionId === 'string' ? record.sessionId : checkpointState?.conversationId,
          sessionFile: activeSessionFile,
          interrupted: false,
        }
        resultBodyVerified = true
      }

      const candidateConversationId = checkpointState?.conversationId ?? currentSessionId
      let nativeState: NativeSessionInspection | null = null
      if ((candidateConversationId || activeSessionFile) && !resultBodyVerified) {
        if (!recoveryCapabilities.nativeStateInspection) {
          nativeState = {
            provider: 'anypi',
            available: false,
            unavailableReason: 'native_state_inspection_disabled',
            ...(candidateConversationId ? { conversationId: candidateConversationId } : {}),
            sessionExists: false,
            waitingOnApproval: false,
            waitingOnUserInput: false,
            unresolvedToolCallIds: [],
            observedOperationCorrelationIds: [],
          }
        } else {
          if (!activeSessionFile && candidateConversationId && checkpointState?.stateRef) {
            activeSessionFile = await restorePiSessionState({
              sessionDir: config.sessionDir,
              conversationId: candidateConversationId,
              fence: recoveryFence,
              stateRef: checkpointState.stateRef,
              checkpointStore: recovery.checkpointStore,
              signal: abortController.signal,
            })
          }
          if (activeSessionFile) {
            let inspection = await inspectNative({
              sessionFile: activeSessionFile,
              expectedSessionId: candidateConversationId,
              signal: abortController.signal,
            })
            if (!inspection.sessionExists && candidateConversationId && checkpointState?.stateRef) {
              activeSessionFile = await restorePiSessionState({
                sessionDir: config.sessionDir,
                conversationId: candidateConversationId,
                fence: recoveryFence,
                stateRef: checkpointState.stateRef,
                checkpointStore: recovery.checkpointStore,
                signal: abortController.signal,
              })
              inspection = await inspectNative({
                sessionFile: activeSessionFile,
                expectedSessionId: candidateConversationId,
                signal: abortController.signal,
              })
            }
            nativeState = inspection
          } else {
            nativeState = {
              provider: 'anypi',
              available: true,
              ...(candidateConversationId ? { conversationId: candidateConversationId } : {}),
              sessionExists: false,
              threadStatus: 'not_loaded',
              waitingOnApproval: false,
              waitingOnUserInput: false,
              unresolvedToolCallIds: [],
              observedOperationCorrelationIds: [],
            }
          }
        }
      }

      const decision = evaluateSessionRecovery({
        capabilities: recoveryCapabilities,
        fence: recoveryFence,
        operation,
        checkpoint: checkpointState,
        explicitResumeConversationId: currentSessionId ?? (activeSessionFile ? nativeState?.conversationId : undefined),
        nativeState,
        resultBodyVerified,
        canReadAuthoritativeTurnResult: Boolean(activeSessionFile),
        inProcessPendingDirectiveIds,
      })

      if (decision.action === 'refuse') {
        if (isFenceRejectionCode(decision.code)) {
          writerFenceRejected = true
        } else if (decision.canPersistNeedsReconciliation && checkpointState) {
          await saveRecoveryCheckpoint('needs_reconciliation', { refusalReason: decision.code })
        }
        throw new DurableSessionRecoveryError(decision.code, decision.message)
      }

      if (decision.action === 'reuse_completed_result' && reusedResult) {
        reusedTerminalResult = true
        onTurnStart()
        return reusedResult
      }

      if (decision.action === 'reconcile_completed_turn') {
        if (!activeSessionFile) {
          throw new DurableSessionRecoveryError(
            'missing_native_session',
            `Cannot reconcile completed AnyPi turn for ${operationId} without a native session file`,
          )
        }
        const reconciled = await readPiCompletedTurnResult(activeSessionFile, abortController.signal)
        currentSessionId = reconciled.sessionId
        currentOperation = operation
        const matchedIdx = checkpointTurns.findLastIndex((turn) => turn.operationId === operationId)
        if (matchedIdx >= 0 && checkpointTurns[matchedIdx]) {
          checkpointTurns[matchedIdx] = {
            ...checkpointTurns[matchedIdx]!,
            turnId: decision.turnId ?? checkpointTurns[matchedIdx]!.turnId,
            status: 'completed',
            finishedAt: now().toISOString(),
            toolCalls: reconciled.toolCalls,
          }
        }
        await saveRecoveryCheckpoint('idle')
        onTurnStart()
        return {
          text: reconciled.text,
          tools: [...new Set(reconciled.toolCalls.map((tool) => tool.toolName))],
          sessionId: reconciled.sessionId,
          sessionFile: activeSessionFile,
          interrupted: false,
          toolCalls: reconciled.toolCalls,
        }
      }

      const correlationId = buildAnypiOperationCorrelationId(recoveryFence.agentRunUid, operationId)
      const trackedTools = new Map<string, ToolCallIdentity>()
      currentOperation = operation
      const activeTurnIndex = checkpointTurns.length
      checkpointTurns.push({
        operationId,
        inputDigest,
        turnId,
        turnSequence: activeTurnIndex + 1,
        status: 'starting',
        clientCorrelationId: correlationId,
        startedAt: now().toISOString(),
        toolCalls: [],
      })
      await saveRecoveryCheckpoint('starting')

      let result: PiRunResult
      try {
        result = await runPiAgentImpl(config, turnPrompt, logger.info, {
          sessionLabel,
          ...(decision.action === 'resume_turn' && activeSessionFile ? { resumeSessionFile: activeSessionFile } : {}),
          operationMarker: { operationId, inputDigest, turnId, correlationId },
          systemPrompt,
          steering,
          telemetry,
          turnId,
          abortSignal: abortController.signal,
          onSessionReady: async ({ sessionId, sessionFile }) => {
            currentSessionId = sessionId
            status.sessionId = sessionId
            if (sessionFile) activeSessionFile = sessionFile
            if (checkpointTurns[activeTurnIndex]) {
              checkpointTurns[activeTurnIndex] = {
                ...checkpointTurns[activeTurnIndex]!,
                status: 'in_progress',
              }
            }
            await saveRecoveryCheckpoint('running')
          },
          onToolEvent: (tool) => {
            trackedTools.set(tool.toolCallId, tool)
          },
          onTurnStart,
        })
      } catch (error) {
        const currentTools = [...trackedTools.values()]
        const hasUnfinishedTools = currentTools.some(
          (tool) => tool.status === 'in_progress' || tool.status === 'unknown',
        )
        if (checkpointTurns[activeTurnIndex]) {
          checkpointTurns[activeTurnIndex] = {
            ...checkpointTurns[activeTurnIndex]!,
            status: hasUnfinishedTools ? 'unknown' : abortController.signal.aborted ? 'interrupted' : 'failed',
            finishedAt: now().toISOString(),
            toolCalls: currentTools,
          }
        }
        if (activeSessionFile && currentSessionId) {
          const exported = await exportPiSessionState({
            sessionFile: activeSessionFile,
            conversationId: currentSessionId,
            fence: recoveryFence,
            operationId,
            checkpointStore: recovery.checkpointStore,
            signal: abortController.signal,
          }).catch(() => undefined)
          if (exported) currentStateRef = exported
        }
        if (!isDurableSessionRecoveryError(error) || !isFenceRejectionCode(error.code)) {
          await saveRecoveryCheckpoint(
            hasUnfinishedTools ? 'needs_reconciliation' : abortController.signal.aborted ? 'cancelled' : 'failed',
            hasUnfinishedTools ? { refusalReason: 'unresolved_tool_calls' } : undefined,
          ).catch(() => undefined)
        }
        if (hasUnfinishedTools) steering?.seal()
        throw error
      }

      if (result.sessionId) currentSessionId = result.sessionId
      if (result.sessionFile) activeSessionFile = result.sessionFile
      const finalTools = result.toolCalls ? [...result.toolCalls] : [...trackedTools.values()]
      const hasUnfinishedTools = finalTools.some((tool) => tool.status === 'in_progress' || tool.status === 'unknown')
      if (checkpointTurns[activeTurnIndex]) {
        checkpointTurns[activeTurnIndex] = {
          ...checkpointTurns[activeTurnIndex]!,
          status: hasUnfinishedTools ? 'unknown' : result.interrupted ? 'interrupted' : 'completed',
          finishedAt: now().toISOString(),
          toolCalls: finalTools,
        }
      }
      if (activeSessionFile && currentSessionId) {
        const exported = await exportPiSessionState({
          sessionFile: activeSessionFile,
          conversationId: currentSessionId,
          fence: recoveryFence,
          operationId,
          checkpointStore: recovery.checkpointStore,
          signal: abortController.signal,
        })
        if (exported) currentStateRef = exported
      }
      await saveRecoveryCheckpoint(
        hasUnfinishedTools ? 'needs_reconciliation' : 'idle',
        hasUnfinishedTools ? { refusalReason: 'unresolved_tool_calls' } : undefined,
      )
      if (hasUnfinishedTools) {
        steering?.seal()
        throw new DurableSessionRecoveryError(
          'unresolved_tool_calls',
          'AnyPi turn ended with unresolved tool call(s) requiring reconciliation',
        )
      }
      return result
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
          const sessionLabel = `${labelPrefix}-steering-${followUpIndex}`
          const followUpResult = await executeRecoveredPiTurn({
            operationId: sessionLabel,
            turnPrompt: buildSteeringFollowUpPrompt(followUpDirectives, config.worktree),
            sessionLabel,
            inProcessPendingDirectiveIds: followUpDirectives.map((directive) => directive.id),
            onTurnStart: () => {
              started = true
              steering.settle(followUpDirectives, 'applied')
            },
          })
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
      const operationId = turnCounter === 0 ? (recovery?.operationId ?? sessionLabel) : sessionLabel
      try {
        const result = await executeRecoveredPiTurn({
          operationId,
          turnPrompt: effectivePrompt,
          sessionLabel,
          inProcessPendingDirectiveIds: preDirectives.map((directive) => directive.id),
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
    if (isDurableSessionRecoveryError(error)) {
      status.reconciliationReason = error.code
    }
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
