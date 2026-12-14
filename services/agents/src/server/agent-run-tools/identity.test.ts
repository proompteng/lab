import { describe, expect, it, vi } from 'vitest'

import {
  AGENT_RUN_TOOLS_AUDIENCE,
  ATTEMPT_GENERATION_ANNOTATION,
  AgentRunOperationError,
  DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS,
  RELAY_ALLOWED_ACTIONS_ANNOTATION,
  WORKSPACE_ACCESS_ANNOTATION,
} from './contracts'
import { createAgentRunToolsFixture } from './test-fixtures.test-support'

describe('AgentRun operation gateway identity and fencing', () => {
  it('verifies active run, current Pod, Job, workspace PVC, attempt generation, and authority digest', async () => {
    const fx = createAgentRunToolsFixture({
      allowedRelayActions: ['k8s.pods.logs', 'github.pr.create'],
    })

    const verified = await fx.verifier.verify(fx.token, {
      expectedWorkspaceUid: fx.workspaceUid,
      expectedAttemptGeneration: fx.attemptGeneration,
    })

    expect(verified.fence).toEqual({
      agentRun: fx.runName,
      agentRunUid: fx.runUid,
      namespace: fx.namespace,
      podName: fx.podName,
      podUid: fx.podUid,
      jobName: fx.jobName,
      jobUid: fx.jobUid,
      workspaceUid: fx.workspaceUid,
      attemptGeneration: fx.attemptGeneration,
      restateInvocationId: fx.restateInvocationId,
    })
    expect(verified.authority.serviceAccount).toBe(fx.serviceAccount)
    expect(verified.authority.agentName).toBe(fx.agentName)
    expect(verified.authority.providerName).toBe(fx.providerName)
    expect(verified.authority.workspaceMode).toBe('read-write')
    expect(verified.authority.allowedRelayActions).toEqual(['github.pr.create', 'k8s.pods.logs'])
    expect(verified.authority.authorityDigest).toMatch(/^[a-f0-9]{64}$/)
  })

  it.each(DEFAULT_DENIED_OPERATOR_SERVICE_ACCOUNTS)(
    'denies operator/control-plane service account %s before touching Kubernetes resources',
    async (operatorSa) => {
      const fx = createAgentRunToolsFixture()
      fx.tokenReviews.set('operator-token', {
        authenticated: true,
        audiences: [AGENT_RUN_TOOLS_AUDIENCE],
        username: `system:serviceaccount:${fx.namespace}:${operatorSa}`,
        groups: [`system:serviceaccounts:${fx.namespace}`],
        extra: {
          'authentication.kubernetes.io/pod-name': [fx.podName],
          'authentication.kubernetes.io/pod-uid': [fx.podUid],
        },
        error: null,
      })

      await expect(fx.verifier.verify('operator-token')).rejects.toMatchObject({
        status: 403,
        code: 'operator_proxy_denied',
      })
      expect(fx.get).not.toHaveBeenCalled()
    },
  )

  it('rejects unauthenticated tokens, wrong audience, and disallowed Agent service accounts', async () => {
    const fx = createAgentRunToolsFixture()
    await expect(fx.verifier.verify('unknown-token')).rejects.toMatchObject({
      status: 401,
      code: 'invalid_token',
    })

    fx.tokenReviews.set('wrong-aud', {
      authenticated: true,
      audiences: ['agents-steering'],
      username: `system:serviceaccount:${fx.namespace}:${fx.serviceAccount}`,
      groups: [`system:serviceaccounts:${fx.namespace}`],
      extra: {
        'authentication.kubernetes.io/pod-name': [fx.podName],
        'authentication.kubernetes.io/pod-uid': [fx.podUid],
      },
      error: null,
    })
    await expect(fx.verifier.verify('wrong-aud')).rejects.toMatchObject({
      status: 401,
      code: 'invalid_token',
    })

    ;(fx.agent.spec as { security: { allowedServiceAccounts: string[] } }).security.allowedServiceAccounts = [
      'different-runner-sa',
    ]
    await expect(fx.verifier.verify(fx.token)).rejects.toMatchObject({
      status: 403,
      code: 'identity_denied',
    })
  })

  it('distinguishes cancelled AgentRuns from terminal inactive AgentRuns', async () => {
    const cancelledByDeletion = createAgentRunToolsFixture()
    ;(cancelledByDeletion.run.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T21:00:00Z'
    await expect(cancelledByDeletion.verifier.verify(cancelledByDeletion.token)).rejects.toMatchObject({
      status: 403,
      code: 'agent_run_cancelled',
    })

    const cancelledByPhase = createAgentRunToolsFixture()
    ;(cancelledByPhase.run.status as Record<string, unknown>).phase = 'Cancelled'
    await expect(cancelledByPhase.verifier.verify(cancelledByPhase.token)).rejects.toMatchObject({
      status: 403,
      code: 'agent_run_cancelled',
    })

    const succeeded = createAgentRunToolsFixture()
    ;(succeeded.run.status as Record<string, unknown>).phase = 'Succeeded'
    await expect(succeeded.verifier.verify(succeeded.token)).rejects.toMatchObject({
      status: 403,
      code: 'agent_run_inactive',
    })
  })

  it('fences stale Jobs, stale Pods, stale attempt generations, mismatched Restate invocations, and spec drift', async () => {
    const staleJob = createAgentRunToolsFixture()
    staleJob.promoteAttempt(2)
    await expect(staleJob.verifier.verify(staleJob.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const stalePod = createAgentRunToolsFixture()
    ;(stalePod.run.status as { runtimeRef: Record<string, unknown> }).runtimeRef.podUid =
      'ffffffff-ffff-4fff-8fff-ffffffffffff'
    await expect(stalePod.verifier.verify(stalePod.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const staleJobAttempt = createAgentRunToolsFixture()
    ;(staleJobAttempt.job.metadata as { annotations: Record<string, string> }).annotations[
      ATTEMPT_GENERATION_ANNOTATION
    ] = '1'
    ;(staleJobAttempt.run.status as { runtimeRef: Record<string, unknown> }).runtimeRef.attemptGeneration = 2
    await expect(staleJobAttempt.verifier.verify(staleJobAttempt.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const stalePodAttempt = createAgentRunToolsFixture()
    ;(stalePodAttempt.pod.metadata as { annotations: Record<string, string> }).annotations[
      ATTEMPT_GENERATION_ANNOTATION
    ] = '9'
    await expect(stalePodAttempt.verifier.verify(stalePodAttempt.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const callerAttemptMismatch = createAgentRunToolsFixture()
    await expect(
      callerAttemptMismatch.verifier.verify(callerAttemptMismatch.token, { expectedAttemptGeneration: 2 }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const staleInvocation = createAgentRunToolsFixture()
    ;(staleInvocation.run.status as { runtimeRef: Record<string, unknown> }).runtimeRef.restateInvocationId =
      'inv_newer_invocation'
    await expect(staleInvocation.verifier.verify(staleInvocation.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })

    const specDrift = createAgentRunToolsFixture()
    ;(specDrift.run.spec as Record<string, unknown>).secrets = ['tampered-secret']
    await expect(specDrift.verifier.verify(specDrift.token)).rejects.toMatchObject({
      status: 409,
      code: 'stale_attempt',
    })
  })

  it('fences mismatched workspace UIDs and invalid workspace PVCs', async () => {
    const mismatchClaim = createAgentRunToolsFixture()
    ;(mismatchClaim.pvc.metadata as Record<string, unknown>).uid = 'wrong-pvc-uid'
    await expect(mismatchClaim.verifier.verify(mismatchClaim.token)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_fenced',
    })

    const deletingClaim = createAgentRunToolsFixture()
    ;(deletingClaim.pvc.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T21:10:00Z'
    await expect(deletingClaim.verifier.verify(deletingClaim.token)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_fenced',
    })

    const wrongAccessMode = createAgentRunToolsFixture()
    ;(wrongAccessMode.pvc.spec as Record<string, unknown>).accessModes = ['ReadWriteMany']
    await expect(wrongAccessMode.verifier.verify(wrongAccessMode.token)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_fenced',
    })

    const callerWsMismatch = createAgentRunToolsFixture()
    await expect(
      callerWsMismatch.verifier.verify(callerWsMismatch.token, { expectedWorkspaceUid: 'ws-other-1234' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'workspace_fenced',
    })
  })

  it('intersects Job/Run Relay actions, enforces read-only workspace annotations, and re-evaluates authority on reverify', async () => {
    let allowCurrentAuthority = true
    const evaluateAuthority = vi.fn(async () => ({
      allowed: allowCurrentAuthority,
      reason: allowCurrentAuthority ? undefined : 'Ofz delegation revoked',
      allowedRelayActions: ['k8s.pods.logs', 'extra.should.not.widen'],
    }))

    const fx = createAgentRunToolsFixture({
      allowedRelayActions: ['k8s.pods.logs', 'github.pr.create'],
      identityConfig: { evaluateAuthority },
    })
    ;(fx.job.metadata as { annotations: Record<string, string> }).annotations[RELAY_ALLOWED_ACTIONS_ANNOTATION] =
      'k8s.pods.logs,nonexistent.action'
    ;(fx.job.metadata as { annotations: Record<string, string> }).annotations[WORKSPACE_ACCESS_ANNOTATION] = 'read-only'

    const verified = await fx.verifier.verify(fx.token)
    expect(verified.authority.workspaceMode).toBe('read-only')
    // Intersection of Run -> Job -> AuthorityEvaluator prevents widening at any layer.
    expect(verified.authority.allowedRelayActions).toEqual(['k8s.pods.logs'])

    allowCurrentAuthority = false
    await expect(verified.reverify()).rejects.toSatisfy(
      (err: unknown) => err instanceof AgentRunOperationError && err.status === 403 && err.code === 'authority_denied',
    )
  })
})
