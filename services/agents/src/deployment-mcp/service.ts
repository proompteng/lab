import { z } from 'zod'

import type { McpRunLineage } from '../server/mcp-run-identity'
import { asRecord, asString, readNested } from '../server/primitives'
import { parseProviderAuthorization, ProviderAuthorizationError } from '../server/provider-auth/contract'
import { AgentProviderStage, type AgentProviderAuthorizer } from '../server/provider-auth/ofz-client'
import { type AppCheckRunner, listApprovedChecksForApplication } from './checks'
import type { CiReleaseVerifier, CiVerificationEvidence } from './ci-verifier'
import {
  DEPLOYMENT_IN_FLIGHT_GRACE_MS,
  DEPLOYMENT_MCP_GATEWAY,
  type DeploymentApplicationPolicy,
  type DeploymentGatewayPolicy,
} from './config'
import {
  type ArgoApplicationSnapshot,
  buildDeterministicRetryPromotionName,
  buildKargoRetryPromotionManifest,
  type DeliveryBackend,
  DeliveryBackendError,
  type KargoFreightSnapshot,
  type KargoPromotionSnapshot,
  type KargoStageSnapshot,
} from './k8s-delivery'
import {
  type AcceptanceCheckResult,
  canonicalDeploymentHash,
  defaultLifecycleStages,
  type DeploymentBlocker,
  type DeploymentLifecycleStages,
  type DeploymentOperation,
  type DeploymentReceipt,
  DeploymentReceiptConflictError,
  type DeploymentReceiptStore,
  type EligibleImageDigestEvidence,
} from './receipts'
import { redactSensitiveText } from './redact'
import {
  type AgentRunDeploymentScope,
  assertScopeAllowsOperation,
  type DeploymentScopeOperation,
  DeploymentScopeError,
  parseAgentRunDeploymentScope,
} from './scope'

export class DeploymentPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly blockers: DeploymentBlocker[] = [],
    readonly receiptId?: string,
  ) {
    super(redactSensitiveText(message, 400))
    this.name = 'DeploymentPolicyError'
  }
}

export type DeploymentCallContext = {
  identity: McpRunLineage
  revalidateIdentity: () => Promise<McpRunLineage>
  signal: AbortSignal
}

const kubernetesName = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)

const kubernetesResourceName = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)

const sha40 = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{40}$/)

const sha256Hex = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{64}$/)

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)

export const InspectReleaseStatusArgsSchema = z.strictObject({
  application: kubernetesResourceName,
  sourceCommit: sha40.optional(),
  includeCiEvidence: z.boolean().default(false),
  recordReceipt: z.boolean().default(false),
})

export const InspectScopedWorkloadArgsSchema = z.strictObject({
  application: kubernetesResourceName,
  resource: z.enum(['deployments', 'statefulsets', 'daemonsets', 'pods', 'rollouts']),
  name: kubernetesResourceName,
  uid: z.uuid().optional(),
  includeEvents: z.boolean().default(true),
  logSample: z
    .strictObject({
      pod: kubernetesResourceName,
      podUid: z.uuid(),
      container: kubernetesName,
      tailLines: z.int().min(1).max(50).default(30),
      sinceSeconds: z.int().min(1).max(3600).optional(),
    })
    .optional(),
})

export const InspectKargoStageArgsSchema = z.strictObject({
  application: kubernetesResourceName,
})

export const SyncArgoApplicationArgsSchema = z.strictObject({
  application: kubernetesResourceName,
  expectedRevision: sha40,
  expectedSourceCommit: sha40,
  expectedDiffDigest: sha256Hex,
  expectedFreight: kubernetesResourceName.optional(),
  idempotencyKey: idempotencyKeySchema,
  reason: z.string().trim().min(4).max(240),
  dryRun: z.boolean().default(false),
})

export const RetryKargoPromotionArgsSchema = z.strictObject({
  application: kubernetesResourceName,
  failedPromotionName: kubernetesResourceName,
  expectedFreight: kubernetesResourceName,
  expectedSourceCommit: sha40,
  idempotencyKey: idempotencyKeySchema,
  reason: z.string().trim().min(4).max(240),
  dryRun: z.boolean().default(false),
})

export const RunApplicationChecksArgsSchema = z.strictObject({
  application: kubernetesResourceName,
  checks: z.array(z.string().trim().min(1).max(100)).min(1).max(16).optional(),
  receiptId: z.uuid().optional(),
})

export const GetDeliveryReceiptArgsSchema = z.strictObject({
  receiptId: z.uuid(),
})

export const ListDeliveryReceiptsArgsSchema = z.strictObject({
  application: kubernetesResourceName.optional(),
  limit: z.int().min(1).max(50).default(20),
})

type AuthorizedDecision = {
  identity: McpRunLineage
  scope: AgentRunDeploymentScope
  appPolicy: DeploymentApplicationPolicy
  appScope: AgentRunDeploymentScope['applications'][number]
  authorizationMode: 'scope_policy' | 'ofz_and_scope_policy'
  authorizationReceiptId: string | null
}

const isWorkloadResourceKind = (kind: string) => ['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout'].includes(kind)

const resourceKindToPlural = (kind: string): 'deployments' | 'statefulsets' | 'daemonsets' | 'rollouts' | null => {
  switch (kind) {
    case 'Deployment':
      return 'deployments'
    case 'StatefulSet':
      return 'statefulsets'
    case 'DaemonSet':
      return 'daemonsets'
    case 'Rollout':
      return 'rollouts'
    default:
      return null
  }
}

const validateFreightImageReceipts = (
  freight: KargoFreightSnapshot,
  expectedSourceCommit: string,
): { ok: boolean; blockers: DeploymentBlocker[] } => {
  const blockers: DeploymentBlocker[] = []
  if (freight.images.length === 0) {
    blockers.push({
      code: 'freight_missing_images',
      stage: 'freight',
      message: `Freight "${freight.name}" contains no eligible image artifacts`,
    })
    return { ok: false, blockers }
  }
  for (const image of freight.images) {
    if (!image.digest.startsWith('sha256:')) {
      blockers.push({
        code: 'freight_invalid_digest',
        stage: 'freight',
        message: `Freight "${freight.name}" image "${image.repoURL}" is missing an immutable sha256 digest`,
      })
    }
    if (image.sourceRevision && image.sourceRevision !== expectedSourceCommit) {
      blockers.push({
        code: 'freight_revision_mismatch',
        stage: 'freight',
        message: `Freight "${freight.name}" image revision ${image.sourceRevision.slice(0, 12)} does not match expected source commit ${expectedSourceCommit.slice(0, 12)}`,
      })
    }
    if (!image.sourceRevision) {
      blockers.push({
        code: 'freight_missing_revision_annotation',
        stage: 'freight',
        message: `Freight "${freight.name}" image "${image.repoURL}" lacks org.opencontainers.image.revision`,
      })
    }
    if (image.buildConclusion && image.buildConclusion !== 'success') {
      blockers.push({
        code: 'freight_build_not_successful',
        stage: 'ci',
        message: `Freight "${freight.name}" image build conclusion is "${image.buildConclusion}"`,
      })
    }
    if (image.tag?.includes('-run-') && (!image.githubRunId || image.buildConclusion !== 'success')) {
      blockers.push({
        code: 'freight_missing_run_receipt',
        stage: 'ci',
        message: `Freight "${freight.name}" run-qualified tag lacks verified build receipt annotations`,
      })
    }
  }
  return { ok: blockers.length === 0, blockers }
}

const sortPromotionsNewestFirst = (promotions: readonly KargoPromotionSnapshot[]) =>
  [...promotions].sort((left, right) => {
    const rightTime = Date.parse(right.createdAt ?? right.startedAt ?? '') || 0
    const leftTime = Date.parse(left.createdAt ?? left.startedAt ?? '') || 0
    return rightTime - leftTime || right.name.localeCompare(left.name)
  })

