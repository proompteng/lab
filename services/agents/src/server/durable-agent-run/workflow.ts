import * as restate from '@restatedev/restate-sdk'
import { z } from 'zod'

import { steeringNamespaceSchema, steeringRunNameSchema } from '../../steering/schema'
import { extractRestateAuthHeaders, type RestateAttemptAuth } from './auth'

const identity = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
})

export const DURABLE_NEEDS_RECONCILIATION_REASONS = [
  'InterruptedTurnNeedsReconciliation',
  'UnknownWriteOutcome',
  'NoCommittedCheckpoint',
  'CheckpointBodyMissing',
  'CheckpointInputConflict',
  'OperationIdentityMismatch',
  'StopProofUnavailable',
  'AttemptFenceConflict',
  'RecoveryBudgetExhausted',
  'WorkspaceBindingBroken',
] as const

export type DurableNeedsReconciliationReason = (typeof DURABLE_NEEDS_RECONCILIATION_REASONS)[number]

export const agentRunExecutionDecisionSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('wait'), delayMs: z.number().int().min(1) }),
  z.strictObject({ outcome: z.literal('completed'), phase: z.enum(['Succeeded', 'Failed', 'Cancelled']) }),
  z.strictObject({
    outcome: z.literal('needs_reconciliation'),
    reason: z.enum(DURABLE_NEEDS_RECONCILIATION_REASONS),
  }),
  z.strictObject({ outcome: z.literal('stopped'), reason: z.enum(['identity_lost', 'superseded']) }),
])

export type AgentRunExecutionIdentity = z.infer<typeof identity>
export type AgentRunExecutionDecision = z.infer<typeof agentRunExecutionDecisionSchema>

export const createAgentRunExecution = ({
  reconcile,
}: {
  reconcile: (
    run: AgentRunExecutionIdentity,
    invocationId: string,
    auth: RestateAttemptAuth | null,
  ) => Promise<AgentRunExecutionDecision>
}) =>
  restate.workflow({
    name: 'AgentRunExecution',
    handlers: {
      run: async (ctx: restate.WorkflowContext, input: AgentRunExecutionIdentity) => {
        const parsed = identity.safeParse(input)
        const invocationId = ctx.request().id
        if (!parsed.success || parsed.data.uid !== ctx.key || !invocationId) {
          throw new restate.TerminalError('Invalid AgentRun identity', { errorCode: 400 })
        }
        for (;;) {
          // Read per-attempt signed Restate headers inside ctx.run so tokens never enter the journal.
          const result = await ctx.run(
            'reconcile',
            () => reconcile(parsed.data, invocationId, extractRestateAuthHeaders(ctx.request().attemptHeaders)),
            {
              initialRetryInterval: 500,
              maxRetryInterval: 15000,
              retryIntervalFactor: 2,
            },
          )
          const decision = agentRunExecutionDecisionSchema.safeParse(result)
          if (!decision.success) throw new restate.TerminalError('Invalid execution decision')
          if (decision.data.outcome !== 'wait') return decision.data
          if (!Number.isSafeInteger(decision.data.delayMs)) throw new restate.TerminalError('Invalid retry delay')
          await ctx.sleep(Math.max(1000, Math.min(300000, decision.data.delayMs)))
        }
      },
    },
  })
