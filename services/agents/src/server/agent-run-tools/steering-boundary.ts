import { redactInspectionText } from '../../runner-redact'
import type { AgentRunSteeringDirective, SteeringAck } from '../../steering/schema'
import { SteeringError, type RunIdentity } from '../../steering/store'
import type { KubernetesClient } from '../kube-types'
import { createSteeringOperations } from '../v1/steering'
import {
  AgentRunOperationError,
  type ExecutionFence,
  type SteeringAckOperationInput,
  type SteeringPollInput,
} from './contracts'

// Runner-scoped steering boundary only. Operator steering (enqueue / steer_agent_run)
// is intentionally omitted so AgentRun providers cannot inherit operator authority.
export type SteeringRunnerBoundary = {
  poll: (fence: ExecutionFence, input: SteeringPollInput) => Promise<{ directives: AgentRunSteeringDirective[] }>
  ack: (fence: ExecutionFence, input: SteeringAckOperationInput) => Promise<{ directive: AgentRunSteeringDirective }>
}

const toRunIdentity = (fence: ExecutionFence): RunIdentity => ({
  name: fence.agentRun,
  namespace: fence.namespace,
  uid: fence.agentRunUid,
})

const mapSteeringError = (error: unknown): never => {
  if (error instanceof AgentRunOperationError) throw error
  if (error instanceof SteeringError) {
    const status =
      error.status === 400 || error.status === 403 || error.status === 404 || error.status === 409 ? error.status : 502
    const code =
      error.status === 400
        ? 'invalid_arguments'
        : error.status === 403
          ? 'authority_denied'
          : error.status === 409
            ? 'stale_attempt'
            : 'workspace_error'
    throw new AgentRunOperationError(status, code, error.message, undefined, { cause: error })
  }
  throw new AgentRunOperationError(502, 'workspace_error', 'Steering operation could not reach Kubernetes', undefined, {
    cause: error,
  })
}

export const createSteeringRunnerBoundary = (
  kube: Pick<KubernetesClient, 'get' | 'list' | 'logs' | 'createManifest' | 'patch'>,
): SteeringRunnerBoundary => {
  const operations = createSteeringOperations(kube)
  return {
    poll: async (fence, input) => {
      try {
        const directives = await operations.store.list(toRunIdentity(fence), {
          after: input.after,
          podUid: fence.podUid,
        })
        return { directives }
      } catch (error) {
        return mapSteeringError(error)
      }
    },
    ack: async (fence, input) => {
      try {
        const ackPayload: SteeringAck = {
          status: input.status,
          ...(input.note ? { note: redactInspectionText(input.note) } : {}),
        }
        const directive = await operations.store.ack(toRunIdentity(fence), fence.podUid, input.directiveId, ackPayload)
        return { directive }
      } catch (error) {
        return mapSteeringError(error)
      }
    },
  }
}
