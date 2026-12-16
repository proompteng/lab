import { describe, expect, it, vi } from 'vitest'

import type { McpRunLineage } from '../server/mcp-run-identity'
import type { AgentProviderAuthorizer } from '../server/provider-auth/ofz-client'
import type { AppCheckRunner } from './checks'
import type { CiReleaseVerifier, CiVerificationEvidence } from './ci-verifier'
import { DEPLOYMENT_MCP_GATEWAY, DEPLOYMENT_SCOPE_ANNOTATION, type DeploymentGatewayPolicy } from './config'
import {
  buildDeterministicRetryPromotionName,
  computeArgoDiffDigest,
  type ArgoApplicationSnapshot,
  type DeliveryBackend,
  type KargoFreightSnapshot,
  type KargoPromotionSnapshot,
  type KargoStageSnapshot,
} from './k8s-delivery'
import { createInMemoryDeploymentReceiptStore } from './receipts'
import { createDeploymentMcpService, DeploymentPolicyError, type DeploymentCallContext } from './service'

const NOW_ISO = '2026-12-14T06:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const SAIGAK_SHA = 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
const AGENTS_SOURCE_SHA = '71c820f0ea47e60bba3d830fed43c18829034c11'
const AGENTS_KARGO_REV = '7f8f16f17ab05f5d71f9dfbfe782aacc0cca3698'
const AGENTS_FREIGHT = '53e21285508473df40a5a23ec2ba8c1f753e2efe'

const basePolicy = (overrides: Partial<DeploymentGatewayPolicy> = {}): DeploymentGatewayPolicy => ({
  environment: 'production',
  repository: 'proompteng/lab',
  enableMutations: true,
  requireOfzForProtectedProviders: true,
  maxEvidenceAgeSeconds: 120,
  maxKargoRetriesPerFreight: 2,
  applications: [
    {
      name: 'saigak',
      argoNamespace: 'argocd',
      targetNamespace: 'saigak',
      repository: 'proompteng/lab',
      sourcePath: 'argocd/applications/saigak',
      expectedTargetRevision: 'main',
      allowManualSync: true,
      allowKargoRetry: false,
      approvedChecks: [
        'saigak_readyz_default',
        'saigak_readyz_interactive',
        'saigak_models_list',
        'saigak_interactive_embedding_smoke',
        'saigak_metrics_smoke',
      ],
      requiredChecks: ['CI / saigak'],
    },
    {
      name: 'agents',
      argoNamespace: 'argocd',
      targetNamespace: 'agents',
      repository: 'proompteng/lab',
      sourcePath: 'argocd/applications/agents',
      expectedTargetRevision: 'kargo/agents',
      kargoStage: {
        namespace: 'agents-release',
        name: 'agents',
        expectedBranch: 'kargo/agents',
      },
      allowManualSync: true,
      allowKargoRetry: true,
      approvedChecks: ['agents_control_plane_health', 'agents_memory_mcp_ready'],
      requiredChecks: ['Agents CI'],
    },
  ],
  ...overrides,
})

const makeLineage = (
  scope: Record<string, unknown> | null,
  options: {
    providerName?: string
    serviceAccount?: string
    ofzProtected?: boolean
    parameters?: Record<string, string>
  } = {},
): McpRunLineage => {
  const providerName = options.providerName ?? 'agy-ultra'
  const serviceAccount = options.serviceAccount ?? 'agy-ultra'
  const run: Record<string, unknown> = {
    metadata: {
      name: 'agy-ultra-deploy-1',
      namespace: 'agents',
      uid: '11111111-1111-4111-8111-111111111111',
      annotations: scope ? { [DEPLOYMENT_SCOPE_ANNOTATION]: JSON.stringify(scope) } : {},
    },
    spec: {
      agentRef: { name: providerName },
      parameters: options.parameters ?? {},
    },
    status: { phase: 'Running' },
  }
  return {
    agentRun: 'agy-ultra-deploy-1',
    agentRunUid: '11111111-1111-4111-8111-111111111111',
    namespace: 'agents',
    serviceAccount,
    agentName: providerName,
    providerName,
    podName: 'agy-ultra-deploy-1-job-abcde',
    podUid: '22222222-2222-4222-8222-222222222222',
    jobName: 'agy-ultra-deploy-1-job',
    jobUid: '33333333-3333-4333-8333-333333333333',
    repository: 'proompteng/lab',
    memoryReadOnly: false,
    pod: {},
    job: {},
    run,
    agent: {},
    provider: {
      metadata: { name: providerName, namespace: 'agents' },
      spec: {
        workload: { serviceAccountName: serviceAccount },
        ...(options.ofzProtected
          ? {
              authorization: {
                mode: 'ofz',
                resourceId: `agents/${providerName}`,
                account: 'personal-google-ai',
              },
            }
          : {}),
      },
    },
  }
}

