import { resolveProviderReadinessBlock } from '../../agents-controller/agent-run-reconciler'
import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { type KubernetesClient, RESOURCE_MAP } from '../../kube-types'
import { asRecord, asString, readNested } from '../../primitives'
import {
  parseProviderAuthorization,
  PROVIDER_AUTH_MODEL_ANNOTATION,
  resolveEffectiveProviderModel,
} from '../../provider-auth/contract'
import { AgentProviderStage, getProviderAuthorizer, type AgentProviderAuthorizer } from '../../provider-auth/ofz-client'
import type { ManagedAuthorityVerifier } from './executor'
import type { ManagedApprovalStore } from './postgres-store'

export type ManagedAuthorityVerifierOptions = {
  kube: Pick<KubernetesClient, 'get'>
  namespaces: readonly string[]
  providerAuthorizer?: AgentProviderAuthorizer
  approvalStore?: Pick<ManagedApprovalStore, 'get'>
  now?: () => Date
}

/**
 * Production ManagedAuthorityVerifier reusing live Kubernetes AgentRun/Agent/AgentProvider state,
 * immutable specHash checks, provider readiness gates, Ofz provider authorization (when configured
 * on the AgentProvider), and durable approval receipt verification.
 */
export const createManagedAuthorityVerifier = (options: ManagedAuthorityVerifierOptions): ManagedAuthorityVerifier => {
  const now = options.now ?? (() => new Date())

  return {
    verifyExecution: async (input) => {
      const { fence, provider: expectedProvider, specHash, action, approvalEvidence } = input
      if (!options.namespaces.includes(fence.namespace)) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }

      const run = await options.kube.get(RESOURCE_MAP.AgentRun, fence.name, fence.namespace)
      const meta = asRecord(run?.metadata)
      if (!run || meta?.uid !== fence.uid || meta.namespace !== fence.namespace || meta.name !== fence.name) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }
      if (meta.deletionTimestamp) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }
      if (hashAgentRunImmutableSpec(run) !== specHash) {
        return { allowed: false, reasonCode: 'spec_hash_mismatch' }
      }

      const agentName = asString(readNested(run, ['spec', 'agentRef', 'name']))
      if (!agentName) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }
      const agent = await options.kube.get(RESOURCE_MAP.Agent, agentName, fence.namespace)
      const providerName = asString(readNested(agent, ['spec', 'providerRef', 'name']))
      if (!agent || !providerName || providerName !== expectedProvider) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }
      const provider = await options.kube.get(RESOURCE_MAP.AgentProvider, providerName, fence.namespace)
      if (!provider) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }
      if (resolveProviderReadinessBlock(provider)) {
        return { allowed: false, reasonCode: 'authority_denied' }
      }

      // Enforce live Ofz provider authorization when the AgentProvider is Ofz-protected.
      const providerAuth = parseProviderAuthorization(provider, fence.namespace)
      if (providerAuth) {
        const annotatedModel = asString(readNested(run, ['metadata', 'annotations', PROVIDER_AUTH_MODEL_ANNOTATION]))
        const paramModel = asString(readNested(run, ['spec', 'parameters', 'model']))?.trim() || undefined
        const effectiveModel = resolveEffectiveProviderModel(provider, annotatedModel ?? paramModel)
        const authorizer = options.providerAuthorizer ?? getProviderAuthorizer()
        try {
          const decision = await authorizer.authorize({
            stage: AgentProviderStage.LAUNCH_RECHECK,
            action: action === 'resume' ? 'resume' : 'launch',
            namespace: fence.namespace,
            runName: fence.name,
            runUid: fence.uid,
            attempt: fence.attemptGeneration,
            agentRef: agentName,
            providerResourceId: providerAuth.resourceId,
            providerAccount: providerAuth.account,
            model: effectiveModel,
          })
          if (!decision.allowed) {
            return { allowed: false, reasonCode: 'authority_denied' }
          }
        } catch {
          return { allowed: false, reasonCode: 'authority_denied' }
        }
      }

      // Verify durable approval receipt binding for approved tool execution.
      if (action === 'tool_step' && approvalEvidence) {
        if (approvalEvidence.attemptGeneration !== fence.attemptGeneration) {
          return { allowed: false, reasonCode: 'approval_authority_denied' }
        }
        if (options.approvalStore) {
          const record = await options.approvalStore.get(approvalEvidence.approvalId)
          if (
            !record ||
            record.agentRunUid !== fence.uid ||
            record.namespace !== fence.namespace ||
            record.attemptGeneration !== fence.attemptGeneration ||
            record.status !== 'approved' ||
            record.decisionReceiptId !== approvalEvidence.authorizationReceiptId ||
            Date.parse(record.expiresAt) <= now().getTime()
          ) {
            return { allowed: false, reasonCode: 'approval_authority_denied' }
          }
        }
      }

      if ((action === 'resume' || action === 'reconcile') && !input.authorizationReceiptId?.trim()) {
        return { allowed: false, reasonCode: 'approval_authority_denied' }
      }

      return { allowed: true }
    },
  }
}
