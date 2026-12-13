import * as restate from '@restatedev/restate-sdk'
import { z } from 'zod'

import { steeringNamespaceSchema, steeringRunNameSchema } from '../../steering/schema'

const identity = z.strictObject({
  namespace: steeringNamespaceSchema,
  name: steeringRunNameSchema,
  uid: z.uuid(),
})

export type AgentRunExecutionIdentity = z.infer<typeof identity>

export type AgentRunExecutionDecision =
  | { outcome: 'wait'; delayMs: number }
  | { outcome: 'completed'; phase: 'Succeeded' | 'Failed' | 'Cancelled' }
  | { outcome: 'stopped'; reason: 'identity_lost' | 'superseded' }

export const createAgentRunExecution = ({
  reconcile,
}: {
  reconcile: (run: AgentRunExecutionIdentity, invocationId: string) => Promise<AgentRunExecutionDecision>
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
          const result = await ctx.run('reconcile', () => reconcile(parsed.data, invocationId), {
            initialRetryInterval: 500,
            maxRetryInterval: 15000,
            retryIntervalFactor: 2,
          })
          if (result.outcome !== 'wait') return result
          if (!Number.isSafeInteger(result.delayMs)) throw new restate.TerminalError('Invalid retry delay')
          await ctx.sleep(Math.max(1000, Math.min(300000, result.delayMs)))
        }
      },
    },
  })
