import * as restate from '@restatedev/restate-sdk'

import { extractRestateAuthHeaders } from '../auth'
import {
  assertJournalSafePayload,
  computeCanonicalInputDigest,
  deriveApprovalId,
  deriveManagedOperationId,
  JournalPrivacyViolationError,
  MANAGED_WORKFLOW_NAME,
  type ManagedApprovalDecision,
  managedApprovalDecisionSchema,
  type ManagedApprovalEvidence,
  managedApprovalPublishReceiptSchema,
  managedAdvanceFenceReceiptSchema,
  managedApplyReconcileReceiptSchema,
  type ManagedInterruptCommand,
  managedInterruptCommandSchema,
  managedModelStepReceiptSchema,
  type ManagedReconcileResolution,
  managedReconcileResolutionSchema,
  type ManagedResumeCommand,
  managedResumeCommandSchema,
  type ManagedRunInput,
  managedRunInputSchema,
  managedStopReceiptSchema,
  managedToolStepReceiptSchema,
  type ManagedWorkflowOutcome,
  managedWorkflowOutcomeSchema,
  type ManagedWorkflowState,
  managedWorkflowStateSchema,
  type ManagedWriterFence,
  modelLogicalStepId,
  OperationInputConflictError,
} from './contracts'
import type { ManagedExecutionClient } from './http-bridge'

export type ManagedWorkflowStore = {
  state: ManagedWorkflowState
}

export const MANAGED_CANCEL_PROMISE = 'control:cancel'
export const managedPausePromise = (epoch: number) => `control:pause:${epoch}`
export const managedResumePromise = (epoch: number) => `control:resume:${epoch}`
export const managedApprovalPromise = (approvalId: string) => `approval:${approvalId}`
export const managedReconcilePromise = (operationId: string, attemptGeneration: number) =>
  `reconcile:${operationId}:gen-${attemptGeneration}`

const STEP_RETRY_OPTIONS = {
  initialRetryInterval: 500,
  maxRetryInterval: 15_000,
  retryIntervalFactor: 2,
} as const

const raceDurable = <const T extends readonly restate.RestatePromise<unknown>[]>(
  promises: T,
): Promise<Awaited<T[number]>> =>
  promises.every((promise) => restate.isRestatePromise(promise))
    ? restate.RestatePromise.race(promises)
    : (Promise.race(promises) as Promise<Awaited<T[number]>>)

const requireMappedValue = <T>(value: T | undefined, failure: restate.TerminalError | undefined, label: string): T => {
  if (failure) throw failure
  if (value === undefined) {
    throw new restate.TerminalError(`Durable promise ${label} resolved without a value`, { errorCode: 500 })
  }
  return value
}

const mapTerminalErrors = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof restate.TerminalError) throw error
    if (error instanceof OperationInputConflictError) {
      throw new restate.TerminalError(error.message, { errorCode: 409 })
    }
    if (error instanceof JournalPrivacyViolationError) {
      throw new restate.TerminalError(error.message, { errorCode: 400 })
    }
    throw error
  }
}

const persistState = (ctx: restate.WorkflowContext<ManagedWorkflowStore>, state: ManagedWorkflowState) => {
  const validated = assertJournalSafePayload(managedWorkflowStateSchema.parse(state), 'managedWorkflowState')
  ctx.set('state', validated)
}

const finalizeOutcome = (outcome: ManagedWorkflowOutcome): ManagedWorkflowOutcome =>
  assertJournalSafePayload(managedWorkflowOutcomeSchema.parse(outcome), 'managedWorkflowOutcome')

/**
 * Provider-agnostic durable managed execution workflow running on pinned
 * `@restatedev/restate-sdk@1.16.5`.
 *
 * Security & durability invariants:
 * - Workflow key MUST equal immutable AgentRun UID.
 * - No auth material, prompts, model text, reasoning, or tool bodies enter the Restate journal or K/V state.
 * - Per-attempt signed Restate Ed25519 JWT headers are read strictly inside `ctx.run(...)`.
 * - Every model and tool step preserves deterministic `(AgentRun UID, logicalStepId, operationId)` + `inputDigest`.
 * - Live writers are fenced by `(workspaceUid, attemptGeneration)`.
 * - Shared control handlers (`decideApproval`, `interrupt`, `resume`, `reconcileUnknownOutcome`, `status`)
 *   execute concurrently without blocking behind exclusive waits.
 */
