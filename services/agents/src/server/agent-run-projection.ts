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
  const receipt = record.receiptPhase ?? null
  const observedTerminal = terminalPhase(phase) ? phase : null
  const recordedTerminal = terminalPhase(receipt) ? receipt : null
  const outcome = observedTerminal ?? recordedTerminal
  if (outcome) {
    const inferredCancellation =
      record.status === 'Cancelled' &&
      cancellationUid === uid &&
      uid !== null &&
      readNested(record.payload, ['resource', 'status', 'phase']) !== 'Cancelled'
    if (
      (recordedTerminal && recordedTerminal !== outcome) ||
      (terminalPhase(record.status) && record.status !== outcome && !inferredCancellation)
    )
      return { kind: 'Conflict', message: 'AgentRun terminal outcomes disagree' }
    if (observedTerminal) return { kind: 'Project', status: outcome }
    return record.status === outcome ? { kind: 'Retain' } : { kind: 'StatusOnly', status: outcome }
  }
  if (terminalPhase(record.status)) return { kind: 'Retain' }
  if (observation.kind !== 'Observed') {
    if (!record.externalRunId || !uid) return { kind: 'Retain' }
    return { kind: 'StatusOnly', status: cancellationUid ? 'Cancelled' : 'Unknown' }
  }
  if (record.payload.cancellation) return { kind: 'Project', status: 'Cancelling' }
  return phase ? { kind: 'Project', status: phase } : { kind: 'Retain' }
}
