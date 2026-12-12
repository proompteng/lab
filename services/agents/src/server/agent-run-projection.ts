import { asString, readNested } from './primitives'
import type { AgentRunRecord } from './v1/agent-run-store'

export const terminalPhase = (phase: string | null) =>
  phase !== null && ['succeeded', 'failed', 'cancelled'].includes(phase.toLowerCase())

type Observation = { kind: 'Missing' } | { kind: 'Observed'; resource: Record<string, unknown> }
type Transition = { kind: 'Retain' } | { kind: 'Project'; status: string } | { kind: 'Conflict'; message: string }

export const projectAgentRun = (record: AgentRunRecord, observation: Observation): Transition => {
  const uid = asString(readNested(record.payload, ['resource', 'metadata', 'uid']))
  const cancellationUid = asString(readNested(record.payload, ['cancellation', 'uid']))
  const expected = uid ?? cancellationUid
  const observed =
    observation.kind === 'Observed' ? asString(readNested(observation.resource, ['metadata', 'uid'])) : null
  if (
    (record.payload.cancellation && (!cancellationUid || (uid && uid !== cancellationUid))) ||
    (observation.kind === 'Observed' && (!expected || observed !== expected))
  ) {
    return { kind: 'Conflict', message: 'AgentRun resource identity no longer matches its projection' }
  }
  if (['needs_iteration', 'needs_human'].includes(record.status)) return { kind: 'Retain' }
  if (observation.kind === 'Missing') {
    if (!record.externalRunId || !uid || terminalPhase(record.status)) return { kind: 'Retain' }
    return { kind: 'Project', status: cancellationUid ? 'Cancelled' : 'Unknown' }
  }
  const phase = asString(readNested(observation.resource, ['status', 'phase']))
  if (terminalPhase(record.status) && phase !== record.status) {
    if (!terminalPhase(phase)) return { kind: 'Retain' }
    if (
      record.status !== 'Cancelled' ||
      !cancellationUid ||
      readNested(record.payload, ['resource', 'status', 'phase']) === 'Cancelled'
    ) {
      return { kind: 'Conflict', message: 'AgentRun terminal outcomes disagree' }
    }
  }
  if (record.payload.cancellation && !terminalPhase(phase)) return { kind: 'Project', status: 'Cancelling' }
  return phase ? { kind: 'Project', status: phase } : { kind: 'Retain' }
}