const buildLifecycleFromEvidence = (input: {
  observedAt: string
  argo: ArgoApplicationSnapshot
  ci?: CiVerificationEvidence | null
  kargo?: {
    stage: KargoStageSnapshot
    selectedFreight: KargoFreightSnapshot | null
    latestPromotion: KargoPromotionSnapshot | null
  } | null
  checks?: AcceptanceCheckResult[]
  extraBlockers?: DeploymentBlocker[]
}): { lifecycleStages: DeploymentLifecycleStages; blockers: DeploymentBlocker[] } => {
  const stages = defaultLifecycleStages(input.observedAt)
  const blockers: DeploymentBlocker[] = [...(input.extraBlockers ?? [])]

  if (input.ci) {
    stages.implementation = {
      status: input.ci.sourceCommit ? 'verified' : 'unknown',
      observedAt: input.ci.observedAt,
      evidence: `commit ${input.ci.sourceCommit.slice(0, 12)}`,
    }
    stages.merge = {
      status:
        input.ci.onMainBranch &&
        input.ci.mergedPr &&
        !input.ci.mergedPr.draft &&
        input.ci.mergedPr.reviewState !== 'unapproved'
          ? 'verified'
          : 'failed',
      observedAt: input.ci.observedAt,
      evidence: input.ci.mergedPr
        ? `PR #${input.ci.mergedPr.number} merged at ${input.ci.mergedPr.mergedAt}`
        : undefined,
      blocker: input.ci.blockers.find((b) => b.stage === 'merge')?.message,
    }
    const ciFailed =
      input.ci.checks.failed.length > 0 || input.ci.checks.missingRequired.length > 0 || input.ci.checks.total === 0
    const ciPending = !ciFailed && input.ci.checks.pending.length > 0
    stages.ci = {
      status: ciFailed ? 'failed' : ciPending ? 'pending' : 'verified',
      observedAt: input.ci.observedAt,
      evidence: `${input.ci.checks.passed}/${input.ci.checks.total} checks passed`,
      blocker: input.ci.blockers.find((b) => b.stage === 'ci')?.message,
    }
    blockers.push(...input.ci.blockers)
  }

  if (input.kargo) {
    stages.freight = {
      status: input.kargo.selectedFreight ? 'verified' : 'pending',
      observedAt: input.observedAt,
      evidence: input.kargo.selectedFreight ? `freight ${input.kargo.selectedFreight.name}` : undefined,
      blocker: input.kargo.selectedFreight ? undefined : 'No eligible Freight selected on Kargo Stage',
    }
    const promo = input.kargo.latestPromotion
    const promoPhase = promo?.phase ?? input.kargo.stage.lastPromotion?.phase ?? null
    stages.promotion = {
      status:
        promoPhase === 'Succeeded'
          ? 'verified'
          : promoPhase === 'Running' || promoPhase === 'Pending'
            ? 'pending'
            : promoPhase
              ? 'failed'
              : 'pending',
      observedAt: input.observedAt,
      evidence: promo ? `${promo.name} (${promo.phase})` : undefined,
      blocker:
        promo && promo.phase !== 'Succeeded' ? (promo.message ?? `Promotion phase is ${promo.phase}`) : undefined,
    }
  }

  const synced = input.argo.sync.status === 'Synced'
  const healthy = input.argo.health.status === 'Healthy'
  stages.reconciliation = {
    status: synced ? 'verified' : input.argo.operationState?.phase === 'Running' ? 'pending' : 'pending',
    observedAt: input.observedAt,
    evidence: `${input.argo.sync.status} @ ${input.argo.sync.revision ?? 'unknown'}`,
    blocker: synced ? undefined : `Argo Application "${input.argo.name}" is ${input.argo.sync.status}`,
  }
  stages.rollout = {
    status: healthy ? 'verified' : input.argo.health.status === 'Progressing' ? 'pending' : 'failed',
    observedAt: input.observedAt,
    evidence: `Argo health=${input.argo.health.status}`,
    blocker: healthy ? undefined : (input.argo.health.message ?? `Workload health is ${input.argo.health.status}`),
  }

  if (input.checks && input.checks.length > 0) {
    const failedChecks = input.checks.filter((check) => check.status !== 'passed')
    stages.runtimeAcceptance = {
      status: failedChecks.length === 0 ? 'verified' : 'failed',
      observedAt: input.observedAt,
      evidence: `${input.checks.length - failedChecks.length}/${input.checks.length} bounded checks passed`,
      blocker:
        failedChecks.length > 0 ? failedChecks.map((check) => `${check.id}: ${check.summary}`).join('; ') : undefined,
    }
    for (const check of failedChecks) {
      blockers.push({
        code: 'acceptance_check_failed',
        stage: 'runtimeAcceptance',
        message: `${check.id}: ${check.summary}`,
      })
    }
  } else {
    stages.runtimeAcceptance = {
      status: 'pending',
      observedAt: input.observedAt,
      blocker: 'Bounded runtime acceptance checks have not been executed and verified yet',
    }
  }

  return { lifecycleStages: stages, blockers }
}

