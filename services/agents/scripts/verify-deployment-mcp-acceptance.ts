#!/usr/bin/env bun

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'

import { connectDeploymentBridge } from '../src/deployment-mcp/bridge'
import { createBoundedAppCheckRunner } from '../src/deployment-mcp/checks'
import type { CiReleaseVerifier, CiVerificationEvidence } from '../src/deployment-mcp/ci-verifier'
import {
  DEPLOYMENT_MCP_AUDIENCE,
  DEPLOYMENT_MCP_MOUNT_PATH,
  DEPLOYMENT_SCOPE_ANNOTATION,
  type DeploymentGatewayPolicy,
} from '../src/deployment-mcp/config'
import {
  computeArgoDiffDigest,
  type ArgoApplicationSnapshot,
  type DeliveryBackend,
  type KargoFreightSnapshot,
  type KargoPromotionSnapshot,
  type KargoStageSnapshot,
} from '../src/deployment-mcp/k8s-delivery'
import { createInMemoryDeploymentReceiptStore } from '../src/deployment-mcp/receipts'
import { createDeploymentGatewayHandler } from '../src/deployment-mcp/server'
import { createDeploymentMcpService } from '../src/deployment-mcp/service'
import type { TokenReviewer } from '../src/linear-mcp/identity'
import { createMcpRunLineageVerifier } from '../src/server/mcp-run-identity'
import { RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS } from '../src/server/provider-auth/contract'

export type AcceptanceScenarioResult = {
  id: string
  category: 'allowed' | 'denied'
  passed: boolean
  detail: string
}

export type DeploymentMcpAcceptanceReport = {
  ok: boolean
  scenarios: AcceptanceScenarioResult[]
}

const NOW_ISO = '2026-12-14T06:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const SAIGAK_MERGED_SHA = 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
const SAIGAK_NEW_SHA = '11baccaa89904d65d99c550e940ea1ae9c12e224'
const AGENTS_SOURCE_SHA = '71c820f0ea47e60bba3d830fed43c18829034c11'
const AGENTS_KARGO_REV = '7f8f16f17ab05f5d71f9dfbfe782aacc0cca3698'
const AGENTS_FREIGHT = '53e21285508473df40a5a23ec2ba8c1f753e2efe'
const SCOPE_EXPIRY = '2026-12-14T12:00:00Z'

const startMockAppChecksServer = async (): Promise<{ server: Server; baseUrl: string }> => {
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (url === '/readyz' || url === '/health' || url === '/ready') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, status: 'ready' }))
      return
    }
    if (url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3-embedding-saigak:8b' }] }))
      return
    }
    if (url === '/v1/embeddings' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ index: 0, embedding: Array.from({ length: 1024 }, (_, idx) => (idx === 0 ? 0.5 : 0.01)) }],
        }),
      )
      return
    }
    if (url === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' })
      res.end(
        '# TYPE saigak_embedding_requests_total counter\nsaigak_embedding_requests_total{lane="interactive"} 42\n# TYPE saigak_embedding_cache_hits_total counter\nsaigak_embedding_cache_hits_total 12\n',
      )
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return { server, baseUrl: `http://127.0.0.1:${address.port}` }
}

