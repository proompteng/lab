import { z } from 'zod'

export const AGENT_RUN_EXECUTION_WORKFLOW_NAME = 'AgentRunExecution' as const
export const AGENT_RUN_MIN_WAIT_DELAY_MS = 1_000
export const AGENT_RUN_MAX_WAIT_DELAY_MS = 300_000

const KUBE_DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const KUBE_DNS_SUBDOMAIN = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/
const AGENT_RUN_UID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const agentRunExecutionInputSchema = z.strictObject({
  namespace: z.string().min(1).max(63).regex(KUBE_DNS_LABEL),
  name: z.string().min(1).max(253).regex(KUBE_DNS_SUBDOMAIN),
  uid: z.string().min(1).max(128).regex(AGENT_RUN_UID),
})
export type AgentRunExecutionInput = z.infer<typeof agentRunExecutionInputSchema>

export const agentRunTerminalPhaseSchema = z.enum(['Succeeded', 'Failed', 'Cancelled'])
export type AgentRunTerminalPhase = z.infer<typeof agentRunTerminalPhaseSchema>

export const agentRunStopReasonSchema = z.enum(['superseded', 'identity_lost'])
export type AgentRunStopReason = z.infer<typeof agentRunStopReasonSchema>

export const agentRunReconcileResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('wait'), delayMs: z.number().finite().nonnegative() }),
  z.strictObject({ outcome: z.literal('completed'), phase: agentRunTerminalPhaseSchema }),
  z.strictObject({ outcome: z.literal('stopped'), reason: agentRunStopReasonSchema }),
])
export type AgentRunReconcileResult = z.infer<typeof agentRunReconcileResultSchema>
export type AgentRunExecutionResult = Exclude<AgentRunReconcileResult, { readonly outcome: 'wait' }>

export type AgentRunReconciler = (input: AgentRunExecutionInput) => Promise<AgentRunReconcileResult>

export const clampAgentRunWaitDelayMs = (delayMs: number): number =>
  Math.min(AGENT_RUN_MAX_WAIT_DELAY_MS, Math.max(AGENT_RUN_MIN_WAIT_DELAY_MS, Math.trunc(delayMs)))