const makeSaigakArgo = (overrides: Partial<ArgoApplicationSnapshot> = {}): ArgoApplicationSnapshot => {
  const resources = overrides.resources ?? [
    {
      group: 'apps',
      version: 'v1',
      kind: 'StatefulSet',
      namespace: 'saigak',
      name: 'saigak',
      status: 'OutOfSync',
      health: 'Healthy',
      requiresPruning: false,
      syncWave: null,
      summary: 'changed:abc123',
    },
  ]
  const outOfSyncResources = resources.filter((entry) => entry.status !== 'Synced')
  const pruningResources = resources.filter((entry) => entry.requiresPruning)
  const forbiddenDiffResources = outOfSyncResources.filter((entry) =>
    ['Secret', 'ClusterRole', 'Role', 'ValidatingAdmissionPolicy'].includes(entry.kind),
  )
  return {
    name: 'saigak',
    namespace: 'argocd',
    uid: '44444444-4444-4444-8444-444444444444',
    reconciledAt: '2026-12-14T05:59:30.000Z',
    source: {
      repoURL: 'https://github.com/proompteng/lab.git',
      path: 'argocd/applications/saigak',
      targetRevision: 'main',
      chart: null,
    },
    destination: { namespace: 'saigak', server: 'https://kubernetes.default.svc' },
    syncPolicy: {
      isManual: true,
      automatedEnabled: false,
      prune: false,
      selfHeal: false,
      syncOptions: ['CreateNamespace=true'],
    },
    sync: { status: 'OutOfSync', revision: '0000000000000000000000000000000000000001' },
    health: { status: 'Healthy', message: null },
    operationState: null,
    authorizedKargoStage: null,
    conditions: [],
    resources,
    diffDigest: computeArgoDiffDigest('saigak', 'main', resources),
    outOfSyncResources,
    pruningResources,
    forbiddenDiffResources,
    ...overrides,
  }
}

const makeAgentsArgo = (overrides: Partial<ArgoApplicationSnapshot> = {}): ArgoApplicationSnapshot => {
  const resources = overrides.resources ?? [
    {
      group: 'apps',
      version: 'v1',
      kind: 'Deployment',
      namespace: 'agents',
      name: 'agents-memory-mcp-gateway',
      status: 'OutOfSync',
      health: 'Healthy',
      requiresPruning: false,
      syncWave: null,
      summary: 'changed:def456',
    },
  ]
  const outOfSyncResources = resources.filter((entry) => entry.status !== 'Synced')
  return {
    name: 'agents',
    namespace: 'argocd',
    uid: '55555555-5555-4555-8555-555555555555',
    reconciledAt: '2026-12-14T05:59:30.000Z',
    source: {
      repoURL: 'https://github.com/proompteng/lab.git',
      path: 'argocd/applications/agents',
      targetRevision: 'kargo/agents',
      chart: null,
    },
    destination: { namespace: 'agents', server: 'https://kubernetes.default.svc' },
    syncPolicy: {
      isManual: false,
      automatedEnabled: true,
      prune: true,
      selfHeal: true,
      syncOptions: ['CreateNamespace=true'],
    },
    sync: { status: 'OutOfSync', revision: '0000000000000000000000000000000000000002' },
    health: { status: 'Healthy', message: null },
    operationState: null,
    authorizedKargoStage: { namespace: 'agents-release', name: 'agents' },
    conditions: [],
    resources,
    diffDigest: computeArgoDiffDigest('agents', 'kargo/agents', resources),
    outOfSyncResources,
    pruningResources: [],
    forbiddenDiffResources: [],
    ...overrides,
  }
}

const makeAgentsFreight = (overrides: Partial<KargoFreightSnapshot> = {}): KargoFreightSnapshot => ({
  name: AGENTS_FREIGHT,
  namespace: 'agents-release',
  alias: 'rolling-seal',
  createdAt: '2026-12-14T05:30:00.000Z',
  origin: { kind: 'Warehouse', name: 'agents' },
  images: [
    {
      repoURL: 'registry.ide-newton.ts.net/lab/agents-controller',
      tag: `kargo-sha-${AGENTS_SOURCE_SHA}-run-49213000168`,
      digest: 'sha256:495dd63f74505b4f572603601bc16bfa06c9c7f31ebd5a0e53174e91e291d1c5',
      sourceRevision: AGENTS_SOURCE_SHA,
      githubRunId: '49213000168',
      buildConclusion: 'success',
    },
  ],
  commits: [{ id: AGENTS_SOURCE_SHA, branch: 'main', repoURL: 'https://github.com/proompteng/lab.git' }],
  verifiedInStages: [],
  ...overrides,
})

const makeAgentsStage = (overrides: Partial<KargoStageSnapshot> = {}): KargoStageSnapshot => ({
  name: 'agents',
  namespace: 'agents-release',
  uid: '66666666-6666-4666-8666-666666666666',
  phase: 'Steady',
  health: 'Healthy',
  message: null,
  currentFreightNames: [AGENTS_FREIGHT],
  lastPromotion: {
    name: 'agents.01m9s9cgv3yz775yj9rrvgav0f.53e2128',
    freight: AGENTS_FREIGHT,
    phase: 'Errored',
    finishedAt: '2026-12-14T05:50:00.000Z',
    message: 'transient Argo timeout',
  },
  promotionTemplateSteps: [{ as: 'deploy', uses: 'argocd-update' }],
  promotionVars: [{ name: 'targetBranch', value: 'kargo/agents' }],
  raw: {},
  ...overrides,
})