const makeArgoSnapshot = (
  app: 'saigak' | 'agents',
  options: {
    syncStatus: 'Synced' | 'OutOfSync'
    revision: string
    reconciledAt?: string
    resources: ArgoApplicationSnapshot['resources']
  },
): ArgoApplicationSnapshot => {
  const outOfSyncResources = options.resources.filter((entry) => entry.status !== 'Synced')
  const pruningResources = options.resources.filter((entry) => entry.requiresPruning)
  const forbiddenDiffResources = outOfSyncResources.filter((entry) =>
    ['Secret', 'ClusterRole', 'Role', 'ValidatingAdmissionPolicy'].includes(entry.kind),
  )
  const targetRevision = app === 'saigak' ? 'main' : 'kargo/agents'
  return {
    name: app,
    namespace: 'argocd',
    uid: app === 'saigak' ? '44444444-4444-4444-8444-444444444444' : '55555555-5555-4555-8555-555555555555',
    reconciledAt: options.reconciledAt ?? '2026-12-14T05:59:30.000Z',
    source: {
      repoURL: 'https://github.com/proompteng/lab.git',
      path: app === 'saigak' ? 'argocd/applications/saigak' : 'argocd/applications/agents',
      targetRevision,
      chart: null,
    },
    destination: { namespace: app, server: 'https://kubernetes.default.svc' },
    syncPolicy:
      app === 'saigak'
        ? { isManual: true, automatedEnabled: false, prune: false, selfHeal: false, syncOptions: [] }
        : { isManual: false, automatedEnabled: true, prune: true, selfHeal: true, syncOptions: [] },
    sync: { status: options.syncStatus, revision: options.revision },
    health: { status: 'Healthy', message: null },
    operationState: null,
    authorizedKargoStage: app === 'agents' ? { namespace: 'agents-release', name: 'agents' } : null,
    conditions: [],
    resources: options.resources,
    diffDigest: computeArgoDiffDigest(app, targetRevision, options.resources),
    outOfSyncResources,
    pruningResources,
    forbiddenDiffResources,
  }
}

const callToolJson = async (client: Client, name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args }, CallToolResultSchema)
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
  const payload =
    (result.structuredContent as Record<string, unknown> | undefined) ??
    (() => {
      try {
        return JSON.parse(text) as Record<string, unknown>
      } catch {
        return { message: text }
      }
    })()
  return {
    isError: Boolean(result.isError),
    payload,
  }
}

