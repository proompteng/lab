import * as restate from '@restatedev/restate-sdk'

import {
  AGENT_RUN_EXECUTION_WORKFLOW_NAME,
  agentRunExecutionInputSchema,
  agentRunReconcileResultSchema,
  clampAgentRunWaitDelayMs,
  type AgentRunExecutionInput,
  type AgentRunExecutionResult,
  type AgentRunReconcileResult,
  type AgentRunReconciler,
} from './contract'

const RECONCILE_RUN_OPTIONS: restate.RunOptions<AgentRunReconcileResult> = {
  initialRetryInterval: 500,
  maxRetryInterval: 5_000,
  retryIntervalFactor: 2,
}

const parseReconcileResult = (raw: unknown): AgentRunReconcileResult => {
  const parsed = agentRunReconcileResultSchema.safeParse(raw)
  if (!parsed.success) {
    throw new restate.TerminalError('Invalid AgentRun reconcile result', { errorCode: 500 })
  }
  return parsed.data
}

export const createAgentRunExecution = (reconcile: AgentRunReconciler) =>
  restate.workflow({
    name: AGENT_RUN_EXECUTION_WORKFLOW_NAME,
    options: { enableLazyState: false },
    handlers: {
      run: async (ctx: restate.WorkflowContext, rawInput: AgentRunExecutionInput): Promise<AgentRunExecutionResult> => {
        const parsedInput = agentRunExecutionInputSchema.safeParse(rawInput)
        if (!parsedInput.success) {
          throw new restate.TerminalError('Invalid AgentRunExecution input', { errorCode: 400 })
        }
        const input = parsedInput.data
        if (ctx.key !== input.uid) {
          throw new restate.TerminalError('AgentRunExecution workflow key must equal input.uid', { errorCode: 400 })
        }

        for (let step = 0; ; step += 1) {
          const replayed = await ctx.run(
            `reconcile-${step}`,
            async () => parseReconcileResult(await reconcile(input)),
            RECONCILE_RUN_OPTIONS,
          )
          const result = parseReconcileResult(replayed)
          if (result.outcome !== 'wait') return result
          await ctx.sleep(clampAgentRunWaitDelayMs(result.delayMs))
        }
      },
    },
  })

export type AgentRunExecutionWorkflow = ReturnType<typeof createAgentRunExecution>
export * from './contract'
