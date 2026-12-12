import { asString, readNested } from './primitives'
import type { AgentRunRecord } from './v1/agent-run-store'

export const terminalPhase = (phase: string | null) =>
  phase !== null && ['succeeded', 'failed', 'cancelled'].includes(phase.toLowerCase())

type Observation = { kind: 'Missing' } | { kind: 'Observed' | 'Deleted'; resource: Record<string, unknown> }
type Transition =
  | { kind: 'Retain' }
  | { kind: 'Project' | 'StatusOnly'; status: string }
  | { kind: 'Conflict'; message: string }

export const projectAgentRun = (record: AgentRunRecord, observation: Observation): Transition => {
  const uid = asString(readNested(record.payload, ['resource', 'metadata', 'uid']))
  const cancellationUid = asString(readNested(record.payload, ['cancellation', 'uid']))
  const expected = uid ?? cancellationUid
  const observed =
    observation.kind !== 'Missing' ? asString(readNested(observation.resource, ['metadata', 'uid'])) : null
  if (
    (record.payload.cancellation && (!cancellationUid || (uid && uid !== cancellationUid))) ||
    (observation.kind !== 'Missing' && (!expected || observed !== expected))
  ) {
    return { kind: 'Conflict', message: 'AgentRun resource identity no longer matches its projection' }
  }
  if (['needs_iteration', 'needs_human'].includes(record.status)) return { kind: 'Retain' }
  const phase = observation.kind === 'Missing' ? null : asString(readNested(observation.resource, ['status', 'phase']))
  const receipt = record.receiptPhase
  if (receipt && terminalPhase(receipt)) {
    if ((terminalPhase(record.status) && record.status !== receipt) || (terminalPhase(phase) && phase !== receipt)) {
      return { kind: 'Conflict', message: 'AgentRun terminal outcomes disagree' }
    }
    if (!terminalPhase(phase))
      return record.status === receipt ? { kind: 'Retain' } : { kind: 'StatusOnly', status: receipt }
  }
  if (observation.kind === 'Missing' || (observation.kind === 'Deleted' && !terminalPhase(phase))) {
    if (!record.externalRunId || !uid || terminalPhase(record.status)) return { kind: 'Retain' }
    return { kind: 'StatusOnly', status: cancellationUid ? 'Cancelled' : 'Unknown' }
  }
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