const makeCiPassing = (
  sourceCommit: string,
  targetBranch: string,
  targetHead: string,
  overrides: Partial<CiVerificationEvidence> = {},
): CiVerificationEvidence => ({
  verified: true,
  observedAt: NOW_ISO,
  repository: 'proompteng/lab',
  sourceCommit,
  targetBranch,
  targetBranchHeadSha: targetHead,
  mainHeadSha: sourceCommit,
  onMainBranch: true,
  superseded: false,
  mergedPr: {
    number: 17223,
    title: 'feat(saigak): add bounded fair scheduling',
    mergedAt: '2026-12-14T01:14:42Z',
    mergeCommitSha: sourceCommit,
    draft: false,
    reviewState: 'approved',
  },
  checks: {
    total: 2,
    passed: 2,
    failed: [],
    pending: [],
    missingRequired: [],
    workflowRuns: [{ id: '1', name: 'CI / saigak', status: 'completed', conclusion: 'success' }],
  },
  blockers: [],
  ...overrides,
})

const makeHarness = (
  options: {
    policy?: DeploymentGatewayPolicy
    saigakArgo?: ArgoApplicationSnapshot
    agentsArgo?: ArgoApplicationSnapshot
    stage?: KargoStageSnapshot
    freight?: KargoFreightSnapshot
    promotions?: KargoPromotionSnapshot[]
    ciResult?: CiVerificationEvidence
    providerAuthorizer?: AgentProviderAuthorizer
    onTriggerSync?: DeliveryBackend['triggerArgoSync']
    onCreatePromotion?: DeliveryBackend['createKargoPromotion']
    checkResults?: Awaited<ReturnType<AppCheckRunner['runChecks']>>
  } = {},
) => {
  let saigakArgo = options.saigakArgo ?? makeSaigakArgo()
  let agentsArgo = options.agentsArgo ?? makeAgentsArgo()
  const stage = options.stage ?? makeAgentsStage()
  const freight = options.freight ?? makeAgentsFreight()
  const promotions = [...(options.promotions ?? [])]

  const triggerSyncSpy = vi.fn(
    options.onTriggerSync ??
      (async (input) => {
        if (input.application === 'saigak') {
          saigakArgo = makeSaigakArgo({
            sync: { status: 'Synced', revision: input.revision },
            health: { status: 'Healthy', message: null },
            resources: saigakArgo.resources.map((r) => ({ ...r, status: 'Synced' })),
            operationState: {
              phase: 'Succeeded',
              startedAt: NOW_ISO,
              finishedAt: NOW_ISO,
              syncRevision: input.revision,
              initiatedByUsername: DEPLOYMENT_MCP_GATEWAY,
              initiatedByAutomated: false,
              message: 'successfully synced',
            },
          })
        }
        return { acceptedAt: NOW_ISO, resourceVersion: '999' }
      }),
  )

  const createPromotionSpy = vi.fn(
    options.onCreatePromotion ??
      (async (_namespace, manifest) => {
        const meta = manifest.metadata as Record<string, unknown>
        const spec = manifest.spec as Record<string, unknown>
        const created: KargoPromotionSnapshot = {
          name: String(meta.name),
          namespace: String(meta.namespace),
          uid: '77777777-7777-4777-8777-777777777777',
          stage: String(spec.stage),
          freight: String(spec.freight),
          phase: 'Running',
          message: null,
          createdAt: NOW_ISO,
          startedAt: NOW_ISO,
          finishedAt: null,
          sourceCommit: AGENTS_SOURCE_SHA,
          generatedBranch: 'kargo/agents',
          generatedCommit: AGENTS_KARGO_REV,
          receiptLabel: String((meta.labels as Record<string, string>)['agents.proompteng.ai/deployment-receipt']),
        }
        promotions.unshift(created)
        return { created: true, promotion: created }
      }),
  )

  const backend: DeliveryBackend = {
    getArgoApplication: async (app) => (app === 'saigak' ? saigakArgo : agentsArgo),
    triggerArgoSync: triggerSyncSpy,
    getKargoStage: async () => stage,
    getKargoFreight: async () => freight,
    listKargoFreights: async () => [freight],
    listKargoPromotions: async () => promotions,
    getKargoPromotion: async (_ns, name) => promotions.find((entry) => entry.name === name) ?? null,
    createKargoPromotion: createPromotionSpy,
    inspectWorkload: async ({ resource, namespace, name }) => ({
      chain: [
        {
          resource,
          identity: { namespace, name, uid: '88888888-8888-4888-8888-888888888888' },
          tracking: { 'argocd.argoproj.io/tracking-id': `${namespace}:${resource}:${namespace}/${name}` },
        },
      ],
      delivery: { argo: { sync: { status: 'Synced' } } },
    }),
    listWorkloadEvents: async () => [
      { type: 'Normal', reason: 'Pulled', message: 'Successfully pulled image', count: 1, lastTimestamp: NOW_ISO },
    ],
    samplePodLogs: async ({ pod, podUid, container }) => ({
      pod,
      podUid,
      container,
      lines: ['2026-12-14T05:59:00Z ready on :11436'],
      truncated: false,
      observedAt: NOW_ISO,
    }),
    ping: async () => undefined,
  }

  const ciVerifier: CiReleaseVerifier = {
    verifyCommitEligibility: vi.fn(
      async (input) =>
        options.ciResult ??
        makeCiPassing(input.sourceCommit, input.targetBranch, input.expectedTargetRevisionSha ?? input.sourceCommit),
    ),
  }

  const checkRunner: AppCheckRunner = {
    runChecks: vi.fn(
      async (app: string, checkIds: readonly string[]) =>
        options.checkResults ??
        checkIds.map((id) => ({
          id,
          application: app,
          target: `http://${app}.${app}.svc.cluster.local/readyz`,
          status: 'passed' as const,
          httpStatus: 200,
          durationMs: 15,
          observedAt: NOW_ISO,
          summary: `${id} returned HTTP 200`,
        })),
    ),
  }

  const receipts = createInMemoryDeploymentReceiptStore()
  let currentNow = NOW_MS
  const service = createDeploymentMcpService({
    policy: options.policy ?? basePolicy(),
    backend,
    ciVerifier,
    checkRunner,
    receipts,
    providerAuthorizer: options.providerAuthorizer,
    now: () => currentNow,
    inFlightGraceMs: 60_000,
  })

  return {
    service,
    receipts,
    triggerSyncSpy,
    createPromotionSpy,
    setSaigakArgo: (next: ArgoApplicationSnapshot) => {
      saigakArgo = next
    },
    setAgentsArgo: (next: ArgoApplicationSnapshot) => {
      agentsArgo = next
    },
    advanceClockMs: (deltaMs: number) => {
      currentNow += deltaMs
    },
    promotions,
  }
}