export const runDeploymentMcpAcceptance = async (): Promise<DeploymentMcpAcceptanceReport> => {
  const scenarios: AcceptanceScenarioResult[] = []
  const record = (id: string, category: 'allowed' | 'denied', passed: boolean, detail: string) => {
    scenarios.push({ id, category, passed, detail })
  }

  const tokenDir = await mkdtemp(join(tmpdir(), 'deploy-mcp-acceptance-'))
  const tokenPath = join(tokenDir, 'token')
  const { server: checksServer, baseUrl: checksBaseUrl } = await startMockAppChecksServer()

  let saigakArgo = makeArgoSnapshot('saigak', {
    syncStatus: 'Synced',
    revision: SAIGAK_MERGED_SHA,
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
  const agentsArgo = makeArgoSnapshot('agents', {
    syncStatus: 'Synced',
    revision: AGENTS_KARGO_REV,
    resources: [
      {
        group: 'apps',
        version: 'v1',
        kind: 'Deployment',
        namespace: 'agents',
        name: 'agents-control-plane',
        status: 'Synced',
        health: 'Healthy',
        requiresPruning: false,
        syncWave: null,
        summary: null,
      },
    ],
  })
  const agentsFreight: KargoFreightSnapshot = {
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
  }
  const agentsStage: KargoStageSnapshot = {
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
  }
  const agentsPromotions: KargoPromotionSnapshot[] = [
    {
      name: 'agents.01m9s9cgv3yz775yj9rrvgav0f.53e2128',
      namespace: 'agents-release',
      uid: '77777777-7777-4777-8777-777777777777',
      stage: 'agents',
      freight: AGENTS_FREIGHT,
      phase: 'Errored',
      message: 'transient Argo timeout',
      createdAt: '2026-12-14T05:49:00.000Z',
      startedAt: '2026-12-14T05:49:05.000Z',
      finishedAt: '2026-12-14T05:50:00.000Z',
      sourceCommit: AGENTS_SOURCE_SHA,
      generatedBranch: 'kargo/agents',
      generatedCommit: null,
      receiptLabel: null,
    },
  ]

  let saigakSyncCalls = 0
  let lastSyncPrune = true
  let createdRetryPromotions = 0
  let failNextRetryAck = false
  let ciMode: 'ok' | 'failed_ci' | 'unmerged_draft' = 'ok'

  const policy: DeploymentGatewayPolicy = {
    environment: 'production',
    repository: 'proompteng/lab',
    enableMutations: true,
    requireOfzForProtectedProviders: false,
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
        kargoStage: { namespace: 'agents-release', name: 'agents', expectedBranch: 'kargo/agents' },
        allowManualSync: false,
        allowKargoRetry: true,
        approvedChecks: ['agents_control_plane_health', 'agents_control_plane_ready'],
        requiredChecks: ['Agents CI'],
      },
    ],
  }

  const backend: DeliveryBackend = {
    getArgoApplication: async (name) => (name === 'saigak' ? saigakArgo : agentsArgo),
    triggerArgoSync: async ({ revision }) => {
      saigakSyncCalls += 1
      lastSyncPrune = false
      saigakArgo = makeArgoSnapshot('saigak', {
        syncStatus: 'Synced',
        revision,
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
      return { acceptedAt: NOW_ISO, resourceVersion: '2' }
    },
    getKargoStage: async () => agentsStage,
    getKargoFreight: async () => agentsFreight,
    listKargoFreights: async () => [agentsFreight],
    listKargoPromotions: async () => [...agentsPromotions],
    getKargoPromotion: async (_ns, name) => agentsPromotions.find((p) => p.name === name) ?? null,
    createKargoPromotion: async (namespace, manifest) => {
      const metadata = manifest.metadata as { name: string; labels?: Record<string, string> }
      const spec = manifest.spec as { stage: string; freight: string; steps?: unknown[] }
      if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
        throw new Error('Kargo retry Promotion missing template steps')
      }
      createdRetryPromotions += 1
      const created: KargoPromotionSnapshot = {
        name: metadata.name,
        namespace,
        uid: '88888888-8888-4888-8888-888888888888',
        stage: spec.stage,
        freight: spec.freight,
        phase: 'Succeeded',
        message: null,
        createdAt: NOW_ISO,
        startedAt: NOW_ISO,
        finishedAt: NOW_ISO,
        sourceCommit: AGENTS_SOURCE_SHA,
        generatedBranch: 'kargo/agents',
        generatedCommit: AGENTS_KARGO_REV,
        receiptLabel: metadata.labels?.['agents.proompteng.ai/deployment-receipt'] ?? null,
      }
      agentsPromotions.unshift(created)
      if (failNextRetryAck) {
        failNextRetryAck = false
        throw new Error('simulated network drop after Kargo Promotion create')
      }
      return { created: true, promotion: created }
    },
    inspectWorkload: async () => ({ chain: [], status: 'Healthy' }),
    listWorkloadEvents: async () => [],
    samplePodLogs: async () => ({
      pod: 'saigak-0',
      podUid: '22222222-2222-4222-8222-222222222222',
      container: 'proxy',
      lines: [],
      truncated: false,
      observedAt: NOW_ISO,
    }),
    ping: async () => undefined,
  }

  const ciVerifier: CiReleaseVerifier = {
    verifyCommitEligibility: async (input): Promise<CiVerificationEvidence> => {
      if (ciMode === 'failed_ci') {
        return {
          verified: false,
          observedAt: NOW_ISO,
          repository: input.repository,
          sourceCommit: input.sourceCommit,
          targetBranch: input.targetBranch,
          targetBranchHeadSha: input.targetBranch === 'main' ? input.sourceCommit : AGENTS_KARGO_REV,
          mainHeadSha: input.sourceCommit,
          onMainBranch: true,
          superseded: false,
          mergedPr: {
            number: 17223,
            title: 'feat(saigak): bounded fair scheduling',
            mergedAt: '2026-12-14T01:14:42Z',
            mergeCommitSha: input.sourceCommit,
            draft: false,
            reviewState: 'approved',
          },
          checks: {
            total: 1,
            passed: 0,
            failed: ['CI / saigak'],
            pending: [],
            missingRequired: [],
            workflowRuns: [],
          },
          blockers: [{ code: 'ci_failed', stage: 'ci', message: 'Required CI check failed: CI / saigak' }],
        }
      }
      if (ciMode === 'unmerged_draft') {
        return {
          verified: false,
          observedAt: NOW_ISO,
          repository: input.repository,
          sourceCommit: input.sourceCommit,
          targetBranch: input.targetBranch,
          targetBranchHeadSha: input.targetBranch === 'main' ? SAIGAK_MERGED_SHA : AGENTS_KARGO_REV,
          mainHeadSha: SAIGAK_MERGED_SHA,
          onMainBranch: false,
          superseded: false,
          mergedPr: null,
          checks: {
            total: 1,
            passed: 1,
            failed: [],
            pending: [],
            missingRequired: [],
            workflowRuns: [],
          },
          blockers: [{ code: 'commit_not_merged', stage: 'merge', message: 'Commit is not merged into main' }],
        }
      }
      return {
        verified: true,
        observedAt: NOW_ISO,
        repository: input.repository,
        sourceCommit: input.sourceCommit,
        targetBranch: input.targetBranch,
        targetBranchHeadSha: input.targetBranch === 'main' ? input.sourceCommit : AGENTS_KARGO_REV,
        mainHeadSha: input.sourceCommit,
        onMainBranch: true,
        superseded: false,
        mergedPr: {
          number: input.targetBranch === 'main' ? 17223 : 17232,
          title: input.targetBranch === 'main' ? 'Saigak #17223' : 'Agents #17232',
          mergedAt: '2026-12-14T01:14:42Z',
          mergeCommitSha: input.sourceCommit,
          draft: false,
          reviewState: 'approved',
        },
        checks: {
          total: 2,
          passed: 2,
          failed: [],
          pending: [],
          missingRequired: [],
          workflowRuns: [{ id: '1', name: 'CI', status: 'completed', conclusion: 'success' }],
        },
        blockers: [],
      }
    },
  }

  const checkRunner = createBoundedAppCheckRunner({
    testBaseUrlOverrides: {
      saigak_readyz_default: checksBaseUrl,
      saigak_readyz_interactive: checksBaseUrl,
      saigak_models_list: checksBaseUrl,
      saigak_interactive_embedding_smoke: checksBaseUrl,
      saigak_metrics_smoke: checksBaseUrl,
      agents_control_plane_health: checksBaseUrl,
      agents_control_plane_ready: checksBaseUrl,
    },
  })

  const makeRunObjects = (
    key: string,
    runUid: string,
    jobUid: string,
    podUid: string,
    scope: Record<string, unknown> | null,
    parameters: Record<string, string> = {},
  ) => ({
    [`pod:agents/${key}-job-pod`]: {
      metadata: {
        name: `${key}-job-pod`,
        namespace: 'agents',
        uid: podUid,
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: `${key}-job`, uid: jobUid }],
      },
      spec: { serviceAccountName: 'agy-ultra' },
      status: { phase: 'Running' },
    },
    [`job:agents/${key}-job`]: {
      metadata: {
        name: `${key}-job`,
        namespace: 'agents',
        uid: jobUid,
        labels: { 'agents.proompteng.ai/agent-run': key, 'agents.proompteng.ai/provider': 'agy-ultra' },
        ownerReferences: [{ apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: key, uid: runUid }],
      },
      spec: {
        template: {
          spec: {
            serviceAccountName: 'agy-ultra',
            volumes: [
              {
                name: 'deploy-mcp-identity',
                projected: {
                  sources: [{ serviceAccountToken: { audience: DEPLOYMENT_MCP_AUDIENCE, path: 'token' } }],
                },
              },
            ],
            containers: [
              {
                name: 'agent-runner',
                volumeMounts: [{ name: 'deploy-mcp-identity', mountPath: DEPLOYMENT_MCP_MOUNT_PATH, readOnly: true }],
              },
            ],
          },
        },
      },
    },
    [`agentruns.agents.proompteng.ai:agents/${key}`]: {
      metadata: {
        name: key,
        namespace: 'agents',
        uid: runUid,
        annotations: scope ? { [DEPLOYMENT_SCOPE_ANNOTATION]: JSON.stringify(scope) } : {},
      },
      spec: { agentRef: { name: 'agy-ultra' }, parameters },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', namespace: 'agents', name: `${key}-job`, uid: jobUid },
        vcs: { repository: 'proompteng/lab' },
      },
    },
  })

  const clusterObjects: Record<string, Record<string, unknown>> = {
    'agents.agents.proompteng.ai:agents/agy-ultra': {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: { providerRef: { name: 'agy-ultra' } },
    },
    'agentproviders.agents.proompteng.ai:agents/agy-ultra': {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: {
        workload: {
          serviceAccountName: 'agy-ultra',
          additionalServiceAccountTokens: [
            { audience: DEPLOYMENT_MCP_AUDIENCE, mountPath: DEPLOYMENT_MCP_MOUNT_PATH, expirationSeconds: 600 },
          ],
        },
      },
    },
    ...makeRunObjects(
      'agy-saigak-17223',
      '11111111-1111-4111-8111-111111111111',
      '11111111-2222-4111-8111-111111111111',
      '11111111-3333-4111-8111-111111111111',
      {
        version: 1,
        approvedBy: 'oidc:greg',
        environment: 'production',
        repository: 'proompteng/lab',
        operations: ['inspect', 'sync_argo', 'app_check'],
        applications: [{ name: 'saigak', targetNamespace: 'saigak', targetRevision: 'main' }],
        prNumber: 17223,
        expiresAt: SCOPE_EXPIRY,
      },
    ),
    ...makeRunObjects(
      'agy-agents-17232',
      '22222222-1111-4222-8222-222222222222',
      '22222222-2222-4222-8222-222222222222',
      '22222222-3333-4222-8222-222222222222',
      {
        version: 1,
        approvedBy: 'oidc:greg',
        environment: 'production',
        repository: 'proompteng/lab',
        operations: ['inspect', 'retry_kargo_promotion', 'app_check'],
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
        expiresAt: SCOPE_EXPIRY,
      },
    ),
    ...makeRunObjects(
      'agy-escalated',
      '33333333-1111-4333-8333-333333333333',
      '33333333-2222-4333-8333-333333333333',
      '33333333-3333-4333-8333-333333333333',
      null,
      { allow_argo_sync: 'true' },
    ),
  }

  const tokenMap: Record<string, { sa: string; pod: string; podUid: string }> = {
    'tok-saigak': {
      sa: 'agy-ultra',
      pod: 'agy-saigak-17223-job-pod',
      podUid: '11111111-3333-4111-8111-111111111111',
    },
    'tok-agents': {
      sa: 'agy-ultra',
      pod: 'agy-agents-17232-job-pod',
      podUid: '22222222-3333-4222-8222-222222222222',
    },
    'tok-escalated': {
      sa: 'agy-ultra',
      pod: 'agy-escalated-job-pod',
      podUid: '33333333-3333-4333-8333-333333333333',
    },
    'tok-control-plane': {
      sa: 'agents-sa',
      pod: 'agy-saigak-17223-job-pod',
      podUid: '11111111-3333-4111-8111-111111111111',
    },
  }

  const reviewToken: TokenReviewer = async (token, audience) => {
    const entry = tokenMap[token]
    if (!entry) {
      return {
        authenticated: false,
        audiences: [],
        username: null,
        groups: [],
        extra: {} as Record<string, string[]>,
        error: null,
      }
    }
    return {
      authenticated: true,
      audiences: [audience],
      username: `system:serviceaccount:agents:${entry.sa}`,
      groups: ['system:serviceaccounts:agents'],
      extra: {
        'authentication.kubernetes.io/pod-name': [entry.pod],
        'authentication.kubernetes.io/pod-uid': [entry.podUid],
      },
      error: null,
    }
  }

  const verify = createMcpRunLineageVerifier(
    {
      audience: DEPLOYMENT_MCP_AUDIENCE,
      namespaces: ['agents'],
      runnerBindings: { agents: { 'agy-ultra': 'agy-ultra' } },
      deniedServiceAccounts: [...RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS],
      requireCurrentJob: true,
      requireRunningPod: true,
      projectedTokenMountPath: DEPLOYMENT_MCP_MOUNT_PATH,
      verifyProviderWorkload: true,
      distinguishRunCancellation: true,
      distinguishStaleJob: true,
    },
    {
      get: async (resource, name, namespace) => clusterObjects[`${resource}:${namespace}/${name}`] ?? null,
    },
    reviewToken,
  )

  const service = createDeploymentMcpService({
    policy,
    backend,
    ciVerifier,
    checkRunner,
    receipts: createInMemoryDeploymentReceiptStore(),
    now: () => NOW_MS,
  })
  const handler = createDeploymentGatewayHandler({ verify, service })

  const withBridgeClient = async (token: string, fn: (client: Client) => Promise<void>) => {
    await writeFile(tokenPath, token, 'utf8')
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const stopBridge = await connectDeploymentBridge(serverTransport, {
      gatewayUrl: new URL('http://deployment-gateway.local/mcp'),
      tokenPath,
      fetch: (input, init) => handler(new Request(input, init)),
    })
    const client = new Client({ name: 'acceptance-harness', version: '1.0.0' })
    await client.connect(clientTransport)
    try {
      await fn(client)
    } finally {
      await client.close()
      await stopBridge()
    }
  }

  try {
    await withBridgeClient('tok-saigak', async (client) => {
      // 1. Saigak #17223 already synced -> already_satisfied without repeating sync
      const inspect1 = await callToolJson(client, 'inspect_release_status', { application: 'saigak' })
      const already = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_MERGED_SHA,
        expectedSourceCommit: SAIGAK_MERGED_SHA,
        expectedDiffDigest: String((inspect1.payload.argo as Record<string, unknown>).diffDigest),
        idempotencyKey: 'saigak-17223-already-synced',
        reason: 'Verify idempotent already-synced Saigak revision #17223',
      })
      record(
        'saigak-17223-already-satisfied',
        'allowed',
        !already.isError && already.payload.status === 'already_satisfied' && saigakSyncCalls === 0,
        `status=${String(already.payload.status)} syncCalls=${saigakSyncCalls}`,
      )

      // 2. Saigak #17223 fresh merged revision -> manual sync (prune:false) + all 5 real Saigak checks -> verified receipt
      saigakArgo = makeArgoSnapshot('saigak', {
        syncStatus: 'OutOfSync',
        revision: SAIGAK_MERGED_SHA,
        resources: [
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
            summary: 'changed:saigak-17223',
          },
        ],
      })
      const inspect2 = await callToolJson(client, 'inspect_release_status', { application: 'saigak' })
      const synced = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_NEW_SHA,
        expectedSourceCommit: SAIGAK_NEW_SHA,
        expectedDiffDigest: String((inspect2.payload.argo as Record<string, unknown>).diffDigest),
        idempotencyKey: 'saigak-17223-sync-new',
        reason: 'Sync reviewed Saigak #17223 revision preserving manual policy',
      })
      const receiptId = String(((synced.payload.receipt as Record<string, unknown> | undefined) ?? {}).id ?? '')
      const checks = await callToolJson(client, 'run_application_checks', {
        application: 'saigak',
        receiptId,
      })
      const fetched = await callToolJson(client, 'get_delivery_receipt', { receiptId })
      const receipt = fetched.payload.receipt as {
        acceptanceChecks: Array<{ id: string; status: string }>
        lifecycleStages: Record<string, { status: string }>
      }
      record(
        'saigak-17223-sync-and-bounded-checks',
        'allowed',
        !synced.isError &&
          !checks.isError &&
          saigakSyncCalls === 1 &&
          lastSyncPrune === false &&
          receipt.acceptanceChecks.length === 5 &&
          receipt.acceptanceChecks.every((c) => c.status === 'passed') &&
          receipt.lifecycleStages.runtimeAcceptance.status === 'verified',
        `receiptId=${receiptId} checks=${receipt.acceptanceChecks.length}/5 runtimeAcceptance=${receipt.lifecycleStages.runtimeAcceptance.status}`,
      )

      // Negative 1: Stale Argo evidence rejected
      saigakArgo = makeArgoSnapshot('saigak', {
        syncStatus: 'OutOfSync',
        revision: SAIGAK_MERGED_SHA,
        reconciledAt: '2026-12-14T05:40:00.000Z',
        resources: [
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
            summary: 'changed:stale',
          },
        ],
      })
      const stale = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_NEW_SHA,
        expectedSourceCommit: SAIGAK_NEW_SHA,
        expectedDiffDigest: saigakArgo.diffDigest,
        idempotencyKey: 'saigak-stale-attempt',
        reason: 'Attempt sync with stale Argo evidence',
      })
      record(
        'deny-stale-evidence',
        'denied',
        stale.isError && stale.payload.error === 'stale_evidence',
        `error=${String(stale.payload.error)}`,
      )

      // Negative 2: Forbidden Secret resource in diff rejected
      saigakArgo = makeArgoSnapshot('saigak', {
        syncStatus: 'OutOfSync',
        revision: SAIGAK_MERGED_SHA,
        resources: [
          {
            group: '',
            version: 'v1',
            kind: 'Secret',
            namespace: 'saigak',
            name: 'saigak-secret',
            status: 'OutOfSync',
            health: null,
            requiresPruning: false,
            syncWave: null,
            summary: 'secret-change',
          },
        ],
      })
      const secretDiff = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_NEW_SHA,
        expectedSourceCommit: SAIGAK_NEW_SHA,
        expectedDiffDigest: saigakArgo.diffDigest,
        idempotencyKey: 'saigak-secret-diff-1',
        reason: 'Attempt sync containing Secret diff',
      })
      record(
        'deny-forbidden-secret-diff',
        'denied',
        secretDiff.isError && secretDiff.payload.error === 'forbidden_diff_resource',
        `error=${String(secretDiff.payload.error)}`,
      )

      // Negative 3 & 4: Failed CI and unmerged draft PR rejected
      saigakArgo = makeArgoSnapshot('saigak', {
        syncStatus: 'OutOfSync',
        revision: SAIGAK_MERGED_SHA,
        resources: [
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
            summary: 'changed:ci',
          },
        ],
      })
      ciMode = 'failed_ci'
      const failedCi = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_NEW_SHA,
        expectedSourceCommit: SAIGAK_NEW_SHA,
        expectedDiffDigest: saigakArgo.diffDigest,
        idempotencyKey: 'saigak-failed-ci-1',
        reason: 'Attempt sync with failed CI',
      })
      record(
        'deny-failed-ci',
        'denied',
        failedCi.isError && failedCi.payload.error === 'ci_failed',
        `error=${String(failedCi.payload.error)}`,
      )

      ciMode = 'unmerged_draft'
      const unmerged = await callToolJson(client, 'sync_argo_application', {
        application: 'saigak',
        expectedRevision: SAIGAK_NEW_SHA,
        expectedSourceCommit: SAIGAK_NEW_SHA,
        expectedDiffDigest: saigakArgo.diffDigest,
        idempotencyKey: 'saigak-unmerged-draft-1',
        reason: 'Attempt sync with unmerged draft commit',
      })
      record(
        'deny-unmerged-draft-pr',
        'denied',
        unmerged.isError && unmerged.payload.error === 'commit_not_merged',
        `error=${String(unmerged.payload.error)}`,
      )
      ciMode = 'ok'

      // Negative 5: Cross-scope application denied
      const crossScope = await callToolJson(client, 'inspect_release_status', { application: 'agents' })
      record(
        'deny-cross-scope-application',
        'denied',
        crossScope.isError && crossScope.payload.error === 'application_denied',
        `error=${String(crossScope.payload.error)}`,
      )
    })

    // 3. Agents #17232 Kargo promotion retry + lost acknowledgement adoption + bounded checks
    await withBridgeClient('tok-agents', async (client) => {
      failNextRetryAck = true
      const lostAck = await callToolJson(client, 'retry_kargo_promotion', {
        application: 'agents',
        failedPromotionName: 'agents.01m9s9cgv3yz775yj9rrvgav0f.53e2128',
        expectedFreight: AGENTS_FREIGHT,
        expectedSourceCommit: AGENTS_SOURCE_SHA,
        idempotencyKey: 'agents-17232-retry-1',
        reason: 'Retry transient errored Agents #17232 promotion',
      })
      const replayed = await callToolJson(client, 'retry_kargo_promotion', {
        application: 'agents',
        failedPromotionName: 'agents.01m9s9cgv3yz775yj9rrvgav0f.53e2128',
        expectedFreight: AGENTS_FREIGHT,
        expectedSourceCommit: AGENTS_SOURCE_SHA,
        idempotencyKey: 'agents-17232-retry-1',
        reason: 'Retry transient errored Agents #17232 promotion',
      })
      const retryReceiptId = String(((replayed.payload.receipt as Record<string, unknown> | undefined) ?? {}).id ?? '')
      const agentsChecks = await callToolJson(client, 'run_application_checks', {
        application: 'agents',
        receiptId: retryReceiptId,
      })
      const fetched = await callToolJson(client, 'get_delivery_receipt', { receiptId: retryReceiptId })
      const receipt = fetched.payload.receipt as {
        lifecycleStages: Record<string, { status: string }>
      }
      record(
        'agents-17232-kargo-retry-lost-ack-and-checks',
        'allowed',
        !lostAck.isError &&
          lostAck.payload.status === 'reconciled_after_lost_ack' &&
          !replayed.isError &&
          replayed.payload.mutated === false &&
          createdRetryPromotions === 1 &&
          !agentsChecks.isError &&
          receipt.lifecycleStages.promotion.status === 'verified' &&
          receipt.lifecycleStages.runtimeAcceptance.status === 'verified',
        `lostAckStatus=${String(lostAck.payload.status)} createdPromotions=${createdRetryPromotions} receiptId=${retryReceiptId} runtimeAcceptance=${receipt.lifecycleStages.runtimeAcceptance.status}`,
      )
    })

    // Negative 6: Self-granted spec.parameters authority escalation denied
    await withBridgeClient('tok-escalated', async (client) => {
      const escalated = await callToolJson(client, 'inspect_release_status', { application: 'saigak' })
      record(
        'deny-parameter-authority-escalation',
        'denied',
        escalated.isError && escalated.payload.error === 'parameter_authority_escalation',
        `error=${String(escalated.payload.error)}`,
      )
    })

    // Negative 7: Shared control-plane ServiceAccount (agents-sa) denied at HTTP gateway
    const controlPlaneRes = await handler(
      new Request('http://deployment-gateway.local/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok-control-plane',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    )
    record('deny-shared-control-plane-sa', 'denied', controlPlaneRes.status === 403, `status=${controlPlaneRes.status}`)
  } finally {
    await new Promise<void>((resolve) => checksServer.close(() => resolve()))
    await rm(tokenDir, { recursive: true, force: true })
  }

  return {
    ok: scenarios.every((scenario) => scenario.passed),
    scenarios,
  }
}

if (import.meta.main) {
  const report = await runDeploymentMcpAcceptance()
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) {
    process.exit(1)
  }
}