export const createManagedAgentRunExecution = ({ client }: { client: ManagedExecutionClient }) =>
  restate.workflow({
    name: MANAGED_WORKFLOW_NAME,
    options: {
      enableLazyState: false,
    },
    handlers: {
      run: async (
        ctx: restate.WorkflowContext<ManagedWorkflowStore>,
        rawInput: ManagedRunInput,
      ): Promise<ManagedWorkflowOutcome> => {
        const parsed = managedRunInputSchema.safeParse(rawInput)
        const invocationId = ctx.request().id
        if (!parsed.success || parsed.data.uid !== ctx.key || !invocationId) {
          throw new restate.TerminalError('Invalid managed AgentRun identity or input', { errorCode: 400 })
        }
        try {
          assertJournalSafePayload(parsed.data, 'managedRunInput')
        } catch (error) {
          throw new restate.TerminalError(
            error instanceof Error ? error.message : 'Input violated journal privacy boundary',
            { errorCode: 400 },
          )
        }
        const input = parsed.data

        const state: ManagedWorkflowState = {
          namespace: input.namespace,
          name: input.name,
          uid: input.uid,
          provider: input.provider,
          workspaceUid: input.workspaceUid,
          attemptGeneration: input.attemptGeneration,
          phase: 'Running',
          step: 0,
          pauseEpoch: 0,
          toolCallsExecuted: 0,
          transcriptRefs: [],
          pendingApproval: null,
          unknownOutcome: null,
          finalOutputRef: null,
          terminalReasonCode: null,
        }
        persistState(ctx, state)

        const makeFence = (): ManagedWriterFence => ({
          namespace: input.namespace,
          name: input.name,
          uid: input.uid,
          workspaceUid: input.workspaceUid,
          attemptGeneration: state.attemptGeneration,
          invocationId,
        })

        const readAuth = () => extractRestateAuthHeaders(ctx.request().attemptHeaders)

        const executeCancel = async (
          command: ManagedInterruptCommand,
          inFlightOperationId?: string,
        ): Promise<ManagedWorkflowOutcome> => {
          const stopReceipt = await ctx.run(
            `control:stop:${command.commandId}`,
            () =>
              mapTerminalErrors(async () => {
                const raw = await client.stopRun(
                  {
                    fence: makeFence(),
                    provider: input.provider,
                    specHash: input.specHash,
                    command,
                    ...(inFlightOperationId ? { inFlightOperationId } : {}),
                  },
                  readAuth(),
                )
                return assertJournalSafePayload(managedStopReceiptSchema.parse(raw), 'stopReceipt')
              }),
            STEP_RETRY_OPTIONS,
          )
          state.pendingApproval = null
          state.unknownOutcome = null

          if (stopReceipt.status === 'fenced') {
            state.phase = 'Stopped'
            state.terminalReasonCode = stopReceipt.reasonCode
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'stopped',
              phase: 'Stopped',
              reasonCode: stopReceipt.reasonCode,
              attemptGeneration: state.attemptGeneration,
            })
          }

          state.attemptGeneration = stopReceipt.fencedGeneration
          if (stopReceipt.status === 'stop_unverified') {
            state.phase = 'NeedsReconciliation'
            state.terminalReasonCode = 'stop_unverified'
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'needs_reconciliation',
              phase: 'NeedsReconciliation',
              reasonCode: 'stop_unverified',
              ...(stopReceipt.inFlightOperationId ? { operationId: stopReceipt.inFlightOperationId } : {}),
              attemptGeneration: stopReceipt.fencedGeneration,
            })
          }

          state.phase = 'Cancelled'
          state.terminalReasonCode = command.reasonCode
          persistState(ctx, state)
          return finalizeOutcome({
            outcome: 'cancelled',
            phase: 'Cancelled',
            reasonCode: command.reasonCode,
            fencedGeneration: stopReceipt.fencedGeneration,
            cleanupVerified: true,
          })
        }

        const checkControls = async (inFlightOperationId?: string): Promise<ManagedWorkflowOutcome | null> => {
          for (;;) {
            const cancelCommand = await ctx.promise<ManagedInterruptCommand>(MANAGED_CANCEL_PROMISE).peek()
            if (cancelCommand) {
              const parsedCancel = managedInterruptCommandSchema.parse(cancelCommand)
              return executeCancel(parsedCancel, inFlightOperationId)
            }

            const nextPauseEpoch = state.pauseEpoch + 1
            const pauseCommand = await ctx.promise<ManagedInterruptCommand>(managedPausePromise(nextPauseEpoch)).peek()
            if (!pauseCommand) return null

            state.pauseEpoch = nextPauseEpoch
            state.phase = 'Paused'
            persistState(ctx, state)

            const winner = await raceDurable([
              ctx
                .promise<ManagedResumeCommand>(managedResumePromise(nextPauseEpoch))
                .get()
                .map((command, failure) => ({
                  kind: 'resume' as const,
                  command: requireMappedValue(command, failure, 'resume'),
                })),
              ctx
                .promise<ManagedInterruptCommand>(MANAGED_CANCEL_PROMISE)
                .get()
                .map((command, failure) => ({
                  kind: 'cancel' as const,
                  command: requireMappedValue(command, failure, 'cancel'),
                })),
            ])

            if (winner.kind === 'cancel') {
              const parsedCancel = managedInterruptCommandSchema.parse(winner.command)
              return executeCancel(parsedCancel, inFlightOperationId)
            }

            const resumeCmd = managedResumeCommandSchema.parse(winner.command)
            if (resumeCmd.pauseEpoch !== nextPauseEpoch || resumeCmd.nextAttemptGeneration <= state.attemptGeneration) {
              throw new restate.TerminalError('Resume command failed pause epoch or generation check', {
                errorCode: 409,
              })
            }

            const advanced = await ctx.run(
              `control:resume:${nextPauseEpoch}:gen-${resumeCmd.nextAttemptGeneration}`,
              () =>
                mapTerminalErrors(async () => {
                  const raw = await client.advanceFenceForResume(
                    {
                      fence: makeFence(),
                      provider: input.provider,
                      specHash: input.specHash,
                      nextAttemptGeneration: resumeCmd.nextAttemptGeneration,
                      authorizationReceiptId: resumeCmd.authorizationReceiptId,
                      actorRef: resumeCmd.actorRef,
                      checkpointRefsToVerify: [input.initialInputRef, ...state.transcriptRefs],
                    },
                    readAuth(),
                  )
                  return assertJournalSafePayload(managedAdvanceFenceReceiptSchema.parse(raw), 'resumeReceipt')
                }),
              STEP_RETRY_OPTIONS,
            )

            if (advanced.status === 'fenced') {
              state.phase = 'Stopped'
              state.terminalReasonCode = advanced.reasonCode
              persistState(ctx, state)
              return finalizeOutcome({
                outcome: 'stopped',
                phase: 'Stopped',
                reasonCode: advanced.reasonCode,
                attemptGeneration: state.attemptGeneration,
              })
            }
            if (advanced.status === 'authority_revoked') {
              state.phase = 'Failed'
              state.terminalReasonCode = advanced.reasonCode
              persistState(ctx, state)
              return finalizeOutcome({
                outcome: 'failed',
                phase: 'Failed',
                reasonCode: advanced.reasonCode,
                attemptGeneration: state.attemptGeneration,
              })
            }
            if (advanced.status === 'checkpoint_unreadable') {
              state.phase = 'NeedsReconciliation'
              state.terminalReasonCode = advanced.reasonCode
              persistState(ctx, state)
              return finalizeOutcome({
                outcome: 'needs_reconciliation',
                phase: 'NeedsReconciliation',
                reasonCode: advanced.reasonCode,
                missingRefId: advanced.missingRefId,
                attemptGeneration: state.attemptGeneration,
              })
            }

            state.attemptGeneration = advanced.attemptGeneration
            state.phase = 'Running'
            persistState(ctx, state)
          }
        }

        for (let step = 1; step <= input.limits.maxSteps; step += 1) {
          const preStepInterrupt = await checkControls()
          if (preStepInterrupt) return preStepInterrupt

          state.step = step
          persistState(ctx, state)

          const logicalStepId = modelLogicalStepId(step)
          const operationId = deriveManagedOperationId(input.uid, logicalStepId)
          const inputDigest = computeCanonicalInputDigest({
            step,
            initialInputRef: input.initialInputRef,
            transcriptRefs: state.transcriptRefs,
          })

          const modelReceipt = await ctx.run(
            `model:${logicalStepId}`,
            () =>
              mapTerminalErrors(async () => {
                const raw = await client.executeModelStep(
                  {
                    fence: makeFence(),
                    provider: input.provider,
                    specHash: input.specHash,
                    step,
                    logicalStepId,
                    operationId,
                    inputDigest,
                    initialInputRef: input.initialInputRef,
                    transcriptRefs: state.transcriptRefs,
                  },
                  readAuth(),
                )
                return assertJournalSafePayload(managedModelStepReceiptSchema.parse(raw), 'modelReceipt')
              }),
            STEP_RETRY_OPTIONS,
          )

          if (modelReceipt.status === 'fenced') {
            state.phase = 'Stopped'
            state.terminalReasonCode = modelReceipt.reasonCode
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'stopped',
              phase: 'Stopped',
              reasonCode: modelReceipt.reasonCode,
              attemptGeneration: state.attemptGeneration,
            })
          }
          if (modelReceipt.status === 'authority_revoked') {
            state.phase = 'Failed'
            state.terminalReasonCode = modelReceipt.reasonCode
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'failed',
              phase: 'Failed',
              reasonCode: modelReceipt.reasonCode,
              attemptGeneration: state.attemptGeneration,
            })
          }
          if (modelReceipt.status === 'checkpoint_unreadable') {
            state.phase = 'NeedsReconciliation'
            state.terminalReasonCode = modelReceipt.reasonCode
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'needs_reconciliation',
              phase: 'NeedsReconciliation',
              reasonCode: modelReceipt.reasonCode,
              missingRefId: modelReceipt.missingRefId,
              attemptGeneration: state.attemptGeneration,
            })
          }

          state.transcriptRefs = [...state.transcriptRefs, modelReceipt.responseRef]
          persistState(ctx, state)

          if (modelReceipt.decision === 'final') {
            const lateCancel = await ctx.promise<ManagedInterruptCommand>(MANAGED_CANCEL_PROMISE).peek()
            if (lateCancel) {
              return executeCancel(managedInterruptCommandSchema.parse(lateCancel))
            }
            state.phase = 'Succeeded'
            state.finalOutputRef = modelReceipt.responseRef
            state.terminalReasonCode = 'completed'
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'completed',
              phase: 'Succeeded',
              finalOutputRef: modelReceipt.responseRef,
              stepsCompleted: step,
              toolCallsExecuted: state.toolCallsExecuted,
              attemptGeneration: state.attemptGeneration,
            })
          }

          if (state.toolCallsExecuted + modelReceipt.toolCalls.length > input.limits.maxToolCalls) {
            state.phase = 'Failed'
            state.terminalReasonCode = 'tool_budget_exceeded'
            persistState(ctx, state)
            return finalizeOutcome({
              outcome: 'failed',
              phase: 'Failed',
              reasonCode: 'tool_budget_exceeded',
              attemptGeneration: state.attemptGeneration,
            })
          }

          for (const call of modelReceipt.toolCalls) {
            const preToolInterrupt = await checkControls(call.operationId)
            if (preToolInterrupt) return preToolInterrupt

            let approvalEvidence: ManagedApprovalEvidence | undefined
            if (call.requiresApproval) {
              const approvalId = deriveApprovalId(input.uid, call.operationId, call.inputDigest)
              const published = await ctx.run(
                `approval-publish:${call.logicalStepId}`,
                () =>
                  mapTerminalErrors(async () => {
                    const raw = await client.publishApproval(
                      {
                        fence: makeFence(),
                        provider: input.provider,
                        specHash: input.specHash,
                        approvalId,
                        call,
                        timeoutMs: input.limits.approvalTimeoutMs,
                      },
                      readAuth(),
                    )
                    return assertJournalSafePayload(
                      managedApprovalPublishReceiptSchema.parse(raw),
                      'approvalPublishReceipt',
                    )
                  }),
                STEP_RETRY_OPTIONS,
              )

              if (published.status === 'fenced') {
                state.phase = 'Stopped'
                state.terminalReasonCode = published.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'stopped',
                  phase: 'Stopped',
                  reasonCode: published.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }
              if (published.status === 'authority_revoked') {
                state.phase = 'Failed'
                state.terminalReasonCode = published.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'failed',
                  phase: 'Failed',
                  reasonCode: published.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }

              state.phase = 'WaitingApproval'
              state.pendingApproval = {
                approvalId,
                operationId: call.operationId,
                logicalStepId: call.logicalStepId,
                toolName: call.toolName,
                effectClass: call.effectClass,
                inputDigest: call.inputDigest,
                inputRef: call.inputRef,
                attemptGeneration: state.attemptGeneration,
              }
              persistState(ctx, state)

              const approvalRace = await raceDurable([
                ctx
                  .promise<ManagedApprovalDecision>(managedApprovalPromise(approvalId))
                  .get()
                  .map((decision, failure) => ({
                    kind: 'decision' as const,
                    decision: requireMappedValue(decision, failure, 'approval'),
                  })),
                ctx
                  .promise<ManagedInterruptCommand>(MANAGED_CANCEL_PROMISE)
                  .get()
                  .map((command, failure) => ({
                    kind: 'cancel' as const,
                    command: requireMappedValue(command, failure, 'cancel'),
                  })),
                ctx
                  .sleep(input.limits.approvalTimeoutMs, `approval-timeout:${call.logicalStepId}`)
                  .map((_, failure) => {
                    if (failure) throw failure
                    return { kind: 'timeout' as const }
                  }),
              ])

              state.pendingApproval = null
              if (approvalRace.kind === 'cancel') {
                return executeCancel(managedInterruptCommandSchema.parse(approvalRace.command), call.operationId)
              }

              if (approvalRace.kind === 'timeout' || approvalRace.decision.decision === 'denied') {
                const denialReason = approvalRace.kind === 'timeout' ? 'approval_expired' : 'approval_denied'
                const authReceiptId =
                  approvalRace.kind === 'decision' ? approvalRace.decision.authorizationReceiptId : undefined
                const deniedReceipt = await ctx.run(
                  `tool-denied:${call.logicalStepId}`,
                  () =>
                    mapTerminalErrors(async () => {
                      const raw = await client.recordDeniedTool(
                        {
                          fence: makeFence(),
                          provider: input.provider,
                          specHash: input.specHash,
                          call,
                          reasonCode: denialReason,
                          approvalId,
                          ...(authReceiptId ? { authorizationReceiptId: authReceiptId } : {}),
                        },
                        readAuth(),
                      )
                      return assertJournalSafePayload(managedToolStepReceiptSchema.parse(raw), 'toolDeniedReceipt')
                    }),
                  STEP_RETRY_OPTIONS,
                )

                if (deniedReceipt.status === 'fenced') {
                  state.phase = 'Stopped'
                  state.terminalReasonCode = deniedReceipt.reasonCode
                  persistState(ctx, state)
                  return finalizeOutcome({
                    outcome: 'stopped',
                    phase: 'Stopped',
                    reasonCode: deniedReceipt.reasonCode,
                    attemptGeneration: state.attemptGeneration,
                  })
                }
                if (deniedReceipt.status === 'authority_revoked') {
                  state.phase = 'Failed'
                  state.terminalReasonCode = deniedReceipt.reasonCode
                  persistState(ctx, state)
                  return finalizeOutcome({
                    outcome: 'failed',
                    phase: 'Failed',
                    reasonCode: deniedReceipt.reasonCode,
                    attemptGeneration: state.attemptGeneration,
                  })
                }
                if (deniedReceipt.status === 'checkpoint_unreadable') {
                  state.phase = 'NeedsReconciliation'
                  state.terminalReasonCode = deniedReceipt.reasonCode
                  persistState(ctx, state)
                  return finalizeOutcome({
                    outcome: 'needs_reconciliation',
                    phase: 'NeedsReconciliation',
                    reasonCode: deniedReceipt.reasonCode,
                    missingRefId: deniedReceipt.missingRefId,
                    attemptGeneration: state.attemptGeneration,
                  })
                }
                if (deniedReceipt.status !== 'denied') {
                  throw new restate.TerminalError('Unexpected receipt recording denied tool call', { errorCode: 500 })
                }

                state.phase = 'Running'
                state.transcriptRefs = [...state.transcriptRefs, deniedReceipt.resultRef]
                state.toolCallsExecuted += 1
                persistState(ctx, state)
                continue
              }

              const parsedDecision = managedApprovalDecisionSchema.parse(approvalRace.decision)
              if (
                parsedDecision.approvalId !== approvalId ||
                parsedDecision.operationId !== call.operationId ||
                parsedDecision.inputDigest !== call.inputDigest ||
                parsedDecision.attemptGeneration !== state.attemptGeneration
              ) {
                throw new restate.TerminalError('Approval decision did not match pending tool operation', {
                  errorCode: 409,
                })
              }
              approvalEvidence = {
                approvalId: parsedDecision.approvalId,
                authorizationReceiptId: parsedDecision.authorizationReceiptId,
                actorRef: parsedDecision.actorRef,
                decidedAt: parsedDecision.decidedAt,
                attemptGeneration: parsedDecision.attemptGeneration,
              }
              state.phase = 'Running'
              persistState(ctx, state)
            }

            // Execute tool step. If an operator explicitly resolves an unknown outcome via
            // confirm_not_started_retry, re-execute at the incremented generation with the
            // EXACT SAME logical operationId and inputDigest.
            for (let dispatchPass = 0; ; dispatchPass += 1) {
              const journalStepName =
                dispatchPass === 0
                  ? `tool:${call.logicalStepId}`
                  : `tool:${call.logicalStepId}:gen-${state.attemptGeneration}`
              const toolReceipt = await ctx.run(
                journalStepName,
                () =>
                  mapTerminalErrors(async () => {
                    const raw = await client.executeToolStep(
                      {
                        fence: makeFence(),
                        provider: input.provider,
                        specHash: input.specHash,
                        step,
                        call,
                        ...(approvalEvidence ? { approvalEvidence } : {}),
                      },
                      readAuth(),
                    )
                    return assertJournalSafePayload(managedToolStepReceiptSchema.parse(raw), 'toolReceipt')
                  }),
                STEP_RETRY_OPTIONS,
              )

              if (toolReceipt.status === 'completed' || toolReceipt.status === 'denied') {
                state.transcriptRefs = [...state.transcriptRefs, toolReceipt.resultRef]
                state.toolCallsExecuted += 1
                persistState(ctx, state)
                break
              }
              if (toolReceipt.status === 'fenced') {
                state.phase = 'Stopped'
                state.terminalReasonCode = toolReceipt.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'stopped',
                  phase: 'Stopped',
                  reasonCode: toolReceipt.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }
              if (toolReceipt.status === 'authority_revoked') {
                state.phase = 'Failed'
                state.terminalReasonCode = toolReceipt.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'failed',
                  phase: 'Failed',
                  reasonCode: toolReceipt.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }
              if (toolReceipt.status === 'checkpoint_unreadable') {
                state.phase = 'NeedsReconciliation'
                state.terminalReasonCode = toolReceipt.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'needs_reconciliation',
                  phase: 'NeedsReconciliation',
                  reasonCode: toolReceipt.reasonCode,
                  missingRefId: toolReceipt.missingRefId,
                  attemptGeneration: state.attemptGeneration,
                })
              }

              // Unknown write outcome: block dependent work immediately and NEVER blindly repeat.
              state.phase = 'NeedsReconciliation'
              state.unknownOutcome = {
                operationId: call.operationId,
                logicalStepId: call.logicalStepId,
                toolName: call.toolName,
                effectClass: call.effectClass,
                inputDigest: call.inputDigest,
                attemptGeneration: state.attemptGeneration,
                reasonCode: toolReceipt.reasonCode,
              }
              persistState(ctx, state)

              if (input.limits.reconciliationWaitMs === 0) {
                state.terminalReasonCode = 'unknown_write_outcome'
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'needs_reconciliation',
                  phase: 'NeedsReconciliation',
                  reasonCode: 'unknown_write_outcome',
                  operationId: call.operationId,
                  attemptGeneration: state.attemptGeneration,
                })
              }

              const reconcileRace = await raceDurable([
                ctx
                  .promise<ManagedReconcileResolution>(
                    managedReconcilePromise(call.operationId, state.attemptGeneration),
                  )
                  .get()
                  .map((resolution, failure) => ({
                    kind: 'resolution' as const,
                    resolution: requireMappedValue(resolution, failure, 'reconcile'),
                  })),
                ctx
                  .promise<ManagedInterruptCommand>(MANAGED_CANCEL_PROMISE)
                  .get()
                  .map((command, failure) => ({
                    kind: 'cancel' as const,
                    command: requireMappedValue(command, failure, 'cancel'),
                  })),
                ctx
                  .sleep(input.limits.reconciliationWaitMs, `reconcile-timeout:${call.logicalStepId}`)
                  .map((_, failure) => {
                    if (failure) throw failure
                    return { kind: 'timeout' as const }
                  }),
              ])

              if (reconcileRace.kind === 'cancel') {
                return executeCancel(managedInterruptCommandSchema.parse(reconcileRace.command), call.operationId)
              }
              if (reconcileRace.kind === 'timeout') {
                state.terminalReasonCode = 'unknown_write_outcome'
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'needs_reconciliation',
                  phase: 'NeedsReconciliation',
                  reasonCode: 'unknown_write_outcome',
                  operationId: call.operationId,
                  attemptGeneration: state.attemptGeneration,
                })
              }

              const resolution = managedReconcileResolutionSchema.parse(reconcileRace.resolution)
              if (
                resolution.operationId !== call.operationId ||
                resolution.inputDigest !== call.inputDigest ||
                resolution.attemptGeneration !== state.attemptGeneration ||
                resolution.nextAttemptGeneration <= state.attemptGeneration
              ) {
                throw new restate.TerminalError('Reconciliation resolution failed operation or generation checks', {
                  errorCode: 409,
                })
              }

              const applied = await ctx.run(
                `reconcile-apply:${call.logicalStepId}:gen-${resolution.nextAttemptGeneration}`,
                () =>
                  mapTerminalErrors(async () => {
                    const raw = await client.applyReconcileResolution(
                      {
                        fence: makeFence(),
                        provider: input.provider,
                        specHash: input.specHash,
                        call,
                        resolution,
                      },
                      readAuth(),
                    )
                    return assertJournalSafePayload(
                      managedApplyReconcileReceiptSchema.parse(raw),
                      'applyReconcileReceipt',
                    )
                  }),
                STEP_RETRY_OPTIONS,
              )

              if (applied.status === 'fenced') {
                state.phase = 'Stopped'
                state.unknownOutcome = null
                state.terminalReasonCode = applied.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'stopped',
                  phase: 'Stopped',
                  reasonCode: applied.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }
              if (applied.status === 'authority_revoked') {
                state.phase = 'Failed'
                state.unknownOutcome = null
                state.terminalReasonCode = applied.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'failed',
                  phase: 'Failed',
                  reasonCode: applied.reasonCode,
                  attemptGeneration: state.attemptGeneration,
                })
              }
              if (applied.status === 'checkpoint_unreadable') {
                state.phase = 'NeedsReconciliation'
                state.terminalReasonCode = applied.reasonCode
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'needs_reconciliation',
                  phase: 'NeedsReconciliation',
                  reasonCode: applied.reasonCode,
                  operationId: call.operationId,
                  missingRefId: applied.missingRefId,
                  attemptGeneration: state.attemptGeneration,
                })
              }

              state.attemptGeneration = applied.attemptGeneration
              state.unknownOutcome = null

              if (applied.status === 'aborted') {
                state.phase = 'Failed'
                state.terminalReasonCode = 'reconciliation_aborted'
                persistState(ctx, state)
                return finalizeOutcome({
                  outcome: 'failed',
                  phase: 'Failed',
                  reasonCode: 'reconciliation_aborted',
                  attemptGeneration: applied.attemptGeneration,
                })
              }

              if (applied.status === 'adopted') {
                state.phase = 'Running'
                state.transcriptRefs = [...state.transcriptRefs, applied.resultRef]
                state.toolCallsExecuted += 1
                persistState(ctx, state)
                break
              }

              // retry_allowed: operator confirmed not_started; advance approval generation if applicable and retry same operationId.
              state.phase = 'Running'
              if (call.requiresApproval) {
                approvalEvidence = {
                  approvalId: deriveApprovalId(input.uid, call.operationId, call.inputDigest),
                  authorizationReceiptId: resolution.authorizationReceiptId,
                  actorRef: resolution.actorRef,
                  decidedAt: resolution.decidedAt,
                  attemptGeneration: applied.attemptGeneration,
                }
              }
              persistState(ctx, state)
            }
          }
        }

        state.phase = 'Failed'
        state.terminalReasonCode = 'max_steps_exceeded'
        persistState(ctx, state)
        return finalizeOutcome({
          outcome: 'failed',
          phase: 'Failed',
          reasonCode: 'max_steps_exceeded',
          attemptGeneration: state.attemptGeneration,
        })
      },

      decideApproval: async (
        ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
        rawDecision: ManagedApprovalDecision,
      ) => {
        const parsed = managedApprovalDecisionSchema.safeParse(rawDecision)
        if (!parsed.success) {
          throw new restate.TerminalError('Invalid managed approval decision payload', { errorCode: 400 })
        }
        const decision = assertJournalSafePayload(parsed.data, 'approvalDecision')
        const state = await ctx.get('state')
        const promise = ctx.promise<ManagedApprovalDecision>(managedApprovalPromise(decision.approvalId))
        const existing = await promise.peek()
        if (existing) {
          if (
            existing.operationId === decision.operationId &&
            existing.inputDigest === decision.inputDigest &&
            existing.decision === decision.decision &&
            existing.authorizationReceiptId === decision.authorizationReceiptId &&
            existing.attemptGeneration === decision.attemptGeneration
          ) {
            return { accepted: true as const, duplicate: true as const, approvalId: decision.approvalId }
          }
          throw new restate.TerminalError('Conflicting approval decision already recorded', { errorCode: 409 })
        }
        const pending = state?.pendingApproval
        if (
          !state ||
          state.phase !== 'WaitingApproval' ||
          !pending ||
          pending.approvalId !== decision.approvalId ||
          pending.operationId !== decision.operationId ||
          pending.inputDigest !== decision.inputDigest ||
          pending.attemptGeneration !== decision.attemptGeneration
        ) {
          throw new restate.TerminalError('No matching pending approval for this operation', { errorCode: 409 })
        }
        await promise.resolve(decision)
        return { accepted: true as const, duplicate: false as const, approvalId: decision.approvalId }
      },

      interrupt: async (
        ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
        rawCommand: ManagedInterruptCommand,
      ) => {
        const parsed = managedInterruptCommandSchema.safeParse(rawCommand)
        if (!parsed.success) {
          throw new restate.TerminalError('Invalid managed interrupt command payload', { errorCode: 400 })
        }
        const command = assertJournalSafePayload(parsed.data, 'interruptCommand')
        const promiseName =
          command.mode === 'cancel'
            ? MANAGED_CANCEL_PROMISE
            : managedPausePromise(((await ctx.get('state'))?.pauseEpoch ?? 0) + 1)
        const promise = ctx.promise<ManagedInterruptCommand>(promiseName)
        const existing = await promise.peek()
        if (existing) {
          if (existing.commandId === command.commandId && existing.mode === command.mode) {
            return {
              accepted: true as const,
              duplicate: true as const,
              commandId: command.commandId,
              mode: command.mode,
            }
          }
          throw new restate.TerminalError('Conflicting interrupt command already recorded', { errorCode: 409 })
        }
        await promise.resolve(command)
        return {
          accepted: true as const,
          duplicate: false as const,
          commandId: command.commandId,
          mode: command.mode,
        }
      },

      resume: async (ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>, rawCommand: ManagedResumeCommand) => {
        const parsed = managedResumeCommandSchema.safeParse(rawCommand)
        if (!parsed.success) {
          throw new restate.TerminalError('Invalid managed resume command payload', { errorCode: 400 })
        }
        const command = assertJournalSafePayload(parsed.data, 'resumeCommand')
        const promise = ctx.promise<ManagedResumeCommand>(managedResumePromise(command.pauseEpoch))
        const existing = await promise.peek()
        if (existing) {
          if (
            existing.commandId === command.commandId &&
            existing.nextAttemptGeneration === command.nextAttemptGeneration
          ) {
            return {
              accepted: true as const,
              duplicate: true as const,
              commandId: command.commandId,
              nextAttemptGeneration: command.nextAttemptGeneration,
            }
          }
          throw new restate.TerminalError('Conflicting resume command already recorded', { errorCode: 409 })
        }
        const state = await ctx.get('state')
        if (
          !state ||
          state.phase !== 'Paused' ||
          state.pauseEpoch !== command.pauseEpoch ||
          command.nextAttemptGeneration <= state.attemptGeneration
        ) {
          throw new restate.TerminalError('Run is not paused at the requested epoch or generation did not advance', {
            errorCode: 409,
          })
        }
        await promise.resolve(command)
        return {
          accepted: true as const,
          duplicate: false as const,
          commandId: command.commandId,
          nextAttemptGeneration: command.nextAttemptGeneration,
        }
      },

      reconcileUnknownOutcome: async (
        ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>,
        rawResolution: ManagedReconcileResolution,
      ) => {
        const parsed = managedReconcileResolutionSchema.safeParse(rawResolution)
        if (!parsed.success) {
          throw new restate.TerminalError('Invalid reconciliation resolution payload', { errorCode: 400 })
        }
        const resolution = assertJournalSafePayload(parsed.data, 'reconcileResolution')
        const promise = ctx.promise<ManagedReconcileResolution>(
          managedReconcilePromise(resolution.operationId, resolution.attemptGeneration),
        )
        const existing = await promise.peek()
        if (existing) {
          if (
            existing.action === resolution.action &&
            existing.inputDigest === resolution.inputDigest &&
            existing.attemptGeneration === resolution.attemptGeneration &&
            existing.authorizationReceiptId === resolution.authorizationReceiptId &&
            existing.nextAttemptGeneration === resolution.nextAttemptGeneration
          ) {
            return {
              accepted: true as const,
              duplicate: true as const,
              operationId: resolution.operationId,
            }
          }
          throw new restate.TerminalError('Conflicting reconciliation resolution already recorded', {
            errorCode: 409,
          })
        }
        const state = await ctx.get('state')
        const unknown = state?.unknownOutcome
        if (
          !state ||
          state.phase !== 'NeedsReconciliation' ||
          !unknown ||
          unknown.operationId !== resolution.operationId ||
          unknown.inputDigest !== resolution.inputDigest ||
          unknown.attemptGeneration !== resolution.attemptGeneration ||
          resolution.nextAttemptGeneration <= state.attemptGeneration
        ) {
          throw new restate.TerminalError('No matching unknown-outcome operation awaiting reconciliation', {
            errorCode: 409,
          })
        }
        await promise.resolve(resolution)
        return {
          accepted: true as const,
          duplicate: false as const,
          operationId: resolution.operationId,
        }
      },

      status: async (ctx: restate.WorkflowSharedContext<ManagedWorkflowStore>) => {
        const state = await ctx.get('state')
        return state ? assertJournalSafePayload(state, 'statusRead') : null
      },
    },
  })