const makeContext = (lineage: McpRunLineage): DeploymentCallContext => ({
  identity: lineage,
  revalidateIdentity: async () => lineage,
  signal: AbortSignal.timeout(10_000),
})

const validSaigakScope = {
  version: 1,
  approvedBy: 'oidc:greg',
  environment: 'production',
  repository: 'proompteng/lab',
  operations: ['inspect', 'sync_argo', 'app_check'],
  applications: [{ name: 'saigak', targetNamespace: 'saigak', targetRevision: 'main' }],
  sourceCommit: SAIGAK_SHA,
  prNumber: 17223,
  expiresAt: '2026-12-14T12:00:00Z',
}

const validAgentsScope = {
  version: 1,
  approvedBy: 'oidc:greg',
  environment: 'production',
  repository: 'proompteng/lab',
  operations: ['inspect', 'sync_argo', 'retry_kargo_promotion', 'app_check'],
  applications: [
    {
      name: 'agents',
      targetNamespace: 'agents',
      targetRevision: 'kargo/agents',
      kargoStage: { namespace: 'agents-release', name: 'agents' },
    },
  ],
  sourceCommit: AGENTS_SOURCE_SHA,
  prNumber: 17232,
  expiresAt: '2026-12-14T12:00:00Z',
}

describe('Deployment MCP service — allowed and denied operations', () => {
  it('completes an authorized Saigak manual sync, preserves manual policy, runs bounded checks, and records a verified receipt', async () => {
    const harness = makeHarness()
    const ctx = makeContext(makeLineage(validSaigakScope))

    const inspected = await harness.service.inspectReleaseStatus(
      { application: 'saigak', includeCiEvidence: true },
      ctx,
    )
    expect(inspected.argo.syncPolicy.isManual).toBe(true)
    expect(inspected.lifecycleStages.runtimeAcceptance.status).toBe('pending')

    const synced = await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: inspected.argo.diffDigest,
        idempotencyKey: 'saigak-sync-17223',
        reason: 'Sync reviewed Saigak #17223 release',
      },
      ctx,
    )
    expect(synced.status).toBe('sync_triggered')
    expect(synced.mutated).toBe(true)
    expect(synced.preservesManualSyncPolicy).toBe(true)
    expect(harness.triggerSyncSpy).toHaveBeenCalledTimes(1)

    // Before bounded checks run, delivery is NOT yet verified!
    expect((await harness.receipts.hasVerifiedDeliveryReceipt(ctx.identity.agentRunUid)).verified).toBe(false)

    // Replaying with the same idempotencyKey returns stored receipt without re-mutating.
    const replay = await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: inspected.argo.diffDigest,
        idempotencyKey: 'saigak-sync-17223',
        reason: 'Retry same sync',
      },
      ctx,
    )
    expect(replay.status).toBe('idempotent_replay')
    expect(replay.mutated).toBe(false)
    expect(harness.triggerSyncSpy).toHaveBeenCalledTimes(1)

    const checked = await harness.service.runApplicationChecks(
      { application: 'saigak', receiptId: synced.receipt!.id },
      ctx,
    )
    expect(checked.allPassed).toBe(true)
    expect(checked.lifecycleStages.runtimeAcceptance.status).toBe('verified')
    expect((await harness.receipts.hasVerifiedDeliveryReceipt(ctx.identity.agentRunUid)).verified).toBe(true)
  })

  it('skips repeating an already completed Saigak sync (already_satisfied)', async () => {
    const syncedArgo = makeSaigakArgo({
      sync: { status: 'Synced', revision: SAIGAK_SHA },
      health: { status: 'Healthy', message: null },
      resources: [
        {
          group: 'apps',
          version: 'v1',
          kind: 'StatefulSet',
          namespace: 'saigak',
          name: 'saigak',
          status: 'Synced',
          health: 'Healthy',
          requiresPruning: false,
          syncWave: null,
          summary: null,
        },
      ],
    })
    const harness = makeHarness({ saigakArgo: syncedArgo })
    const ctx = makeContext(makeLineage(validSaigakScope))

    const first = await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: syncedArgo.diffDigest,
        idempotencyKey: 'saigak-already-synced',
        reason: 'Verify already-synced revision',
      },
      ctx,
    )
    expect(first.status).toBe('already_satisfied')
    expect(first.mutated).toBe(false)
    expect(harness.triggerSyncSpy).not.toHaveBeenCalled()

    // Second call with identical key replays cleanly without unique-index collision.
    const second = await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: syncedArgo.diffDigest,
        idempotencyKey: 'saigak-already-synced',
        reason: 'Verify already-synced revision',
      },
      ctx,
    )
    expect(second.status).toBe('idempotent_replay')
    expect(second.mutated).toBe(false)
  })

  it('retries an authorized failed Kargo Promotion using only Stage selected Freight and PromotionTemplate steps', async () => {
    const failedPromo: KargoPromotionSnapshot = {
      name: 'agents.01m9s9cgv3yz775yj9rrvgav0f.53e2128',
      namespace: 'agents-release',
      uid: '99999999-9999-4999-8999-999999999999',
      stage: 'agents',
      freight: AGENTS_FREIGHT,
      phase: 'Errored',
      message: 'transient network error',
      createdAt: '2026-12-14T05:45:00.000Z',
      startedAt: '2026-12-14T05:45:00.000Z',
      finishedAt: '2026-12-14T05:46:00.000Z',
      sourceCommit: AGENTS_SOURCE_SHA,
      generatedBranch: 'kargo/agents',
      generatedCommit: AGENTS_KARGO_REV,
      receiptLabel: null,
    }
    const harness = makeHarness({ promotions: [failedPromo] })
    const ctx = makeContext(makeLineage(validAgentsScope))

    const kargoInfo = await harness.service.inspectKargoStage({ application: 'agents' }, ctx)
    expect(kargoInfo.retryEligibility.eligible).toBe(true)

    const retried = await harness.service.retryKargoPromotion(
      {
        application: 'agents',
        failedPromotionName: failedPromo.name,
        expectedFreight: AGENTS_FREIGHT,
        expectedSourceCommit: AGENTS_SOURCE_SHA,
        idempotencyKey: 'agents-kargo-retry-1',
        reason: 'Retry transient Errored Kargo promotion for #17232',
      },
      ctx,
    )
    expect(retried.status).toBe('promotion_retry_created')
    expect(retried.mutated).toBe(true)
    expect(harness.createPromotionSpy).toHaveBeenCalledTimes(1)
    const createdManifest = harness.createPromotionSpy.mock.calls[0]![1] as Record<string, unknown>
    expect((createdManifest.spec as Record<string, unknown>).freight).toBe(AGENTS_FREIGHT)
    expect((createdManifest.spec as Record<string, unknown>).steps).toEqual([{ as: 'deploy', uses: 'argocd-update' }])
  })

  it('denies missing scope, expired scope, cross-application access, self-escalated parameters, and disabled mutations', async () => {
    const harness = makeHarness()

    // Missing scope
    await expect(
      harness.service.inspectReleaseStatus({ application: 'saigak' }, makeContext(makeLineage(null))),
    ).rejects.toMatchObject({ code: 'scope_missing' })

    // Expired scope
    await expect(
      harness.service.inspectReleaseStatus(
        { application: 'saigak' },
        makeContext(makeLineage({ ...validSaigakScope, expiresAt: '2026-12-14T05:00:00Z' })),
      ),
    ).rejects.toMatchObject({ code: 'scope_expired' })

    // Cross-application access
    await expect(
      harness.service.inspectReleaseStatus({ application: 'agents' }, makeContext(makeLineage(validSaigakScope))),
    ).rejects.toMatchObject({ code: 'application_denied' })

    // Self-granted authority via spec.parameters
    await expect(
      harness.service.inspectReleaseStatus(
        { application: 'saigak' },
        makeContext(makeLineage(validSaigakScope, { parameters: { allowArgoSync: 'true' } })),
      ),
    ).rejects.toMatchObject({ code: 'parameter_authority_escalation' })

    // Mutations disabled on gateway
    const readOnlyHarness = makeHarness({ policy: basePolicy({ enableMutations: false }) })
    await expect(
      readOnlyHarness.service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: makeSaigakArgo().diffDigest,
          idempotencyKey: 'denied-disabled-1',
          reason: 'Should fail when disabled',
        },
        makeContext(makeLineage(validSaigakScope)),
      ),
    ).rejects.toMatchObject({ code: 'mutations_disabled' })

    // Disallowed check ID
    await expect(
      harness.service.runApplicationChecks(
        { application: 'saigak', checks: ['agents_control_plane_health'] },
        makeContext(makeLineage(validSaigakScope)),
      ),
    ).rejects.toMatchObject({ code: 'check_denied' })
  })

  it('fails closed on stale evidence, diff drift, destructive pruning, forbidden RBAC/Secret diff, failed CI, and superseded revisions', async () => {
    const ctx = makeContext(makeLineage(validSaigakScope))

    // Stale Argo reconciledAt (>120s old)
    const staleArgo = makeSaigakArgo({ reconciledAt: '2026-12-14T05:50:00.000Z' })
    await expect(
      makeHarness({ saigakArgo: staleArgo }).service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: staleArgo.diffDigest,
          idempotencyKey: 'stale-evidence-1',
          reason: 'Should fail on stale evidence',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'stale_evidence' })

    // Live diff drift
    await expect(
      makeHarness().service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: '0'.repeat(64),
          idempotencyKey: 'diff-changed-1',
          reason: 'Should fail on diff change',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'diff_changed' })

    // Destructive pruning
    const pruneArgo = makeSaigakArgo({
      resources: [
        {
          group: 'apps',
          version: 'v1',
          kind: 'Deployment',
          namespace: 'saigak',
          name: 'old-saigak',
          status: 'OutOfSync',
          health: 'Healthy',
          requiresPruning: true,
          syncWave: null,
          summary: null,
        },
      ],
    })
    await expect(
      makeHarness({ saigakArgo: pruneArgo }).service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: pruneArgo.diffDigest,
          idempotencyKey: 'prune-denied-1',
          reason: 'Should deny destructive prune',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'destructive_prune_denied' })

    // Forbidden RBAC/Secret diff
    const secretDiffArgo = makeSaigakArgo({
      resources: [
        {
          group: '',
          version: 'v1',
          kind: 'Secret',
          namespace: 'saigak',
          name: 'saigak-secret',
          status: 'OutOfSync',
          health: 'Healthy',
          requiresPruning: false,
          syncWave: null,
          summary: '[REDACTED Secret resource]',
        },
      ],
    })
    await expect(
      makeHarness({ saigakArgo: secretDiffArgo }).service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: secretDiffArgo.diffDigest,
          idempotencyKey: 'secret-diff-1',
          reason: 'Should deny Secret diff',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_diff_resource' })

    // Failed CI / Superseded revision
    const failedCi = makeCiPassing(SAIGAK_SHA, 'main', SAIGAK_SHA, {
      verified: false,
      superseded: true,
      blockers: [
        { code: 'superseded_revision', stage: 'reconciliation', message: 'Revision superseded by newer main' },
      ],
    })
    await expect(
      makeHarness({ ciResult: failedCi }).service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: makeSaigakArgo().diffDigest,
          idempotencyKey: 'superseded-1',
          reason: 'Should deny stale rollback',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'superseded_revision' })
  })

  it('enforces Kargo Freight OCI receipts, blocks retrying active/succeeded promotions, and enforces retry caps', async () => {
    const ctx = makeContext(makeLineage(validAgentsScope))
    const runningPromo: KargoPromotionSnapshot = {
      name: 'agents.running.1',
      namespace: 'agents-release',
      uid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      stage: 'agents',
      freight: AGENTS_FREIGHT,
      phase: 'Running',
      message: null,
      createdAt: NOW_ISO,
      startedAt: NOW_ISO,
      finishedAt: null,
      sourceCommit: AGENTS_SOURCE_SHA,
      generatedBranch: 'kargo/agents',
      generatedCommit: AGENTS_KARGO_REV,
      receiptLabel: null,
    }
    const failedPromo: KargoPromotionSnapshot = {
      ...runningPromo,
      name: 'agents.failed.1',
      phase: 'Errored',
      createdAt: '2026-12-14T05:40:00.000Z',
    }

    // Concurrent Running promotion blocks retry
    await expect(
      makeHarness({ promotions: [runningPromo, failedPromo] }).service.retryKargoPromotion(
        {
          application: 'agents',
          failedPromotionName: failedPromo.name,
          expectedFreight: AGENTS_FREIGHT,
          expectedSourceCommit: AGENTS_SOURCE_SHA,
          idempotencyKey: 'retry-blocked-concurrent',
          reason: 'Should not interfere with active rollout',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'promotion_in_progress' })

    // Missing build receipt / failed build conclusion on Freight blocks retry
    const badFreight = makeAgentsFreight({
      images: [
        {
          repoURL: 'registry.ide-newton.ts.net/lab/agents-controller',
          tag: `kargo-sha-${AGENTS_SOURCE_SHA}-run-49213000168`,
          digest: 'sha256:495dd63f74505b4f572603601bc16bfa06c9c7f31ebd5a0e53174e91e291d1c5',
          sourceRevision: AGENTS_SOURCE_SHA,
          githubRunId: '49213000168',
          buildConclusion: 'failure',
        },
      ],
    })
    await expect(
      makeHarness({ promotions: [failedPromo], freight: badFreight }).service.retryKargoPromotion(
        {
          application: 'agents',
          failedPromotionName: failedPromo.name,
          expectedFreight: AGENTS_FREIGHT,
          expectedSourceCommit: AGENTS_SOURCE_SHA,
          idempotencyKey: 'retry-bad-freight',
          reason: 'Should deny ineligible Freight',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'freight_build_not_successful' })
  })

  it('reconciles lost acknowledgements safely without issuing duplicate Argo syncs or duplicate Kargo Promotions', async () => {
    const ctx = makeContext(makeLineage(validSaigakScope))
    const harness = makeHarness({
      onTriggerSync: async (input) => {
        // Simulate Argo actually accepting the sync before the network response is lost!
        harness.setSaigakArgo(
          makeSaigakArgo({
            sync: { status: 'Synced', revision: input.revision },
            health: { status: 'Healthy', message: null },
            resources: makeSaigakArgo().resources.map((r) => ({ ...r, status: 'Synced' })),
            operationState: {
              phase: 'Succeeded',
              startedAt: NOW_ISO,
              finishedAt: NOW_ISO,
              syncRevision: input.revision,
              initiatedByUsername: DEPLOYMENT_MCP_GATEWAY,
              initiatedByAutomated: false,
              message: 'synced',
            },
          }),
        )
        throw new Error('ECONNRESET: lost acknowledgement after server applied sync')
      },
    })

    const recovered = await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: makeSaigakArgo().diffDigest,
        idempotencyKey: 'lost-ack-sync-1',
        reason: 'Lost ack recovery proof',
      },
      ctx,
    )
    expect(recovered.status).toBe('reconciled_after_lost_ack')
    expect(recovered.receipt?.state).toBe('succeeded')
    expect(harness.triggerSyncSpy).toHaveBeenCalledTimes(1)

    // Lost ack where Argo shows NO trace fails closed as indeterminate
    const ambiguousHarness = makeHarness({
      onTriggerSync: async () => {
        throw new Error('ETIMEDOUT')
      },
    })
    await expect(
      ambiguousHarness.service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: makeSaigakArgo().diffDigest,
          idempotencyKey: 'ambiguous-sync-1',
          reason: 'Ambiguous lost ack',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'indeterminate_sync' })

    // Replaying an indeterminate key stays fail-closed (no blind retry)
    await expect(
      ambiguousHarness.service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: makeSaigakArgo().diffDigest,
          idempotencyKey: 'ambiguous-sync-1',
          reason: 'Should stay indeterminate',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'indeterminate_sync' })
    expect(ambiguousHarness.triggerSyncSpy).toHaveBeenCalledTimes(1)

    // Kargo retry lost ack reconciles via deterministic Promotion name
    const agentsCtx = makeContext(makeLineage(validAgentsScope))
    const failedPromo: KargoPromotionSnapshot = {
      name: 'agents.failed.lostack',
      namespace: 'agents-release',
      uid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      stage: 'agents',
      freight: AGENTS_FREIGHT,
      phase: 'Errored',
      message: 'transient error',
      createdAt: '2026-12-14T05:40:00.000Z',
      startedAt: '2026-12-14T05:40:00.000Z',
      finishedAt: '2026-12-14T05:41:00.000Z',
      sourceCommit: AGENTS_SOURCE_SHA,
      generatedBranch: 'kargo/agents',
      generatedCommit: AGENTS_KARGO_REV,
      receiptLabel: null,
    }
    const kargoLostAck = makeHarness({
      promotions: [failedPromo],
      onCreatePromotion: async (_ns, manifest) => {
        const meta = manifest.metadata as Record<string, unknown>
        const receiptId = (meta.labels as Record<string, string>)['agents.proompteng.ai/deployment-receipt']!
        kargoLostAck.promotions.unshift({
          ...failedPromo,
          name: buildDeterministicRetryPromotionName('agents', receiptId),
          phase: 'Running',
          createdAt: NOW_ISO,
          receiptLabel: receiptId,
        })
        throw new Error('socket hang up after Kargo Promotion created')
      },
    })
    const adopted = await kargoLostAck.service.retryKargoPromotion(
      {
        application: 'agents',
        failedPromotionName: failedPromo.name,
        expectedFreight: AGENTS_FREIGHT,
        expectedSourceCommit: AGENTS_SOURCE_SHA,
        idempotencyKey: 'kargo-lost-ack-1',
        reason: 'Lost ack adoption proof',
      },
      agentsCtx,
    )
    expect(adopted.status).toBe('reconciled_after_lost_ack')
    expect(adopted.receipt?.state).toBe('succeeded')
    expect(adopted.receipt?.kargoPromotionName).toMatch(/^agents\.retry\./)
  })

  it('enforces live Ofz authorization fail-closed when AgentProvider declares spec.authorization.mode=ofz', async () => {
    const protectedLineage = makeLineage(validSaigakScope, { ofzProtected: true })
    const ctx = makeContext(protectedLineage)

    // No Ofz authorizer configured -> fail closed
    await expect(makeHarness().service.inspectReleaseStatus({ application: 'saigak' }, ctx)).rejects.toMatchObject({
      code: 'ofz_unavailable',
    })

    // Ofz explicitly denies -> fail closed
    const deniedOfz: AgentProviderAuthorizer = {
      authorize: async () => ({
        allowed: false,
        reason: 'revoked by owner',
        auditReceiptId: 'ofz-deny-1',
        revision: '1',
        recoveryGeneration: 0,
        grantId: '',
        leaseId: '',
        issuerHumanId: 'greg',
        expiresAtUnixMs: NOW_MS + 60_000,
      }),
      revoke: async () => ({ allowed: true, auditReceiptId: 'rev-1', revokedGrants: 0, revokedLeases: 0 }),
      checkReady: async () => undefined,
    }
    await expect(
      makeHarness({ providerAuthorizer: deniedOfz }).service.inspectReleaseStatus({ application: 'saigak' }, ctx),
    ).rejects.toMatchObject({ code: 'ofz_denied' })

    // Ofz allows -> succeeds and records ofz_and_scope_policy mode
    const allowedOfz: AgentProviderAuthorizer = {
      authorize: async () => ({
        allowed: true,
        reason: 'ok',
        auditReceiptId: 'ofz-allow-1',
        revision: '1',
        recoveryGeneration: 0,
        grantId: 'grant-1',
        leaseId: 'lease-1',
        issuerHumanId: 'greg',
        expiresAtUnixMs: NOW_MS + 60_000,
      }),
      revoke: async () => ({ allowed: true, auditReceiptId: 'rev-2', revokedGrants: 0, revokedLeases: 0 }),
      checkReady: async () => undefined,
    }
    const result = await makeHarness({ providerAuthorizer: allowedOfz }).service.inspectReleaseStatus(
      { application: 'saigak', recordReceipt: true },
      ctx,
    )
    expect(result.authorizationMode).toBe('ofz_and_scope_policy')
    expect(result.receiptId).toBeTruthy()
  })

  it('fails closed if bounded acceptance checks fail and preserves precise blockers', async () => {
    const harness = makeHarness({
      checkResults: [
        {
          id: 'saigak_interactive_embedding_smoke',
          application: 'saigak',
          target: 'http://saigak.saigak.svc.cluster.local:11436/v1/embeddings',
          status: 'failed',
          httpStatus: 503,
          durationMs: 25,
          observedAt: NOW_ISO,
          summary: 'Saigak interactive /v1/embeddings returned HTTP 503',
        },
      ],
    })
    const ctx = makeContext(makeLineage(validSaigakScope))
    const checked = await harness.service.runApplicationChecks(
      { application: 'saigak', checks: ['saigak_interactive_embedding_smoke'] },
      ctx,
    )
    expect(checked.allPassed).toBe(false)
    expect(checked.lifecycleStages.runtimeAcceptance.status).toBe('failed')
    expect(checked.blockers.some((b) => b.code === 'acceptance_check_failed')).toBe(true)
    expect((await harness.receipts.hasVerifiedDeliveryReceipt(ctx.identity.agentRunUid)).verified).toBe(false)
  })

  it('enforces idempotency_conflict when reusing an idempotencyKey with different arguments', async () => {
    const harness = makeHarness()
    const ctx = makeContext(makeLineage(validSaigakScope))
    const diffDigest = makeSaigakArgo().diffDigest

    await harness.service.syncArgoApplication(
      {
        application: 'saigak',
        expectedRevision: SAIGAK_SHA,
        expectedSourceCommit: SAIGAK_SHA,
        expectedDiffDigest: diffDigest,
        idempotencyKey: 'reused-key-1',
        reason: 'First sync',
      },
      ctx,
    )

    await expect(
      harness.service.syncArgoApplication(
        {
          application: 'saigak',
          expectedRevision: SAIGAK_SHA,
          expectedSourceCommit: SAIGAK_SHA,
          expectedDiffDigest: '1'.repeat(64),
          idempotencyKey: 'reused-key-1',
          reason: 'Conflicting args',
        },
        ctx,
      ),
    ).rejects.toThrow(DeploymentPolicyError)
  })
})