export const createDeploymentMcpService = (options: {
  policy: DeploymentGatewayPolicy
  backend: DeliveryBackend
  ciVerifier: CiReleaseVerifier
  checkRunner: AppCheckRunner
  receipts: DeploymentReceiptStore
  providerAuthorizer?: AgentProviderAuthorizer
  now?: () => number
  inFlightGraceMs?: number
}) => {
  const now = options.now ?? Date.now
  const inFlightGraceMs = options.inFlightGraceMs ?? DEPLOYMENT_IN_FLIGHT_GRACE_MS

  const findAppPolicy = (application: string): DeploymentApplicationPolicy | undefined =>
    options.policy.applications.find((entry) => entry.name === application)

  const recordDeniedAudit = async (input: {
    identity: McpRunLineage
    operation: DeploymentOperation
    application: string
    args: unknown
    code: string
    message: string
    approvedBy?: string | null
    authorizationMode?: string
  }): Promise<string | undefined> => {
    try {
      const observedAt = new Date(now()).toISOString()
      const receipt = await options.receipts.recordAudit({
        agentRunUid: input.identity.agentRunUid,
        agentRunName: input.identity.agentRun,
        agentRunNamespace: input.identity.namespace,
        providerName: input.identity.providerName,
        serviceAccount: input.identity.serviceAccount,
        operation: input.operation,
        application: input.application,
        environment: options.policy.environment,
        idempotencyKey: `denied:${crypto.randomUUID()}`,
        canonicalArgumentHash: canonicalDeploymentHash(input.args),
        authorizationMode: input.authorizationMode ?? 'scope_policy',
        approvedBy: input.approvedBy ?? null,
        lifecycleStages: defaultLifecycleStages(observedAt),
        blockers: [{ code: input.code, stage: 'reconciliation', message: input.message }],
        state: 'denied',
        errorCode: input.code,
        errorMessage: input.message,
      })
      return receipt.id
    } catch {
      return undefined
    }
  }

  const authorize = async (
    context: DeploymentCallContext,
    scopeOp: DeploymentScopeOperation,
    receiptOp: DeploymentOperation,
    application: string,
    rawArgs: unknown,
    requireFreshIdentity: boolean,
  ): Promise<AuthorizedDecision> => {
    const identity = requireFreshIdentity ? await context.revalidateIdentity() : context.identity
    if (
      identity.agentRunUid !== context.identity.agentRunUid ||
      identity.namespace !== context.identity.namespace ||
      identity.serviceAccount !== context.identity.serviceAccount
    ) {
      throw new DeploymentPolicyError(
        'identity_mismatch',
        'Caller AgentRun identity changed between verification steps',
      )
    }

    let scope: AgentRunDeploymentScope
    try {
      const parsed = parseAgentRunDeploymentScope(identity.run, { now, requirePresent: true, checkExpiry: true })
      if (!parsed) throw new DeploymentScopeError('scope_missing', 'Deployment scope annotation is required')
      scope = parsed
    } catch (error) {
      const code = error instanceof DeploymentScopeError ? error.code : 'scope_invalid'
      const message = error instanceof Error ? error.message : 'Deployment scope denied'
      const receiptId = await recordDeniedAudit({
        identity,
        operation: receiptOp,
        application,
        args: rawArgs,
        code,
        message,
      })
      throw new DeploymentPolicyError(code, message, [{ code, stage: 'reconciliation', message }], receiptId)
    }

    if (scope.environment !== options.policy.environment || scope.repository !== options.policy.repository) {
      const message = `Deployment scope (${scope.environment}/${scope.repository}) does not match gateway policy (${options.policy.environment}/${options.policy.repository})`
      const receiptId = await recordDeniedAudit({
        identity,
        operation: receiptOp,
        application,
        args: rawArgs,
        code: 'environment_or_repo_denied',
        message,
        approvedBy: scope.approvedBy,
      })
      throw new DeploymentPolicyError(
        'environment_or_repo_denied',
        message,
        [{ code: 'environment_or_repo_denied', stage: 'reconciliation', message }],
        receiptId,
      )
    }

    let appScope: AgentRunDeploymentScope['applications'][number]
    try {
      appScope = assertScopeAllowsOperation(scope, scopeOp, application)
    } catch (error) {
      const code = error instanceof DeploymentScopeError ? error.code : 'operation_denied'
      const message = error instanceof Error ? error.message : 'Operation denied by AgentRun deployment scope'
      const receiptId = await recordDeniedAudit({
        identity,
        operation: receiptOp,
        application,
        args: rawArgs,
        code,
        message,
        approvedBy: scope.approvedBy,
      })
      throw new DeploymentPolicyError(code, message, [{ code, stage: 'reconciliation', message }], receiptId)
    }

    const appPolicy = findAppPolicy(application)
    if (!appPolicy) {
      const message = `Application "${application}" is not in the gateway server-side allowlist`
      const receiptId = await recordDeniedAudit({
        identity,
        operation: receiptOp,
        application,
        args: rawArgs,
        code: 'application_not_allowed',
        message,
        approvedBy: scope.approvedBy,
      })
      throw new DeploymentPolicyError(
        'application_not_allowed',
        message,
        [{ code: 'application_not_allowed', stage: 'reconciliation', message }],
        receiptId,
      )
    }
    if (appScope.targetNamespace && appScope.targetNamespace !== appPolicy.targetNamespace) {
      const message = `Application scope targetNamespace "${appScope.targetNamespace}" does not match policy "${appPolicy.targetNamespace}"`
      const receiptId = await recordDeniedAudit({
        identity,
        operation: receiptOp,
        application,
        args: rawArgs,
        code: 'namespace_mismatch',
        message,
        approvedBy: scope.approvedBy,
      })
      throw new DeploymentPolicyError(
        'namespace_mismatch',
        message,
        [{ code: 'namespace_mismatch', stage: 'reconciliation', message }],
        receiptId,
      )
    }

    let authorizationMode: 'scope_policy' | 'ofz_and_scope_policy' = 'scope_policy'
    let authorizationReceiptId: string | null = null
    if (identity.provider) {
      let providerAuth
      try {
        providerAuth = parseProviderAuthorization(identity.provider, identity.namespace)
      } catch (error) {
        const message =
          error instanceof ProviderAuthorizationError ? error.message : 'Invalid AgentProvider authorization policy'
        const receiptId = await recordDeniedAudit({
          identity,
          operation: receiptOp,
          application,
          args: rawArgs,
          code: 'provider_auth_invalid',
          message,
          approvedBy: scope.approvedBy,
        })
        throw new DeploymentPolicyError('provider_auth_invalid', message, [], receiptId)
      }
      if (providerAuth && options.policy.requireOfzForProtectedProviders) {
        authorizationMode = 'ofz_and_scope_policy'
        if (!options.providerAuthorizer) {
          const message = `Provider "${providerAuth.providerName}" requires Ofz authorization but no Ofz authorizer is configured`
          const receiptId = await recordDeniedAudit({
            identity,
            operation: receiptOp,
            application,
            args: rawArgs,
            code: 'ofz_unavailable',
            message,
            approvedBy: scope.approvedBy,
            authorizationMode,
          })
          throw new DeploymentPolicyError('ofz_unavailable', message, [], receiptId)
        }
        try {
          const decision = await options.providerAuthorizer.authorize({
            stage: AgentProviderStage.LAUNCH_RECHECK,
            action: 'launch',
            namespace: identity.namespace,
            resourceName: application,
            runName: identity.agentRun,
            runUid: identity.agentRunUid,
            agentRef: identity.agentName,
            providerResourceId: providerAuth.resourceId,
            providerAccount: providerAuth.account,
            principal: { issuerNamespace: 'kubernetes', principal: scope.approvedBy },
            dryRun: true,
          })
          if (!decision.allowed) {
            const message = decision.reason || 'Ofz denied deployment operation'
            const receiptId = await recordDeniedAudit({
              identity,
              operation: receiptOp,
              application,
              args: rawArgs,
              code: 'ofz_denied',
              message,
              approvedBy: scope.approvedBy,
              authorizationMode,
            })
            throw new DeploymentPolicyError('ofz_denied', message, [], receiptId)
          }
          authorizationReceiptId = decision.auditReceiptId || decision.leaseId || null
        } catch (error) {
          if (error instanceof DeploymentPolicyError) throw error
          const message = 'Ofz live authorization recheck failed closed'
          const receiptId = await recordDeniedAudit({
            identity,
            operation: receiptOp,
            application,
            args: rawArgs,
            code: 'ofz_unavailable',
            message,
            approvedBy: scope.approvedBy,
            authorizationMode,
          })
          throw new DeploymentPolicyError('ofz_unavailable', message, [], receiptId)
        }
      }
    }

    return {
      identity,
      scope,
      appPolicy,
      appScope,
      authorizationMode,
      authorizationReceiptId,
    }
  }

  const assertArgoEvidenceFresh = (argo: ArgoApplicationSnapshot) => {
    if (!argo.reconciledAt) {
      throw new DeploymentPolicyError(
        'stale_evidence',
        `Argo Application "${argo.name}" has no reconciledAt timestamp; cannot verify fresh state`,
        [{ code: 'stale_evidence', stage: 'reconciliation', message: 'Missing Argo reconciledAt timestamp' }],
      )
    }
    const reconciledMs = Date.parse(argo.reconciledAt)
    const maxAgeMs = options.policy.maxEvidenceAgeSeconds * 1000
    if (!Number.isFinite(reconciledMs) || now() - reconciledMs > maxAgeMs) {
      throw new DeploymentPolicyError(
        'stale_evidence',
        `Argo Application "${argo.name}" evidence is stale (reconciledAt=${argo.reconciledAt})`,
        [
          {
            code: 'stale_evidence',
            stage: 'reconciliation',
            message: `Argo evidence older than ${options.policy.maxEvidenceAgeSeconds}s`,
          },
        ],
      )
    }
  }

  const loadKargoEvidence = async (
    argo: ArgoApplicationSnapshot,
    appPolicy: DeploymentApplicationPolicy,
    signal: AbortSignal,
  ) => {
    const stageRef =
      argo.authorizedKargoStage ??
      (appPolicy.kargoStage ? { namespace: appPolicy.kargoStage.namespace, name: appPolicy.kargoStage.name } : null)
    if (!stageRef) return null
    if (
      appPolicy.kargoStage &&
      (stageRef.namespace !== appPolicy.kargoStage.namespace || stageRef.name !== appPolicy.kargoStage.name)
    ) {
      throw new DeploymentPolicyError(
        'kargo_stage_mismatch',
        `Application "${argo.name}" authorized Kargo Stage ${stageRef.namespace}:${stageRef.name} does not match policy`,
      )
    }
    const [stage, freights, promotions] = await Promise.all([
      options.backend.getKargoStage(stageRef.namespace, stageRef.name, signal),
      options.backend.listKargoFreights(stageRef.namespace, signal),
      options.backend.listKargoPromotions(stageRef.namespace, stageRef.name, signal),
    ])
    const sortedPromotions = sortPromotionsNewestFirst(promotions)
    const selectedFreightName = stage.currentFreightNames[0] ?? sortedPromotions[0]?.freight ?? null
    const selectedFreight = selectedFreightName
      ? (freights.find((entry) => entry.name === selectedFreightName) ??
        (await options.backend.getKargoFreight(stageRef.namespace, selectedFreightName, signal)))
      : null
    return {
      stage,
      freights,
      selectedFreight,
      promotions: sortedPromotions,
      latestPromotion: sortedPromotions[0] ?? null,
    }
  }

  const loadWorkloadHealthSummary = async (argo: ArgoApplicationSnapshot, signal: AbortSignal) => {
    const primaryWorkloads = argo.resources
      .filter((entry) => isWorkloadResourceKind(entry.kind) && entry.namespace)
      .slice(0, 6)
    const details = await Promise.all(
      primaryWorkloads.map(async (entry) => {
        const plural = resourceKindToPlural(entry.kind)
        if (!plural) return null
        try {
          const inspected = await options.backend.inspectWorkload(
            { resource: plural, namespace: entry.namespace, name: entry.name },
            signal,
          )
          return {
            kind: entry.kind,
            namespace: entry.namespace,
            name: entry.name,
            syncStatus: entry.status,
            health: entry.health,
            chain: inspected.chain ?? [],
            delivery: inspected.delivery ?? null,
          }
        } catch (error) {
          return {
            kind: entry.kind,
            namespace: entry.namespace,
            name: entry.name,
            syncStatus: entry.status,
            health: entry.health,
            issue: error instanceof DeliveryBackendError ? error.code : 'workload_inspection_failed',
          }
        }
      }),
    )
    return {
      argoHealth: argo.health.status,
      argoSync: argo.sync.status,
      argoRevision: argo.sync.revision,
      workloads: details.filter(Boolean),
    }
  }

  const isRecentInFlight = (receipt: DeploymentReceipt) => {
    const startedMs = receipt.startedAt ? Date.parse(receipt.startedAt) : Number.NaN
    return Number.isFinite(startedMs) && now() - startedMs < inFlightGraceMs
  }

  const reconcileArgoSyncReceipt = async (
    receipt: DeploymentReceipt,
    appPolicy: DeploymentApplicationPolicy,
    expectedRevision: string,
    signal: AbortSignal,
  ): Promise<DeploymentReceipt> => {
    try {
      const liveArgo = await options.backend.getArgoApplication(appPolicy.name, appPolicy.argoNamespace, signal)
      const op = liveArgo.operationState
      const receiptStartedMs = receipt.startedAt ? Date.parse(receipt.startedAt) : Number.NaN
      const opStartedMs = op?.startedAt ? Date.parse(op.startedAt) : Number.NaN
      const matchesOurRun =
        op?.syncRevision === expectedRevision &&
        op.initiatedByUsername === DEPLOYMENT_MCP_GATEWAY &&
        Number.isFinite(receiptStartedMs) &&
        Number.isFinite(opStartedMs) &&
        opStartedMs >= receiptStartedMs - 5_000

      if (
        (liveArgo.sync.status === 'Synced' && liveArgo.sync.revision === expectedRevision) ||
        (matchesOurRun && (op?.phase === 'Succeeded' || op?.phase === 'Running'))
      ) {
        const observedAt = new Date(now()).toISOString()
        const workloadHealth = await loadWorkloadHealthSummary(liveArgo, signal)
        const { lifecycleStages, blockers } = buildLifecycleFromEvidence({
          observedAt,
          argo: liveArgo,
          extraBlockers:
            op?.phase === 'Running'
              ? [
                  {
                    code: 'sync_in_progress',
                    stage: 'reconciliation',
                    message: 'Argo CD sync operation is still running',
                  },
                ]
              : [],
        })
        return options.receipts.complete(receipt.id, {
          state: 'succeeded',
          argoRevision: liveArgo.sync.revision ?? expectedRevision,
          diffDigest: liveArgo.diffDigest,
          workloadHealth,
          lifecycleStages,
          blockers,
        })
      }
    } catch {
      // Inconclusive reconciliation must fail closed as indeterminate.
    }
    const updated = await options.receipts.complete(receipt.id, {
      state: 'indeterminate',
      errorCode: 'indeterminate_sync',
      errorMessage: 'Argo sync acknowledgement was lost and live reconciliation was inconclusive',
      blockers: [
        {
          code: 'indeterminate_sync',
          stage: 'reconciliation',
          message: 'Lost acknowledgement; verify Argo CD Application state before retrying with a new key',
        },
      ],
    })
    throw new DeploymentPolicyError(
      'indeterminate_sync',
      'Previous Argo sync outcome is indeterminate; inspect live state before retrying',
      updated.blockers,
      updated.id,
    )
  }

  const reconcileKargoRetryReceipt = async (
    receipt: DeploymentReceipt,
    stage: KargoStageSnapshot,
    signal: AbortSignal,
  ): Promise<DeploymentReceipt> => {
    const deterministicName = buildDeterministicRetryPromotionName(stage.name, receipt.id)
    try {
      const existing = await options.backend.getKargoPromotion(stage.namespace, deterministicName, signal)
      if (existing && existing.stage === stage.name && existing.freight === receipt.freightName) {
        const observedAt = new Date(now()).toISOString()
        const stages = {
          ...receipt.lifecycleStages,
          promotion: {
            status:
              existing.phase === 'Succeeded'
                ? ('verified' as const)
                : existing.phase === 'Running' || existing.phase === 'Pending'
                  ? ('pending' as const)
                  : ('failed' as const),
            observedAt,
            evidence: `${existing.name} (${existing.phase})`,
          },
        }
        return options.receipts.complete(receipt.id, {
          state: 'succeeded',
          kargoPromotionName: existing.name,
          argoRevision: existing.generatedCommit ?? receipt.argoRevision,
          lifecycleStages: stages,
          blockers:
            existing.phase === 'Succeeded'
              ? []
              : [
                  {
                    code: 'promotion_reconciling',
                    stage: 'promotion',
                    message: `Adopted retry Promotion "${existing.name}" in phase ${existing.phase}`,
                  },
                ],
        })
      }
    } catch {
      // Inconclusive readback must remain indeterminate.
    }
    const updated = await options.receipts.complete(receipt.id, {
      state: 'indeterminate',
      errorCode: 'indeterminate_kargo_retry',
      errorMessage: 'Kargo Promotion retry acknowledgement was lost and readback was inconclusive',
      blockers: [
        {
          code: 'indeterminate_kargo_retry',
          stage: 'promotion',
          message: 'Lost acknowledgement; verify Kargo Promotion list before retrying',
        },
      ],
    })
    throw new DeploymentPolicyError(
      'indeterminate_kargo_retry',
      'Previous Kargo promotion retry outcome is indeterminate',
      updated.blockers,
      updated.id,
    )
  }

  return {
    inspectReleaseStatus: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = InspectReleaseStatusArgsSchema.parse(rawArgs)
      const auth = await authorize(context, 'inspect', 'inspect_release', args.application, rawArgs, false)
      const argo = await options.backend.getArgoApplication(
        auth.appPolicy.name,
        auth.appPolicy.argoNamespace,
        context.signal,
      )
      const kargo = await loadKargoEvidence(argo, auth.appPolicy, context.signal)
      const workloadHealth = await loadWorkloadHealthSummary(argo, context.signal)
      const observedAt = new Date(now()).toISOString()

      const effectiveSourceCommit =
        args.sourceCommit ??
        auth.scope.sourceCommit ??
        kargo?.selectedFreight?.images.find((img) => img.sourceRevision)?.sourceRevision ??
        (argo.source.targetRevision === 'main' ? argo.sync.revision : null) ??
        undefined

      const ci =
        args.includeCiEvidence && effectiveSourceCommit
          ? await options.ciVerifier.verifyCommitEligibility(
              {
                repository: auth.appPolicy.repository,
                sourceCommit: effectiveSourceCommit,
                targetBranch: argo.source.targetRevision ?? auth.appPolicy.expectedTargetRevision,
                expectedTargetRevisionSha: kargo?.latestPromotion?.generatedCommit ?? argo.sync.revision ?? undefined,
                requiredChecks: auth.appPolicy.requiredChecks,
                requireCurrentHead: false,
              },
              context.signal,
            )
          : null

      const { lifecycleStages, blockers } = buildLifecycleFromEvidence({
        observedAt,
        argo,
        ci,
        kargo: kargo
          ? {
              stage: kargo.stage,
              selectedFreight: kargo.selectedFreight,
              latestPromotion: kargo.latestPromotion,
            }
          : null,
      })

      let receipt: DeploymentReceipt | null = null
      if (args.recordReceipt) {
        receipt = await options.receipts.recordAudit({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'inspect_release',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: `inspect:${crypto.randomUUID()}`,
          canonicalArgumentHash: canonicalDeploymentHash(args),
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: effectiveSourceCommit ?? null,
          ciEvidence: ci ? (ci as unknown as Record<string, unknown>) : null,
          freightName: kargo?.selectedFreight?.name ?? null,
          eligibleImageDigests: kargo?.selectedFreight?.images ?? [],
          kargoPromotionName: kargo?.latestPromotion?.name ?? null,
          argoRevision: argo.sync.revision,
          diffDigest: argo.diffDigest,
          workloadHealth,
          lifecycleStages,
          blockers,
          state: 'succeeded',
        })
      }

      return {
        observedAt,
        environment: options.policy.environment,
        application: auth.appPolicy.name,
        authorizationMode: auth.authorizationMode,
        argo,
        kargo: kargo
          ? {
              stage: {
                name: kargo.stage.name,
                namespace: kargo.stage.namespace,
                phase: kargo.stage.phase,
                health: kargo.stage.health,
                message: kargo.stage.message,
                currentFreightNames: kargo.stage.currentFreightNames,
                lastPromotion: kargo.stage.lastPromotion,
              },
              selectedFreight: kargo.selectedFreight,
              recentPromotions: kargo.promotions.slice(0, 10),
            }
          : null,
        workloadHealth,
        ciEvidence: ci,
        lifecycleStages,
        blockers,
        receiptId: receipt?.id ?? null,
        note: 'Agent Job exit does not constitute production delivery; verify reconciliation, rollout, and bounded runtimeAcceptance checks.',
      }
    },

    inspectScopedWorkload: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = InspectScopedWorkloadArgsSchema.parse(rawArgs)
      const auth = await authorize(context, 'inspect', 'inspect_release', args.application, rawArgs, false)
      const argo = await options.backend.getArgoApplication(
        auth.appPolicy.name,
        auth.appPolicy.argoNamespace,
        context.signal,
      )

      const inspected = await options.backend.inspectWorkload(
        {
          resource: args.resource,
          namespace: auth.appPolicy.targetNamespace,
          name: args.name,
          uid: args.uid,
        },
        context.signal,
      )

      // Verify workload belongs to the scoped Argo Application (no cross-app / cross-namespace browsing).
      const chain = Array.isArray(inspected.chain) ? inspected.chain : []
      const ownedByApplication =
        argo.resources.some(
          (entry) => entry.namespace === auth.appPolicy.targetNamespace && entry.name === args.name,
        ) ||
        chain.some((item) => {
          const tracking = asString(readNested(item, ['tracking', 'argocd.argoproj.io/tracking-id']))
          return Boolean(tracking && tracking.startsWith(`${auth.appPolicy.name}:`))
        })
      if (!ownedByApplication) {
        throw new DeploymentPolicyError(
          'workload_out_of_scope',
          `Workload ${args.resource}/${args.name} does not belong to scoped Argo Application "${auth.appPolicy.name}"`,
        )
      }

      const targetUid = asString(readNested(chain[0], ['identity', 'uid'])) ?? args.uid
      const events = args.includeEvents
        ? await options.backend.listWorkloadEvents(auth.appPolicy.targetNamespace, args.name, targetUid, context.signal)
        : []

      let logSample = null
      if (args.logSample) {
        if (
          args.resource === 'pods' &&
          (args.logSample.pod !== args.name || (targetUid && args.logSample.podUid !== targetUid))
        ) {
          throw new DeploymentPolicyError('pod_scope_mismatch', 'logSample pod must match inspected scoped Pod')
        }
        if (args.resource !== 'pods') {
          const podInspected = await options.backend.inspectWorkload(
            {
              resource: 'pods',
              namespace: auth.appPolicy.targetNamespace,
              name: args.logSample.pod,
              uid: args.logSample.podUid,
            },
            context.signal,
          )
          const podChain = Array.isArray(podInspected.chain) ? podInspected.chain : []
          const podOwned = podChain.some((item) => {
            const tracking = asString(readNested(item, ['tracking', 'argocd.argoproj.io/tracking-id']))
            return Boolean(tracking && tracking.startsWith(`${auth.appPolicy.name}:`))
          })
          if (!podOwned) {
            throw new DeploymentPolicyError(
              'pod_out_of_scope',
              `Pod ${args.logSample.pod} does not belong to scoped Application "${auth.appPolicy.name}"`,
            )
          }
        }
        logSample = await options.backend.samplePodLogs(
          {
            namespace: auth.appPolicy.targetNamespace,
            pod: args.logSample.pod,
            podUid: args.logSample.podUid,
            container: args.logSample.container,
            tailLines: args.logSample.tailLines,
            sinceSeconds: args.logSample.sinceSeconds,
          },
          context.signal,
        )
      }

      return {
        observedAt: new Date(now()).toISOString(),
        application: auth.appPolicy.name,
        namespace: auth.appPolicy.targetNamespace,
        workload: inspected,
        events,
        logSample,
      }
    },

    inspectKargoStage: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = InspectKargoStageArgsSchema.parse(rawArgs)
      const auth = await authorize(context, 'inspect', 'inspect_release', args.application, rawArgs, false)
      const argo = await options.backend.getArgoApplication(
        auth.appPolicy.name,
        auth.appPolicy.argoNamespace,
        context.signal,
      )
      const kargo = await loadKargoEvidence(argo, auth.appPolicy, context.signal)
      if (!kargo) {
        throw new DeploymentPolicyError(
          'kargo_not_configured',
          `Application "${auth.appPolicy.name}" is not managed by an authorized Kargo Stage`,
        )
      }
      const latest = kargo.latestPromotion
      const activePromotion = kargo.promotions.find((entry) => entry.phase === 'Running' || entry.phase === 'Pending')
      const retryEligible = Boolean(
        latest &&
        (latest.phase === 'Failed' || latest.phase === 'Errored') &&
        !activePromotion &&
        kargo.selectedFreight &&
        latest.freight === kargo.selectedFreight.name,
      )
      return {
        observedAt: new Date(now()).toISOString(),
        application: auth.appPolicy.name,
        stage: {
          name: kargo.stage.name,
          namespace: kargo.stage.namespace,
          phase: kargo.stage.phase,
          health: kargo.stage.health,
          message: kargo.stage.message,
          currentFreightNames: kargo.stage.currentFreightNames,
          lastPromotion: kargo.stage.lastPromotion,
        },
        selectedFreight: kargo.selectedFreight,
        eligibleFreights: kargo.freights.slice(0, 15),
        recentPromotions: kargo.promotions.slice(0, 15),
        retryEligibility: {
          eligible: retryEligible,
          failedPromotionName: retryEligible ? latest!.name : null,
          selectedFreight: kargo.selectedFreight?.name ?? null,
          activePromotionName: activePromotion?.name ?? null,
        },
      }
    },

    syncArgoApplication: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = SyncArgoApplicationArgsSchema.parse(rawArgs)
      const auth = await authorize(context, 'sync_argo', 'sync_argo_application', args.application, rawArgs, true)

      if (!options.policy.enableMutations || !auth.appPolicy.allowManualSync) {
        const message = !options.policy.enableMutations
          ? 'Deployment mutations are disabled on this gateway'
          : `Manual Argo sync is disabled in server policy for application "${auth.appPolicy.name}"`
        const receiptId = await recordDeniedAudit({
          identity: auth.identity,
          operation: 'sync_argo_application',
          application: auth.appPolicy.name,
          args,
          code: 'mutations_disabled',
          message,
          approvedBy: auth.scope.approvedBy,
          authorizationMode: auth.authorizationMode,
        })
        throw new DeploymentPolicyError('mutations_disabled', message, [], receiptId)
      }

      if (auth.scope.sourceCommit && auth.scope.sourceCommit !== args.expectedSourceCommit) {
        const message = `Requested sourceCommit ${args.expectedSourceCommit.slice(0, 12)} does not match owner-approved scope ${auth.scope.sourceCommit.slice(0, 12)}`
        const receiptId = await recordDeniedAudit({
          identity: auth.identity,
          operation: 'sync_argo_application',
          application: auth.appPolicy.name,
          args,
          code: 'source_commit_mismatch',
          message,
          approvedBy: auth.scope.approvedBy,
          authorizationMode: auth.authorizationMode,
        })
        throw new DeploymentPolicyError('source_commit_mismatch', message, [], receiptId)
      }

      const argHash = canonicalDeploymentHash({
        application: args.application,
        expectedRevision: args.expectedRevision,
        expectedSourceCommit: args.expectedSourceCommit,
        expectedDiffDigest: args.expectedDiffDigest,
        expectedFreight: args.expectedFreight ?? null,
      })

      if (!args.dryRun) {
        const prior = await options.receipts.findByIdempotencyKey(
          auth.identity.agentRunUid,
          'sync_argo_application',
          args.idempotencyKey,
        )
        if (prior) {
          if (prior.canonicalArgumentHash !== argHash || prior.application !== auth.appPolicy.name) {
            throw new DeploymentPolicyError(
              'idempotency_conflict',
              'Idempotency key was already used with different deployment arguments or target application',
            )
          }
          if (prior.state === 'succeeded' || prior.state === 'already_satisfied') {
            return { status: 'idempotent_replay', mutated: false, receipt: prior }
          }
          if (prior.state === 'indeterminate') {
            throw new DeploymentPolicyError(
              'indeterminate_sync',
              'Previous Argo sync attempt with this idempotencyKey is indeterminate',
              prior.blockers,
              prior.id,
            )
          }
          if (prior.state === 'in_flight') {
            if (isRecentInFlight(prior)) {
              throw new DeploymentPolicyError(
                'mutation_in_progress',
                'An identical Argo sync is already in flight',
                [],
                prior.id,
              )
            }
            const reconciled = await reconcileArgoSyncReceipt(
              prior,
              auth.appPolicy,
              args.expectedRevision,
              context.signal,
            )
            return { status: 'reconciled_after_lost_ack', mutated: false, receipt: reconciled }
          }
        }
      }

      // 1. Fresh live Argo Application read + policy checks
      const argo = await options.backend.getArgoApplication(
        auth.appPolicy.name,
        auth.appPolicy.argoNamespace,
        context.signal,
      )
      assertArgoEvidenceFresh(argo)

      if (argo.source.path !== auth.appPolicy.sourcePath) {
        throw new DeploymentPolicyError(
          'source_path_mismatch',
          `Argo Application source path "${argo.source.path}" does not match allowed "${auth.appPolicy.sourcePath}"`,
        )
      }
      const requiredTargetRev = auth.appScope.targetRevision ?? auth.appPolicy.expectedTargetRevision
      if (argo.source.targetRevision !== requiredTargetRev) {
        throw new DeploymentPolicyError(
          'target_revision_mismatch',
          `Argo Application targetRevision "${argo.source.targetRevision}" does not match allowed "${requiredTargetRev}"`,
        )
      }
      if (argo.operationState?.phase === 'Running') {
        throw new DeploymentPolicyError(
          'sync_already_in_progress',
          `Argo Application "${argo.name}" already has a Running operation`,
        )
      }

      // 2. Kargo-managed applications must bind to selected eligible Freight + generated kargo/<stage> revision
      const kargo = await loadKargoEvidence(argo, auth.appPolicy, context.signal)
      let eligibleImages: EligibleImageDigestEvidence[] = []
      let freightName: string | null = null
      let promotionName: string | null = null
      if (argo.authorizedKargoStage || auth.appPolicy.kargoStage) {
        if (!kargo || !kargo.selectedFreight) {
          throw new DeploymentPolicyError('kargo_freight_missing', 'Kargo Stage has no selected eligible Freight')
        }
        if (!args.expectedFreight || args.expectedFreight !== kargo.selectedFreight.name) {
          throw new DeploymentPolicyError(
            'kargo_freight_mismatch',
            `Expected Freight "${args.expectedFreight ?? 'missing'}" does not match Stage selected Freight "${kargo.selectedFreight.name}"`,
          )
        }
        if (auth.appPolicy.kargoStage && argo.source.targetRevision !== auth.appPolicy.kargoStage.expectedBranch) {
          throw new DeploymentPolicyError(
            'kargo_branch_mismatch',
            `Kargo-managed Application must track "${auth.appPolicy.kargoStage.expectedBranch}", found "${argo.source.targetRevision}"`,
          )
        }
        const freightValidation = validateFreightImageReceipts(kargo.selectedFreight, args.expectedSourceCommit)
        if (!freightValidation.ok) {
          throw new DeploymentPolicyError(
            freightValidation.blockers[0]?.code ?? 'freight_ineligible',
            freightValidation.blockers.map((b) => b.message).join('; '),
            freightValidation.blockers,
          )
        }
        const matchingPromotion = kargo.promotions.find(
          (promo) => promo.freight === kargo.selectedFreight!.name && promo.generatedCommit === args.expectedRevision,
        )
        if (!matchingPromotion) {
          throw new DeploymentPolicyError(
            'kargo_revision_not_generated',
            `Expected revision ${args.expectedRevision.slice(0, 12)} was not generated by Stage "${kargo.stage.name}" for Freight "${kargo.selectedFreight.name}"`,
          )
        }
        eligibleImages = kargo.selectedFreight.images
        freightName = kargo.selectedFreight.name
        promotionName = matchingPromotion.name
      } else {
        if (args.expectedRevision !== args.expectedSourceCommit) {
          throw new DeploymentPolicyError(
            'revision_commit_mismatch',
            'Direct-main Argo sync requires expectedRevision to equal expectedSourceCommit',
          )
        }
      }

      // 3. Revalidate reviewed merge + CI + non-superseded revision server-side
      const ci = await options.ciVerifier.verifyCommitEligibility(
        {
          repository: auth.appPolicy.repository,
          sourceCommit: args.expectedSourceCommit,
          targetBranch: argo.source.targetRevision ?? auth.appPolicy.expectedTargetRevision,
          expectedTargetRevisionSha: args.expectedRevision,
          requiredChecks: auth.appPolicy.requiredChecks,
          requireCurrentHead: true,
        },
        context.signal,
      )
      if (!ci.verified) {
        const receiptId = await recordDeniedAudit({
          identity: auth.identity,
          operation: 'sync_argo_application',
          application: auth.appPolicy.name,
          args,
          code: ci.blockers[0]?.code ?? 'ci_gate_failed',
          message: ci.blockers.map((b) => b.message).join('; '),
          approvedBy: auth.scope.approvedBy,
          authorizationMode: auth.authorizationMode,
        })
        throw new DeploymentPolicyError(
          ci.blockers[0]?.code ?? 'ci_gate_failed',
          ci.blockers.map((b) => b.message).join('; '),
          ci.blockers,
          receiptId,
        )
      }

      // 4. Already synced & healthy at exact expectedRevision -> do NOT repeat completed sync
      const observedAt = new Date(now()).toISOString()
      if (
        argo.sync.status === 'Synced' &&
        argo.sync.revision === args.expectedRevision &&
        argo.health.status === 'Healthy'
      ) {
        const workloadHealth = await loadWorkloadHealthSummary(argo, context.signal)
        const { lifecycleStages, blockers } = buildLifecycleFromEvidence({
          observedAt,
          argo,
          ci,
          kargo: kargo
            ? { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: kargo.latestPromotion }
            : null,
        })
        const reserved = await options.receipts.reserve({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'sync_argo_application',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: args.idempotencyKey,
          canonicalArgumentHash: argHash,
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: args.expectedSourceCommit,
          ciEvidence: ci as unknown as Record<string, unknown>,
          freightName,
          eligibleImageDigests: eligibleImages,
          kargoPromotionName: promotionName,
          argoRevision: argo.sync.revision,
          diffDigest: argo.diffDigest,
          workloadHealth,
          lifecycleStages,
          blockers,
        })
        const receipt =
          reserved.receipt.state === 'preparing'
            ? await options.receipts.complete(reserved.receipt.id, {
                state: 'already_satisfied',
                argoRevision: argo.sync.revision,
                diffDigest: argo.diffDigest,
                workloadHealth,
                lifecycleStages,
                blockers,
              })
            : reserved.receipt
        return {
          status: 'already_satisfied',
          mutated: false,
          message: `Application "${argo.name}" is already Synced and Healthy at ${args.expectedRevision.slice(0, 12)}; skipped duplicate sync.`,
          receipt,
        }
      }

      // 5. Revalidate live diff digest, forbid destructive pruning, forbid permission/secret resource changes
      if (argo.diffDigest !== args.expectedDiffDigest) {
        throw new DeploymentPolicyError(
          'diff_changed',
          `Live Argo diff digest changed since inspection (expected=${args.expectedDiffDigest.slice(0, 12)}, live=${argo.diffDigest.slice(0, 12)})`,
          [{ code: 'diff_changed', stage: 'reconciliation', message: 'Re-inspect release status before syncing' }],
        )
      }
      if (argo.pruningResources.length > 0) {
        throw new DeploymentPolicyError(
          'destructive_prune_denied',
          `Refusing Argo sync because resources require pruning: ${argo.pruningResources.map((r) => `${r.kind}/${r.name}`).join(', ')}`,
          [{ code: 'destructive_prune_denied', stage: 'reconciliation', message: 'Destructive pruning is forbidden' }],
        )
      }
      if (argo.forbiddenDiffResources.length > 0) {
        throw new DeploymentPolicyError(
          'forbidden_diff_resource',
          `Refusing Argo sync touching sensitive RBAC/Secret/Admission resources: ${argo.forbiddenDiffResources.map((r) => `${r.kind}/${r.name}`).join(', ')}`,
          [
            {
              code: 'forbidden_diff_resource',
              stage: 'reconciliation',
              message: 'Sensitive permission/credential diff denied',
            },
          ],
        )
      }

      const preflightStages = buildLifecycleFromEvidence({
        observedAt,
        argo,
        ci,
        kargo: kargo
          ? { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: kargo.latestPromotion }
          : null,
      })

      if (args.dryRun) {
        return {
          status: 'dry_run_passed',
          mutated: false,
          application: argo.name,
          expectedRevision: args.expectedRevision,
          expectedSourceCommit: args.expectedSourceCommit,
          freightName,
          diffDigest: argo.diffDigest,
          preservesManualSyncPolicy: argo.syncPolicy.isManual,
          lifecycleStages: preflightStages.lifecycleStages,
        }
      }

      // 6. Durable receipt reservation + claim + lost-ack safe execution

      let reservation
      try {
        reservation = await options.receipts.reserve({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'sync_argo_application',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: args.idempotencyKey,
          canonicalArgumentHash: argHash,
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: args.expectedSourceCommit,
          ciEvidence: ci as unknown as Record<string, unknown>,
          freightName,
          eligibleImageDigests: eligibleImages,
          kargoPromotionName: promotionName,
          argoRevision: args.expectedRevision,
          diffDigest: argo.diffDigest,
          lifecycleStages: preflightStages.lifecycleStages,
          blockers: preflightStages.blockers,
        })
      } catch (error) {
        if (error instanceof DeploymentReceiptConflictError) {
          throw new DeploymentPolicyError(error.code, error.message)
        }
        throw error
      }

      const existing = reservation.receipt
      if (existing.state === 'succeeded' || existing.state === 'already_satisfied') {
        return { status: 'idempotent_replay', mutated: false, receipt: existing }
      }
      if (existing.state === 'indeterminate') {
        throw new DeploymentPolicyError(
          'indeterminate_sync',
          'Previous Argo sync attempt with this idempotencyKey is indeterminate',
          existing.blockers,
          existing.id,
        )
      }
      if (existing.state === 'in_flight') {
        if (isRecentInFlight(existing)) {
          throw new DeploymentPolicyError(
            'mutation_in_progress',
            'An identical Argo sync is already in flight',
            [],
            existing.id,
          )
        }
        const reconciled = await reconcileArgoSyncReceipt(
          existing,
          auth.appPolicy,
          args.expectedRevision,
          context.signal,
        )
        return { status: 'reconciled_after_lost_ack', mutated: false, receipt: reconciled }
      }

      const claimed = await options.receipts.claim(existing.id)
      if (!claimed) {
        const current = await options.receipts.get(existing.id)
        if (current && (current.state === 'succeeded' || current.state === 'already_satisfied')) {
          return { status: 'idempotent_replay', mutated: false, receipt: current }
        }
        throw new DeploymentPolicyError('mutation_in_progress', 'Could not claim Argo sync receipt', [], existing.id)
      }

      try {
        await options.backend.triggerArgoSync(
          {
            application: auth.appPolicy.name,
            argoNamespace: auth.appPolicy.argoNamespace,
            revision: args.expectedRevision,
            syncOptions: argo.syncPolicy.syncOptions,
            initiatedBy: DEPLOYMENT_MCP_GATEWAY,
            receiptId: claimed.id,
            agentRunUid: auth.identity.agentRunUid,
          },
          context.signal,
        )
        const postArgo = await options.backend.getArgoApplication(
          auth.appPolicy.name,
          auth.appPolicy.argoNamespace,
          context.signal,
        )
        const workloadHealth = await loadWorkloadHealthSummary(postArgo, context.signal)
        const postLifecycle = buildLifecycleFromEvidence({
          observedAt: new Date(now()).toISOString(),
          argo: postArgo,
          ci,
          kargo: kargo
            ? { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: kargo.latestPromotion }
            : null,
        })
        const completed = await options.receipts.complete(claimed.id, {
          state: 'succeeded',
          argoRevision: postArgo.sync.revision ?? args.expectedRevision,
          diffDigest: postArgo.diffDigest,
          workloadHealth,
          lifecycleStages: postLifecycle.lifecycleStages,
          blockers: postLifecycle.blockers,
        })
        return {
          status: 'sync_triggered',
          mutated: true,
          preservesManualSyncPolicy: postArgo.syncPolicy.isManual,
          receipt: completed,
        }
      } catch (error) {
        if (error instanceof DeliveryBackendError && error.httpStatus === 403) {
          const failed = await options.receipts.complete(claimed.id, {
            state: 'failed',
            errorCode: error.code,
            errorMessage: error.message,
            blockers: [{ code: error.code, stage: 'reconciliation', message: error.message }],
          })
          throw new DeploymentPolicyError(error.code, error.message, failed.blockers, failed.id)
        }
        const reconciled = await reconcileArgoSyncReceipt(
          claimed,
          auth.appPolicy,
          args.expectedRevision,
          context.signal,
        )
        return { status: 'reconciled_after_lost_ack', mutated: true, receipt: reconciled }
      }
    },

    retryKargoPromotion: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = RetryKargoPromotionArgsSchema.parse(rawArgs)
      const auth = await authorize(
        context,
        'retry_kargo_promotion',
        'retry_kargo_promotion',
        args.application,
        rawArgs,
        true,
      )

      if (!options.policy.enableMutations || !auth.appPolicy.allowKargoRetry) {
        const message = !options.policy.enableMutations
          ? 'Deployment mutations are disabled on this gateway'
          : `Kargo promotion retry is disabled in server policy for application "${auth.appPolicy.name}"`
        const receiptId = await recordDeniedAudit({
          identity: auth.identity,
          operation: 'retry_kargo_promotion',
          application: auth.appPolicy.name,
          args,
          code: 'mutations_disabled',
          message,
          approvedBy: auth.scope.approvedBy,
          authorizationMode: auth.authorizationMode,
        })
        throw new DeploymentPolicyError('mutations_disabled', message, [], receiptId)
      }

      if (auth.scope.sourceCommit && auth.scope.sourceCommit !== args.expectedSourceCommit) {
        throw new DeploymentPolicyError(
          'source_commit_mismatch',
          `Requested sourceCommit ${args.expectedSourceCommit.slice(0, 12)} does not match owner-approved scope`,
        )
      }

      const argo = await options.backend.getArgoApplication(
        auth.appPolicy.name,
        auth.appPolicy.argoNamespace,
        context.signal,
      )
      const kargo = await loadKargoEvidence(argo, auth.appPolicy, context.signal)
      if (!kargo || !kargo.selectedFreight) {
        throw new DeploymentPolicyError(
          'kargo_not_configured',
          `Application "${auth.appPolicy.name}" has no eligible Kargo Stage/Freight`,
        )
      }

      const argHash = canonicalDeploymentHash({
        application: args.application,
        failedPromotionName: args.failedPromotionName,
        expectedFreight: args.expectedFreight,
        expectedSourceCommit: args.expectedSourceCommit,
      })

      if (!args.dryRun) {
        const prior = await options.receipts.findByIdempotencyKey(
          auth.identity.agentRunUid,
          'retry_kargo_promotion',
          args.idempotencyKey,
        )
        if (prior) {
          if (prior.canonicalArgumentHash !== argHash || prior.application !== auth.appPolicy.name) {
            throw new DeploymentPolicyError(
              'idempotency_conflict',
              'Idempotency key was already used with different deployment arguments or target application',
            )
          }
          if (prior.state === 'succeeded' || prior.state === 'already_satisfied') {
            return { status: 'idempotent_replay', mutated: false, receipt: prior }
          }
          if (prior.state === 'indeterminate') {
            throw new DeploymentPolicyError(
              'indeterminate_kargo_retry',
              'Previous Kargo retry is indeterminate',
              prior.blockers,
              prior.id,
            )
          }
          if (prior.state === 'in_flight') {
            if (isRecentInFlight(prior)) {
              throw new DeploymentPolicyError(
                'mutation_in_progress',
                'Identical Kargo promotion retry is already in flight',
                [],
                prior.id,
              )
            }
            const reconciled = await reconcileKargoRetryReceipt(prior, kargo.stage, context.signal)
            return { status: 'reconciled_after_lost_ack', mutated: false, receipt: reconciled }
          }
        }
      }
      if (
        auth.appScope.kargoStage &&
        (auth.appScope.kargoStage.namespace !== kargo.stage.namespace ||
          auth.appScope.kargoStage.name !== kargo.stage.name)
      ) {
        throw new DeploymentPolicyError(
          'kargo_stage_denied',
          'Authorized Kargo Stage does not match owner-approved scope',
        )
      }
      if (kargo.selectedFreight.name !== args.expectedFreight) {
        throw new DeploymentPolicyError(
          'kargo_freight_superseded',
          `Expected Freight "${args.expectedFreight}" is no longer the Stage's selected Freight "${kargo.selectedFreight.name}"`,
        )
      }
      if (kargo.stage.promotionTemplateSteps.length === 0) {
        throw new DeploymentPolicyError('kargo_template_missing', 'Kargo Stage promotionTemplate steps are missing')
      }

      const failedPromotion = kargo.promotions.find((entry) => entry.name === args.failedPromotionName)
      if (!failedPromotion) {
        throw new DeploymentPolicyError(
          'promotion_not_found',
          `Failed Promotion "${args.failedPromotionName}" was not found for Stage "${kargo.stage.name}"`,
        )
      }
      if (failedPromotion.freight !== args.expectedFreight) {
        throw new DeploymentPolicyError(
          'promotion_freight_mismatch',
          `Promotion "${failedPromotion.name}" targeted Freight "${failedPromotion.freight}", not "${args.expectedFreight}"`,
        )
      }
      if (failedPromotion.phase !== 'Failed' && failedPromotion.phase !== 'Errored') {
        throw new DeploymentPolicyError(
          'promotion_not_failed',
          `Promotion "${failedPromotion.name}" is in phase "${failedPromotion.phase}" and cannot be retried`,
        )
      }

      const activePromotion = kargo.promotions.find((entry) => entry.phase === 'Running' || entry.phase === 'Pending')
      if (activePromotion) {
        throw new DeploymentPolicyError(
          'promotion_in_progress',
          `Stage "${kargo.stage.name}" already has active Promotion "${activePromotion.name}" (${activePromotion.phase})`,
        )
      }
      const succeededForFreight = kargo.promotions.find(
        (entry) => entry.freight === args.expectedFreight && entry.phase === 'Succeeded',
      )
      if (succeededForFreight) {
        const observedAt = new Date(now()).toISOString()
        const lifecycle = buildLifecycleFromEvidence({
          observedAt,
          argo,
          kargo: { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: succeededForFreight },
        })
        const reserved = await options.receipts.reserve({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'retry_kargo_promotion',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: args.idempotencyKey,
          canonicalArgumentHash: argHash,
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: args.expectedSourceCommit,
          freightName: kargo.selectedFreight.name,
          eligibleImageDigests: kargo.selectedFreight.images,
          kargoPromotionName: succeededForFreight.name,
          argoRevision: succeededForFreight.generatedCommit ?? argo.sync.revision,
          lifecycleStages: lifecycle.lifecycleStages,
          blockers: lifecycle.blockers,
        })
        const receipt =
          reserved.receipt.state === 'preparing'
            ? await options.receipts.complete(reserved.receipt.id, {
                state: 'already_satisfied',
                kargoPromotionName: succeededForFreight.name,
                argoRevision: succeededForFreight.generatedCommit ?? argo.sync.revision,
                lifecycleStages: lifecycle.lifecycleStages,
                blockers: lifecycle.blockers,
              })
            : reserved.receipt
        return {
          status: 'already_satisfied',
          mutated: false,
          message: `Freight "${args.expectedFreight}" already succeeded via Promotion "${succeededForFreight.name}"`,
          receipt,
        }
      }

      const freightValidation = validateFreightImageReceipts(kargo.selectedFreight, args.expectedSourceCommit)
      if (!freightValidation.ok) {
        throw new DeploymentPolicyError(
          freightValidation.blockers[0]?.code ?? 'freight_ineligible',
          freightValidation.blockers.map((b) => b.message).join('; '),
          freightValidation.blockers,
        )
      }

      const ci = await options.ciVerifier.verifyCommitEligibility(
        {
          repository: auth.appPolicy.repository,
          sourceCommit: args.expectedSourceCommit,
          targetBranch: auth.appPolicy.kargoStage?.expectedBranch ?? argo.source.targetRevision ?? 'main',
          requiredChecks: auth.appPolicy.requiredChecks,
          requireCurrentHead: false,
        },
        context.signal,
      )
      if (!ci.verified) {
        throw new DeploymentPolicyError(
          ci.blockers[0]?.code ?? 'ci_gate_failed',
          ci.blockers.map((b) => b.message).join('; '),
          ci.blockers,
        )
      }

      const priorRetries = await options.receipts.countRetriesForFreight(
        auth.identity.agentRunUid,
        auth.appPolicy.name,
        args.expectedFreight,
      )
      if (priorRetries >= options.policy.maxKargoRetriesPerFreight) {
        throw new DeploymentPolicyError(
          'retry_limit_exceeded',
          `Retry limit (${options.policy.maxKargoRetriesPerFreight}) reached for Freight "${args.expectedFreight}"`,
        )
      }

      const observedAt = new Date(now()).toISOString()
      const preflight = buildLifecycleFromEvidence({
        observedAt,
        argo,
        ci,
        kargo: { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: failedPromotion },
      })

      if (args.dryRun) {
        return {
          status: 'dry_run_passed',
          mutated: false,
          application: auth.appPolicy.name,
          stage: `${kargo.stage.namespace}/${kargo.stage.name}`,
          freight: kargo.selectedFreight.name,
          failedPromotionName: failedPromotion.name,
          lifecycleStages: preflight.lifecycleStages,
        }
      }

      let reservation
      try {
        reservation = await options.receipts.reserve({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'retry_kargo_promotion',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: args.idempotencyKey,
          canonicalArgumentHash: argHash,
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: args.expectedSourceCommit,
          ciEvidence: ci as unknown as Record<string, unknown>,
          freightName: kargo.selectedFreight.name,
          eligibleImageDigests: kargo.selectedFreight.images,
          argoRevision: argo.sync.revision,
          lifecycleStages: preflight.lifecycleStages,
          blockers: preflight.blockers,
        })
      } catch (error) {
        if (error instanceof DeploymentReceiptConflictError) {
          throw new DeploymentPolicyError(error.code, error.message)
        }
        throw error
      }

      const existing = reservation.receipt
      if (existing.state === 'succeeded' || existing.state === 'already_satisfied') {
        return { status: 'idempotent_replay', mutated: false, receipt: existing }
      }
      if (existing.state === 'indeterminate') {
        throw new DeploymentPolicyError(
          'indeterminate_kargo_retry',
          'Previous Kargo retry is indeterminate',
          existing.blockers,
          existing.id,
        )
      }
      if (existing.state === 'in_flight') {
        if (isRecentInFlight(existing)) {
          throw new DeploymentPolicyError(
            'mutation_in_progress',
            'Identical Kargo promotion retry is already in flight',
            [],
            existing.id,
          )
        }
        const reconciled = await reconcileKargoRetryReceipt(existing, kargo.stage, context.signal)
        return { status: 'reconciled_after_lost_ack', mutated: false, receipt: reconciled }
      }

      const claimed = await options.receipts.claim(existing.id)
      if (!claimed) {
        const current = await options.receipts.get(existing.id)
        if (current && (current.state === 'succeeded' || current.state === 'already_satisfied')) {
          return { status: 'idempotent_replay', mutated: false, receipt: current }
        }
        throw new DeploymentPolicyError('mutation_in_progress', 'Could not claim Kargo retry receipt', [], existing.id)
      }

      const manifest = buildKargoRetryPromotionManifest({
        stage: kargo.stage,
        freightName: kargo.selectedFreight.name,
        failedPromotionName: failedPromotion.name,
        receiptId: claimed.id,
        agentRunUid: auth.identity.agentRunUid,
      })

      try {
        const created = await options.backend.createKargoPromotion(kargo.stage.namespace, manifest, context.signal)
        const postLifecycle = buildLifecycleFromEvidence({
          observedAt: new Date(now()).toISOString(),
          argo,
          ci,
          kargo: { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: created.promotion },
        })
        const completed = await options.receipts.complete(claimed.id, {
          state: 'succeeded',
          kargoPromotionName: created.promotion.name,
          argoRevision: created.promotion.generatedCommit ?? argo.sync.revision,
          lifecycleStages: postLifecycle.lifecycleStages,
          blockers: postLifecycle.blockers,
        })
        return {
          status: created.created ? 'promotion_retry_created' : 'promotion_retry_adopted',
          mutated: created.created,
          promotion: created.promotion,
          receipt: completed,
        }
      } catch (error) {
        if (error instanceof DeliveryBackendError && error.httpStatus === 403) {
          const failed = await options.receipts.complete(claimed.id, {
            state: 'failed',
            errorCode: error.code,
            errorMessage: error.message,
            blockers: [{ code: error.code, stage: 'promotion', message: error.message }],
          })
          throw new DeploymentPolicyError(error.code, error.message, failed.blockers, failed.id)
        }
        const reconciled = await reconcileKargoRetryReceipt(claimed, kargo.stage, context.signal)
        return { status: 'reconciled_after_lost_ack', mutated: true, receipt: reconciled }
      }
    },

    runApplicationChecks: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = RunApplicationChecksArgsSchema.parse(rawArgs)
      const auth = await authorize(context, 'app_check', 'run_application_checks', args.application, rawArgs, false)

      const catalogIds = new Set(listApprovedChecksForApplication(auth.appPolicy.name).map((check) => check.id))
      const policyAllowed =
        auth.appPolicy.approvedChecks.length > 0
          ? auth.appPolicy.approvedChecks.filter((id) => catalogIds.has(id))
          : [...catalogIds]
      const scopeAllowed = auth.appScope.checks
        ? policyAllowed.filter((id) => auth.appScope.checks!.includes(id))
        : policyAllowed
      const requested = args.checks ?? scopeAllowed

      if (requested.length === 0) {
        throw new DeploymentPolicyError(
          'no_approved_checks',
          `No approved bounded checks exist for "${auth.appPolicy.name}"`,
        )
      }
      const deniedChecks = requested.filter((id) => !scopeAllowed.includes(id))
      if (deniedChecks.length > 0) {
        const message = `Disallowed application check(s): ${deniedChecks.join(', ')}`
        const receiptId = await recordDeniedAudit({
          identity: auth.identity,
          operation: 'run_application_checks',
          application: auth.appPolicy.name,
          args,
          code: 'check_denied',
          message,
          approvedBy: auth.scope.approvedBy,
          authorizationMode: auth.authorizationMode,
        })
        throw new DeploymentPolicyError('check_denied', message, [], receiptId)
      }

      const [argo, checkResults] = await Promise.all([
        options.backend.getArgoApplication(auth.appPolicy.name, auth.appPolicy.argoNamespace, context.signal),
        options.checkRunner.runChecks(auth.appPolicy.name, requested, context.signal),
      ])
      const kargo = await loadKargoEvidence(argo, auth.appPolicy, context.signal)
      const workloadHealth = await loadWorkloadHealthSummary(argo, context.signal)
      const observedAt = new Date(now()).toISOString()
      const { lifecycleStages, blockers } = buildLifecycleFromEvidence({
        observedAt,
        argo,
        kargo: kargo
          ? { stage: kargo.stage, selectedFreight: kargo.selectedFreight, latestPromotion: kargo.latestPromotion }
          : null,
        checks: checkResults,
      })

      const allPassed = checkResults.every((result) => result.status === 'passed')
      let receipt: DeploymentReceipt
      if (args.receiptId) {
        const existing = await options.receipts.get(args.receiptId)
        if (
          !existing ||
          existing.agentRunUid !== auth.identity.agentRunUid ||
          existing.application !== auth.appPolicy.name
        ) {
          throw new DeploymentPolicyError(
            'receipt_not_found',
            'Target receipt does not exist for this AgentRun and application',
          )
        }
        const mergedStages: DeploymentLifecycleStages = {
          ...existing.lifecycleStages,
          reconciliation: lifecycleStages.reconciliation,
          rollout: lifecycleStages.rollout,
          runtimeAcceptance: lifecycleStages.runtimeAcceptance,
        }
        const updated = await options.receipts.attachAcceptanceChecks(existing.id, {
          checks: checkResults,
          workloadHealth,
          lifecycleStages: mergedStages,
          blockers,
        })
        if (!updated) throw new DeploymentPolicyError('receipt_not_found', 'Could not update target delivery receipt')
        receipt = updated
      } else {
        receipt = await options.receipts.recordAudit({
          agentRunUid: auth.identity.agentRunUid,
          agentRunName: auth.identity.agentRun,
          agentRunNamespace: auth.identity.namespace,
          providerName: auth.identity.providerName,
          serviceAccount: auth.identity.serviceAccount,
          operation: 'run_application_checks',
          application: auth.appPolicy.name,
          environment: options.policy.environment,
          idempotencyKey: `checks:${crypto.randomUUID()}`,
          canonicalArgumentHash: canonicalDeploymentHash(args),
          authorizationMode: auth.authorizationMode,
          authorizationReceiptId: auth.authorizationReceiptId,
          approvedBy: auth.scope.approvedBy,
          sourceCommit: auth.scope.sourceCommit ?? null,
          freightName: kargo?.selectedFreight?.name ?? null,
          eligibleImageDigests: kargo?.selectedFreight?.images ?? [],
          kargoPromotionName: kargo?.latestPromotion?.name ?? null,
          argoRevision: argo.sync.revision,
          diffDigest: argo.diffDigest,
          workloadHealth,
          acceptanceChecks: checkResults,
          lifecycleStages,
          blockers,
          state: allPassed ? 'succeeded' : 'failed',
          errorCode: allPassed ? null : 'acceptance_check_failed',
          errorMessage: allPassed ? null : blockers.map((b) => b.message).join('; '),
        })
      }

      return {
        observedAt,
        application: auth.appPolicy.name,
        allPassed,
        checks: checkResults,
        lifecycleStages: receipt.lifecycleStages,
        blockers: receipt.blockers,
        receiptId: receipt.id,
      }
    },

    getDeliveryReceipt: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = GetDeliveryReceiptArgsSchema.parse(rawArgs)
      const scope = parseAgentRunDeploymentScope(context.identity.run, {
        now,
        requirePresent: true,
        checkExpiry: false,
      })
      if (!scope) throw new DeploymentPolicyError('scope_missing', 'Deployment scope annotation is required')
      const receipt = await options.receipts.get(args.receiptId)
      if (!receipt || receipt.agentRunUid !== context.identity.agentRunUid) {
        throw new DeploymentPolicyError('receipt_not_found', 'Delivery receipt not found for this AgentRun')
      }
      return { receipt }
    },

    listDeliveryReceipts: async (rawArgs: unknown, context: DeploymentCallContext) => {
      const args = ListDeliveryReceiptsArgsSchema.parse(rawArgs)
      const scope = parseAgentRunDeploymentScope(context.identity.run, {
        now,
        requirePresent: true,
        checkExpiry: false,
      })
      if (!scope) throw new DeploymentPolicyError('scope_missing', 'Deployment scope annotation is required')
      if (args.application && !scope.applications.some((entry) => entry.name === args.application)) {
        throw new DeploymentPolicyError(
          'application_denied',
          `Application "${args.application}" is outside this AgentRun's deployment scope`,
        )
      }
      const all = await options.receipts.listByAgentRun(context.identity.agentRunUid, args.limit)
      const receipts = args.application ? all.filter((entry) => entry.application === args.application) : all
      return { receipts }
    },
  }
}

export type DeploymentMcpService = ReturnType<typeof createDeploymentMcpService>
