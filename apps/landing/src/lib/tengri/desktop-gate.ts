import type { TengriAgent, TengriDesktopSnapshot } from './types'

export type DesktopGateState =
  | { kind: 'auth-unconfigured' }
  | { kind: 'control-plane-unconfigured' }
  | { kind: 'create' }
  | { kind: 'error'; detail: string }
  | { kind: 'failed'; agent: TengriAgent }
  | { kind: 'loading' }
  | { kind: 'ready'; agent: TengriAgent }
  | { kind: 'paused'; agent: TengriAgent }
  | { kind: 'sign-in' }
  | { kind: 'opening'; agent: TengriAgent }
  | { kind: 'transitioning'; agent: TengriAgent }
  | { kind: 'unknown'; agent: TengriAgent }

export function workspaceAccessPaused(agent: TengriAgent) {
  return agent.conditions.some((condition) => condition.type === 'Ready' && condition.reason === 'AuthorizationPaused')
}

export function resolveDesktopGate(snapshot: TengriDesktopSnapshot | null, error: string): DesktopGateState {
  if (!snapshot) return error ? { kind: 'error', detail: error } : { kind: 'loading' }
  if (!snapshot?.authConfigured) return { kind: 'auth-unconfigured' }
  if (!snapshot.authenticated) return { kind: 'sign-in' }
  if (!snapshot.controlPlaneConfigured) return { kind: 'control-plane-unconfigured' }

  const agent = snapshot.agents[0]
  if (!agent) return { kind: 'create' }
  if (agent.phase === 'ready') return { kind: 'ready', agent }
  if (agent.phase === 'stopped') return { kind: workspaceAccessPaused(agent) ? 'paused' : 'opening', agent }
  if (agent.phase === 'failed') return { kind: 'failed', agent }
  if (agent.phase === 'unknown') return { kind: 'unknown', agent }
  return { kind: 'transitioning', agent }
}

export function shouldRenderTengriDesktop(authConfigured: boolean, controlPlaneConfigured: boolean) {
  return authConfigured && controlPlaneConfigured
}

export type ExpectedReadyAgent = {
  principalId: string | undefined
  id?: string
  uid?: string
  minPolicyVersion?: string
}

function parsePolicyVersion(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null
  return BigInt(value)
}

export function applyAuthorizedReadyAgent(
  snapshot: TengriDesktopSnapshot | null,
  nextAgent: TengriAgent | null | undefined,
  expected: ExpectedReadyAgent,
): TengriDesktopSnapshot | null {
  if (
    !snapshot ||
    !snapshot.authConfigured ||
    !snapshot.authenticated ||
    !snapshot.controlPlaneConfigured ||
    !snapshot.user ||
    !expected.principalId ||
    snapshot.user.id !== expected.principalId
  ) {
    return null
  }
  if (!nextAgent || nextAgent.phase !== 'ready') return null
  if (!nextAgent.id || !nextAgent.uid || !nextAgent.runtimeEpoch) return null
  if (nextAgent.conditions.some((condition) => condition.type === 'Ready' && condition.status === 'Unknown')) {
    return null
  }
  const nextVersion = parsePolicyVersion(nextAgent.policyVersion)
  if (nextVersion === null) return null
  if (expected.id !== undefined && nextAgent.id !== expected.id) return null
  if (expected.uid !== undefined && nextAgent.uid !== expected.uid) return null
  if (expected.minPolicyVersion !== undefined) {
    const minVersion = parsePolicyVersion(expected.minPolicyVersion)
    if (minVersion !== null && nextVersion < minVersion) return null
  }
  const currentAgent = snapshot.agents[0]
  if (currentAgent) {
    if (currentAgent.id !== nextAgent.id || currentAgent.uid !== nextAgent.uid) return null
    if (currentAgent.phase === 'terminating') return null
    const currentVersion = parsePolicyVersion(currentAgent.policyVersion)
    if (currentVersion === null || nextVersion < currentVersion) return null
    if (
      currentAgent.runtimeEpoch === nextAgent.runtimeEpoch &&
      (currentAgent.phase === 'stopped' || currentAgent.phase === 'failed')
    ) {
      return null
    }
  }
  return {
    ...snapshot,
    agents: [nextAgent],
  }
}

export function desktopRefreshDelay(state: DesktopGateState): number | null {
  if (state.kind === 'transitioning' || state.kind === 'paused') return 2_000
  if (state.kind === 'ready' || state.kind === 'failed' || state.kind === 'opening') return 30_000
  return null
}
