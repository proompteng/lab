import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'

import type { TokenReviewer } from '../linear-mcp/identity'
import { createMcpRunLineageVerifier } from '../server/mcp-run-identity'
import { RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS } from '../server/provider-auth/contract'
import { connectDeploymentBridge } from './bridge'
import {
  DEPLOYMENT_MCP_AUDIENCE,
  DEPLOYMENT_MCP_MOUNT_PATH,
  DEPLOYMENT_SCOPE_ANNOTATION,
  type DeploymentGatewayPolicy,
} from './config'
import { computeArgoDiffDigest, type ArgoApplicationSnapshot, type DeliveryBackend } from './k8s-delivery'
import { createInMemoryDeploymentReceiptStore } from './receipts'
import { createDeploymentGatewayHandler } from './server'
import { createDeploymentMcpService } from './service'

const SAIGAK_SHA = 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
const NOW_ISO = '2026-12-14T06:00:00.000Z'

const makeClusterFixture = (
  options: {
    providerName?: string
    serviceAccount?: string
    runPhase?: string
    jobUid?: string
    podPhase?: string
    scope?: Record<string, unknown> | null
  } = {},
) => {
  const providerName = options.providerName ?? 'agy-ultra'
  const serviceAccount = options.serviceAccount ?? 'agy-ultra'
  const runUid = '11111111-1111-4111-8111-111111111111'
  const jobUid = options.jobUid ?? '33333333-3333-4333-8333-333333333333'
  const podUid = '22222222-2222-4222-8222-222222222222'
  const scope =
    options.scope === undefined
      ? {
          version: 1,
          approvedBy: 'oidc:greg',
          environment: 'production',
          repository: 'proompteng/lab',
          operations: ['inspect', 'app_check'],
          applications: [{ name: 'saigak', targetNamespace: 'saigak', targetRevision: 'main' }],
          expiresAt: '2026-12-14T12:00:00Z',
        }
      : options.scope

  const objects: Record<string, Record<string, unknown>> = {
    'pod:agents/run-1-job-pod': {
      metadata: {
        name: 'run-1-job-pod',
        namespace: 'agents',
        uid: podUid,
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'run-1-job', uid: jobUid }],
      },
      spec: { serviceAccountName: serviceAccount },
      status: { phase: options.podPhase ?? 'Running' },
    },
    'job:agents/run-1-job': {
      metadata: {
        name: 'run-1-job',
        namespace: 'agents',
        uid: jobUid,
        labels: {
          'agents.proompteng.ai/agent-run': 'run-1',
          'agents.proompteng.ai/provider': providerName,
        },
        ownerReferences: [
          { apiVersion: 'agents.proompteng.ai/v1alpha1', kind: 'AgentRun', name: 'run-1', uid: runUid },
        ],
      },
      spec: {
        template: {
          spec: {
            serviceAccountName: serviceAccount,
            volumes: [
              {
                name: 'deploy-mcp-identity',
                projected: {
                  sources: [
                    {
                      serviceAccountToken: {
                        audience: DEPLOYMENT_MCP_AUDIENCE,
                        path: 'token',
                      },
                    },
                  ],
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
    'agentruns.agents.proompteng.ai:agents/run-1': {
      metadata: {
        name: 'run-1',
        namespace: 'agents',
        uid: runUid,
        annotations: scope ? { [DEPLOYMENT_SCOPE_ANNOTATION]: JSON.stringify(scope) } : {},
      },
      spec: { agentRef: { name: providerName } },
      status: {
        phase: options.runPhase ?? 'Running',
        runtimeRef: {
          type: 'job',
          namespace: 'agents',
          name: 'run-1-job',
          uid: '33333333-3333-4333-8333-333333333333',
        },
        vcs: { repository: 'proompteng/lab' },
      },
    },
    [`agents.agents.proompteng.ai:agents/${providerName}`]: {
      metadata: { name: providerName, namespace: 'agents' },
      spec: { providerRef: { name: providerName } },
    },
    [`agentproviders.agents.proompteng.ai:agents/${providerName}`]: {
      metadata: { name: providerName, namespace: 'agents' },
      spec: {
        workload: {
          serviceAccountName: serviceAccount,
          additionalServiceAccountTokens: [
            { audience: DEPLOYMENT_MCP_AUDIENCE, mountPath: DEPLOYMENT_MCP_MOUNT_PATH, expirationSeconds: 600 },
          ],
        },
      },
    },
  }

  const reviewToken: TokenReviewer = async (token, audience) => {
    if (token === 'wrong-audience') {
      return {
        authenticated: true,
        audiences: ['other-audience'],
        username: `system:serviceaccount:agents:${serviceAccount}`,
        groups: ['system:serviceaccounts:agents'],
        extra: {} as Record<string, string[]>,
        error: null,
      }
    }
    if (token === 'control-plane-sa') {
      return {
        authenticated: true,
        audiences: [audience],
        username: 'system:serviceaccount:agents:agents-sa',
        groups: ['system:serviceaccounts:agents'],
        extra: {
          'authentication.kubernetes.io/pod-name': ['run-1-job-pod'],
          'authentication.kubernetes.io/pod-uid': [podUid],
        },
        error: null,
      }
    }
    if (token !== 'valid-projected-token') {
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
      username: `system:serviceaccount:agents:${serviceAccount}`,
      groups: ['system:serviceaccounts:agents'],
      extra: {
        'authentication.kubernetes.io/pod-name': ['run-1-job-pod'],
        'authentication.kubernetes.io/pod-uid': [podUid],
      },
      error: null,
    }
  }

  return {
    kube: {
      get: async (resource: string, name: string, namespace: string) =>
        objects[`${resource}:${namespace}/${name}`] ?? null,
    },
    reviewToken,
  }
}

const makeGateway = (fixture = makeClusterFixture(), readyOk = true) => {
  const resources = [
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
  ]
  const argo: ArgoApplicationSnapshot = {
    name: 'saigak',
    namespace: 'argocd',
    uid: '44444444-4444-4444-8444-444444444444',
    reconciledAt: NOW_ISO,
    source: {
      repoURL: 'https://github.com/proompteng/lab.git',
      path: 'argocd/applications/saigak',
      targetRevision: 'main',
      chart: null,
    },
    destination: { namespace: 'saigak', server: 'https://kubernetes.default.svc' },
    syncPolicy: { isManual: true, automatedEnabled: false, prune: false, selfHeal: false, syncOptions: [] },
    sync: { status: 'Synced', revision: SAIGAK_SHA },
    health: { status: 'Healthy', message: null },
    operationState: null,
    authorizedKargoStage: null,
    conditions: [],
    resources,
    diffDigest: computeArgoDiffDigest('saigak', 'main', resources),
    outOfSyncResources: [],
    pruningResources: [],
    forbiddenDiffResources: [],
  }
  const backend: DeliveryBackend = {
    getArgoApplication: async () => argo,
    triggerArgoSync: async () => ({ acceptedAt: NOW_ISO, resourceVersion: '1' }),
    getKargoStage: async () => {
      throw new Error('not kargo')
    },
    getKargoFreight: async () => {
      throw new Error('not kargo')
    },
    listKargoFreights: async () => [],
    listKargoPromotions: async () => [],
    getKargoPromotion: async () => null,
    createKargoPromotion: async () => {
      throw new Error('not kargo')
    },
    inspectWorkload: async () => ({ chain: [] }),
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
  const policy: DeploymentGatewayPolicy = {
    environment: 'production',
    repository: 'proompteng/lab',
    enableMutations: false,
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
        approvedChecks: ['saigak_readyz_interactive'],
        requiredChecks: [],
      },
    ],
  }
  const verify = createMcpRunLineageVerifier(
    {
      audience: DEPLOYMENT_MCP_AUDIENCE,
      namespaces: ['agents'],
      runnerBindings: {
        agents: {
          codex: 'codex-auto-ontology-runner',
          'agy-ultra': 'agy-ultra',
        },
      },
      deniedServiceAccounts: [...RESERVED_CONTROL_PLANE_SERVICE_ACCOUNTS],
      requireCurrentJob: true,
      requireRunningPod: true,
      projectedTokenMountPath: DEPLOYMENT_MCP_MOUNT_PATH,
      verifyProviderWorkload: true,
      distinguishRunCancellation: true,
      distinguishStaleJob: true,
    },
    fixture.kube,
    fixture.reviewToken,
  )
  const service = createDeploymentMcpService({
    policy,
    backend,
    ciVerifier: {
      verifyCommitEligibility: async () => {
        throw new Error('unused')
      },
    },
    checkRunner: {
      runChecks: async (app, ids) =>
        ids.map((id) => ({
          id,
          application: app,
          target: 'http://saigak.saigak.svc.cluster.local:11436/readyz',
          status: 'passed' as const,
          httpStatus: 200,
          durationMs: 10,
          observedAt: NOW_ISO,
          summary: 'HTTP 200',
        })),
    },
    receipts: createInMemoryDeploymentReceiptStore(),
    now: () => Date.parse(NOW_ISO),
  })
  return createDeploymentGatewayHandler({
    verify,
    service,
    checkReady: async () => {
      if (!readyOk) throw new Error('db down')
    },
  })
}

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Deployment MCP HTTP server and stdio bridge', () => {
  it('enforces HTTP boundaries, identity lineage, and denies shared control-plane service accounts and stale attempts', async () => {
    const handler = makeGateway()

    expect((await handler(new Request('http://gateway.local/healthz'))).status).toBe(200)
    expect((await handler(new Request('http://gateway.local/readyz'))).status).toBe(200)
    expect((await makeGateway(makeClusterFixture(), false)(new Request('http://gateway.local/readyz'))).status).toBe(
      503,
    )
    expect((await handler(new Request('http://gateway.local/unknown'))).status).toBe(404)
    expect((await handler(new Request('http://gateway.local/mcp', { method: 'GET' }))).status).toBe(405)
    expect(
      (
        await handler(
          new Request('http://gateway.local/mcp', { method: 'POST', headers: { origin: 'https://evil.example' } }),
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await handler(
          new Request('http://gateway.local/mcp', { method: 'POST', headers: { 'content-type': 'text/plain' } }),
        )
      ).status,
    ).toBe(415)
    expect(
      (
        await handler(
          new Request('http://gateway.local/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }),
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await handler(
          new Request('http://gateway.local/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-audience' },
            body: '{}',
          }),
        )
      ).status,
    ).toBe(401)

    // Reserved control-plane SA denied 403
    const saResp = await handler(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer control-plane-sa' },
        body: '{}',
      }),
    )
    expect(saResp.status).toBe(403)
    expect(await saResp.json()).toEqual({ error: 'identity_denied' })

    // Stale job attempt denied 409
    const staleHandler = makeGateway(makeClusterFixture({ jobUid: '99999999-9999-4999-8999-999999999999' }))
    const staleResp = await staleHandler(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer valid-projected-token' },
        body: '{}',
      }),
    )
    expect(staleResp.status).toBe(409)
    expect(await staleResp.json()).toEqual({ error: 'stale_attempt' })

    // Cancelled AgentRun denied 403 agent_run_cancelled
    const cancelledHandler = makeGateway(makeClusterFixture({ runPhase: 'Cancelled' }))
    const cancelledResp = await cancelledHandler(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer valid-projected-token' },
        body: '{}',
      }),
    )
    expect(cancelledResp.status).toBe(403)
    expect(await cancelledResp.json()).toEqual({ error: 'agent_run_cancelled' })
  })

  it('serves MCP tools end-to-end through the stdio bridge for both agy-ultra and codex providers', async () => {
    for (const [providerName, serviceAccount] of [
      ['agy-ultra', 'agy-ultra'],
      ['codex', 'codex-auto-ontology-runner'],
    ] as const) {
      const dir = await mkdtemp(join(tmpdir(), 'deploy-mcp-bridge-'))
      tempDirs.push(dir)
      const tokenPath = join(dir, 'token')
      await writeFile(tokenPath, 'valid-projected-token\n', 'utf8')

      const handler = makeGateway(makeClusterFixture({ providerName, serviceAccount }))
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const stopBridge = await connectDeploymentBridge(serverTransport, {
        gatewayUrl: new URL('http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp'),
        tokenPath,
        fetch: (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init)
          return handler(request)
        },
      })

      const client = new Client({ name: 'test-runner', version: '1.0.0' })
      await client.connect(clientTransport)
      try {
        const tools = await client.listTools()
        expect(tools.tools.map((tool) => tool.name)).toEqual([
          'inspect_release_status',
          'inspect_scoped_workload',
          'inspect_kargo_stage',
          'sync_argo_application',
          'retry_kargo_promotion',
          'run_application_checks',
          'get_delivery_receipt',
          'list_delivery_receipts',
        ])

        const inspected = await client.callTool(
          { name: 'inspect_release_status', arguments: { application: 'saigak', recordReceipt: true } },
          CallToolResultSchema,
        )
        expect(inspected.isError).not.toBe(true)
        const structured = inspected.structuredContent as Record<string, unknown>
        expect(structured.application).toBe('saigak')
        expect(typeof structured.receiptId).toBe('string')

        // Cross-scope call is denied with structured error
        const denied = await client.callTool(
          { name: 'inspect_release_status', arguments: { application: 'agents' } },
          CallToolResultSchema,
        )
        expect(denied.isError).toBe(true)
        expect((denied.structuredContent as Record<string, unknown>).error).toBe('application_denied')
      } finally {
        await client.close()
        await stopBridge()
      }
    }
  })
})
