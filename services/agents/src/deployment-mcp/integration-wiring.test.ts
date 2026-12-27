import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEPLOYMENT_MCP_AUDIENCE,
  DEPLOYMENT_MCP_BRIDGE,
  DEPLOYMENT_MCP_MOUNT_PATH,
  DEPLOYMENT_MCP_SERVER,
  DEPLOYMENT_MCP_TOKEN_PATH,
  DEPLOYMENT_SCOPE_ANNOTATION,
} from './config'
import { canonicalDeploymentHash, createInMemoryDeploymentReceiptStore, defaultLifecycleStages } from './receipts'
import { createAgentRunReconciler } from '../server/agents-controller/agent-run-reconciler'
import { submitJobRun } from '../server/agents-controller/job-runtime'
import type { createKubernetesClient } from '../server/kube-types'
import { evaluateProviderAdmissionReview } from '../server/provider-auth/admission-webhook'
import { AGENTS_CONTROLLER_SA } from '../server/provider-auth/contract'
import { assertControlPlaneResourceMutationAllowed } from '../server/provider-auth/control-plane-guard'
import { submitAgentRunEffect } from '../server/v1/agent-run-submit'
import { getAgentRunDeliveryReceiptsHandler } from '../server/v1/delivery-receipts'

const FUTURE_EXPIRY = new Date(Date.now() + 3600_000).toISOString()

const makeScopeJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    approvedBy: 'oidc:greg',
    environment: 'production',
    repository: 'proompteng/lab',
    operations: ['inspect', 'sync_argo', 'app_check'],
    applications: [{ name: 'saigak', targetNamespace: 'saigak', targetRevision: 'main' }],
    sourceCommit: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
    prNumber: 17223,
    expiresAt: FUTURE_EXPIRY,
    ...overrides,
  })

describe('Deployment MCP AGY/controller/admission/API integration wiring', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('projects Deployment MCP into AGY mcp_config.json, short-lived SA token, and reserved env without runner credentials', async () => {
    process.env.AGENTS_DEPLOYMENT_MCP_URL = 'http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp'
    process.env.AGENTS_DEPLOYMENT_MCP_NAMESPACES = 'agents'

    const applied: Record<string, unknown>[] = []
    const kube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        applied.push(resource)
        return { ...resource, metadata: { ...(resource.metadata as Record<string, unknown>), uid: 'job-uid-1' } }
      }),
    } as unknown as ReturnType<typeof createKubernetesClient>

    const agentRun = {
      metadata: {
        name: 'agy-deploy-saigak-1',
        namespace: 'agents',
        uid: '11111111-1111-4111-8111-111111111111',
        annotations: {
          [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson(),
        },
      },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: { target: 'saigak' },
      },
    }
    const agent = {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: { providerRef: { name: 'agy-ultra' } },
    }
    const provider = {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: {
        binary: '/usr/local/bin/agent-runner',
        adapter: {
          type: 'agy-cli',
          agy: { model: 'gemini-3.1-pro' },
        },
        workload: {
          serviceAccountName: 'agy-ultra',
        },
      },
    }

    await submitJobRun(
      kube,
      agentRun,
      agent,
      provider,
      { text: 'Verify and sync Saigak #17223' },
      null,
      'agents',
      'registry.ide-newton.ts.net/lab/agents-codex-runner:test',
      'job',
    )

    const inputsCm = applied.find(
      (item) =>
        item.kind === 'ConfigMap' && String((item.metadata as Record<string, unknown>).name).includes('-inputs'),
    )
    const specCm = applied.find(
      (item) => item.kind === 'ConfigMap' && String((item.metadata as Record<string, unknown>).name).includes('-spec'),
    )
    const job = applied.find((item) => item.kind === 'Job')

    expect(inputsCm).toBeDefined()
    const mcpConfigJson = JSON.parse(String((inputsCm!.data as Record<string, string>)['input-0'])) as {
      mcpServers: Record<string, { command: string; env: Record<string, string>; timeoutSeconds?: number }>
    }
    expect(mcpConfigJson.mcpServers[DEPLOYMENT_MCP_SERVER]).toEqual({
      command: DEPLOYMENT_MCP_BRIDGE,
      env: {
        AGENTS_DEPLOYMENT_MCP_URL: 'http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp',
        AGENTS_DEPLOYMENT_MCP_TOKEN_PATH: DEPLOYMENT_MCP_TOKEN_PATH,
      },
      timeoutSeconds: 135,
    })

    const runJson = JSON.parse(String((specCm!.data as Record<string, string>)['run.json'])) as {
      mcpServers?: Record<string, unknown>
    }
    expect(runJson.mcpServers?.[DEPLOYMENT_MCP_SERVER]).toEqual({
      transport: 'streamable-http',
      url: 'http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp',
      tokenPath: DEPLOYMENT_MCP_TOKEN_PATH,
    })

    const runnerSpec = JSON.parse(String((specCm!.data as Record<string, string>)['agent-runner.json'])) as {
      adapter: { agy: { prompt: string } }
    }
    expect(runnerSpec.adapter.agy.prompt).toContain('AgentRun deployment protocol:')
    expect(runnerSpec.adapter.agy.prompt).toContain('Never claim delivery from a clean Job exit alone')

    const podSpec = ((job!.spec as Record<string, unknown>).template as Record<string, unknown>).spec as {
      automountServiceAccountToken?: boolean
      volumes: Array<Record<string, unknown>>
      containers: Array<{ env: Array<{ name: string; value?: string }>; volumeMounts: Array<Record<string, unknown>> }>
    }
    expect(podSpec.automountServiceAccountToken).toBe(false)
    expect(
      podSpec.volumes.some((vol) => {
        const sources = (vol.projected as { sources?: Array<{ serviceAccountToken?: { audience?: string } }> })?.sources
        return sources?.some((source) => source.serviceAccountToken?.audience === DEPLOYMENT_MCP_AUDIENCE)
      }),
    ).toBe(true)
    expect(podSpec.containers[0]!.volumeMounts.some((mount) => mount.mountPath === DEPLOYMENT_MCP_MOUNT_PATH)).toBe(
      true,
    )

    const envNames = podSpec.containers[0]!.env.map((entry) => entry.name)
    expect(envNames).toContain('AGENTS_DEPLOYMENT_MCP_URL')
    expect(envNames).toContain('AGENTS_DEPLOYMENT_MCP_TOKEN_PATH')
    // No GitHub/Argo/Kargo/DB credentials leak into the runner Pod
    expect(envNames).not.toContain('GITHUB_TOKEN')
    expect(envNames).not.toContain('ARGOCD_AUTH_TOKEN')
    expect(envNames).not.toContain('DATABASE_URL')
  })

  it('projects Deployment MCP alongside Memory MCP into Codex threadConfig.mcp_servers', async () => {
    process.env.AGENTS_MEMORY_MCP_URL = 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080/mcp'
    process.env.AGENTS_MEMORY_MCP_NAMESPACES = 'agents'
    process.env.AGENTS_DEPLOYMENT_MCP_URL = 'http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp'
    process.env.AGENTS_DEPLOYMENT_MCP_NAMESPACES = 'agents'

    const applied: Record<string, unknown>[] = []
    const kube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        applied.push(resource)
        return { ...resource, metadata: { ...(resource.metadata as Record<string, unknown>), uid: 'job-uid-2' } }
      }),
    } as unknown as ReturnType<typeof createKubernetesClient>

    await submitJobRun(
      kube,
      {
        metadata: {
          name: 'codex-deploy-1',
          namespace: 'agents',
          uid: '22222222-2222-4222-8222-222222222222',
          annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson() },
        },
        spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'job' } },
      },
      { metadata: { name: 'codex-agent', namespace: 'agents' }, spec: { providerRef: { name: 'codex' } } },
      {
        metadata: { name: 'codex', namespace: 'agents' },
        spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'codex-app-server', codex: {} } },
      },
      { text: 'Check release' },
      null,
      'agents',
      'registry.ide-newton.ts.net/lab/agents-codex-runner:test',
      'job',
    )

    const specCm = applied.find(
      (item) => item.kind === 'ConfigMap' && String((item.metadata as Record<string, unknown>).name).includes('-spec'),
    )
    const runnerSpec = JSON.parse(String((specCm!.data as Record<string, string>)['agent-runner.json'])) as {
      adapter: { codex: { threadConfig: { mcp_servers: Record<string, unknown> } } }
    }
    expect(runnerSpec.adapter.codex.threadConfig.mcp_servers).toHaveProperty('agents_memory')
    expect(runnerSpec.adapter.codex.threadConfig.mcp_servers).toHaveProperty(DEPLOYMENT_MCP_SERVER)
  })

  it('fails closed in submitJobRun on parameter authority escalation or unconfigured gateway', async () => {
    const kube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => resource),
    } as unknown as ReturnType<typeof createKubernetesClient>
    const agent = { metadata: { name: 'agy-ultra', namespace: 'agents' }, spec: { providerRef: { name: 'agy-ultra' } } }
    const provider = {
      metadata: { name: 'agy-ultra', namespace: 'agents' },
      spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'agy-cli', agy: {} } },
    }

    await expect(
      submitJobRun(
        kube,
        {
          metadata: { name: 'escalate-1', namespace: 'agents', uid: '33333333-3333-4333-8333-333333333333' },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' }, parameters: { allow_argo_sync: 'true' } },
        },
        agent,
        provider,
        { text: 'Escalate' },
        null,
        'agents',
        'registry.ide-newton.ts.net/lab/agents-codex-runner:test',
        'job',
      ),
    ).rejects.toThrow(/may not grant or expand deployment authority/i)

    delete process.env.AGENTS_DEPLOYMENT_MCP_URL
    delete process.env.AGENTS_DEPLOYMENT_MCP_NAMESPACES
    await expect(
      submitJobRun(
        kube,
        {
          metadata: {
            name: 'disabled-gateway-1',
            namespace: 'agents',
            uid: '44444444-4444-4444-8444-444444444444',
            annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson() },
          },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
        },
        agent,
        provider,
        { text: 'Sync without gateway' },
        null,
        'agents',
        'registry.ide-newton.ts.net/lab/agents-codex-runner:test',
        'job',
      ),
    ).rejects.toThrow(/Deployment MCP gateway is not enabled/i)
  })

  it('distinguishes Job exit 0 from verified delivery via DeliveryVerified condition in agent-run-reconciler', async () => {
    const patches: Record<string, unknown>[] = []
    const makeReconciler = (verified: boolean) =>
      createAgentRunReconciler({
        setStatus: async (_kube, _run, status) => {
          patches.push(status)
        },
        nowIso: () => '2026-12-14T06:00:00.000Z',
        isKubeNotFoundError: () => false,
        resolveJobImage: () => 'registry.ide-newton.ts.net/lab/agents-codex-runner:test',
        getAgentRunRetentionDecision: () => ({ eligible: false }),
        getPrimitivesStore: async () => null,
        getTemporalClient: async () => null,
        reconcileWorkflowRun: async () => undefined,
        submitJobRun: async () => ({ type: 'job', name: 'job-1', namespace: 'agents' }),
        submitCustomRun: async () => ({ type: 'custom', name: 'c-1', namespace: 'agents' }),
        submitTemporalRun: async () => ({ type: 'temporal', name: 't-1', namespace: 'agents' }),
        reconcileTemporalRun: async () => undefined,
        buildConditions: () => [],
        isAgentRunImmutabilityEnforced: () => false,
        isAgentRunIdempotencyEnabled: () => false,
        parseQueueLimits: () => ({ perNamespace: 100, perRepo: 100, cluster: 100 }),
        parseRateLimits: () => ({ windowSeconds: 60, perNamespace: 100, perRepo: 100, cluster: 100 }),
        getControllerRateState: () => ({
          cluster: { count: 0, resetAt: 0 },
          perNamespace: new Map(),
          perRepo: new Map(),
        }),
        validateImplementationContract: () => ({ ok: true, requiredKeys: [] }),
        buildContractStatus: () => undefined,
        resolveRunnerServiceAccount: () => 'agy-ultra',
        applyJobTtlAfterStatus: async () => undefined,
        verifyJobConfigMaps: async () => ({ ok: true, names: [] }),
        isJobComplete: (job) => Number(((job.status as Record<string, unknown>) ?? {}).succeeded ?? 0) > 0,
        isJobFailed: () => false,
        checkDeliveryReceiptVerification: async () =>
          verified
            ? { verified: true, receiptId: 'rcpt-verified-1' }
            : { verified: false, reason: 'DeliveryNotVerified' },
      })

    const kube = {
      get: vi.fn(async (resource: string) => {
        if (resource === 'job') {
          return {
            metadata: { name: 'agy-deploy-job', namespace: 'agents', uid: 'job-uid-1' },
            status: { succeeded: 1, startTime: '2026-12-14T05:55:00Z', completionTime: '2026-12-14T05:59:00Z' },
          }
        }
        return null
      }),
      list: vi.fn(async () => ({ items: [] })),
      patch: vi.fn(async () => ({})),
    } as unknown as ReturnType<typeof createKubernetesClient>

    const scopedRun = {
      metadata: {
        name: 'agy-deploy-run',
        namespace: 'agents',
        uid: '55555555-5555-4555-8555-555555555555',
        generation: 1,
        annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson() },
      },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-deploy-job', namespace: 'agents', uid: 'job-uid-1' },
      },
    }
    const index = {
      admission: () => ({
        runningAgent: 0,
        runningRepo: 0,
        runningNamespace: 0,
        runningCluster: 0,
        queuedNamespace: 0,
        queuedRepo: 0,
        queuedCluster: 0,
      }),
      listNamespace: () => [],
    } as unknown as Parameters<ReturnType<typeof createAgentRunReconciler>['reconcileAgentRun']>[4]
    const concurrency = {
      perAgent: 10,
      perNamespace: 10,
      cluster: 10,
      repoConcurrency: { enabled: false, defaultLimit: 10, overrides: new Map<string, number>() },
      uncappedAgents: new Set<string>(),
    }

    // 1. Clean Job exit 0 WITHOUT verified delivery receipt -> DeliveryVerified: False
    await makeReconciler(false).reconcileAgentRun(kube, scopedRun, 'agents', [], index, concurrency)
    const unverifiedConditions = patches.at(-1)!.conditions as Array<{
      type: string
      status: string
      reason?: string
      message?: string
    }>
    expect(unverifiedConditions.find((c) => c.type === 'Succeeded')?.status).toBe('True')
    const deliveryFalse = unverifiedConditions.find((c) => c.type === 'DeliveryVerified')
    expect(deliveryFalse?.status).toBe('False')
    expect(deliveryFalse?.reason).toBe('DeliveryNotVerified')
    expect(deliveryFalse?.message).toContain('Job exit alone does not count as production delivery')

    // 2. Clean Job exit 0 WITH verified delivery receipt -> DeliveryVerified: True
    await makeReconciler(true).reconcileAgentRun(kube, scopedRun, 'agents', [], index, concurrency)
    const verifiedConditions = patches.at(-1)!.conditions as Array<{
      type: string
      status: string
      reason?: string
      message?: string
    }>
    const deliveryTrue = verifiedConditions.find((c) => c.type === 'DeliveryVerified')
    expect(deliveryTrue?.status).toBe('True')
    expect(deliveryTrue?.reason).toBe('DeliveryReceiptVerified')
    expect(deliveryTrue?.message).toContain('rcpt-verified-1')
  })

  it('denies deployment-scoped runs and parameter escalation on shared control-plane guard, submit API, and admission webhook', async () => {
    const kube = {
      get: vi.fn(async (resource: string) => {
        if (resource === 'agents.agents.proompteng.ai') {
          return { metadata: { name: 'agy-ultra', namespace: 'agents' }, spec: { providerRef: { name: 'agy-ultra' } } }
        }
        if (resource === 'agentproviders.agents.proompteng.ai') {
          return {
            metadata: { name: 'agy-ultra', namespace: 'agents' },
            spec: { binary: '/usr/local/bin/agent-runner' },
          }
        }
        return null
      }),
      list: vi.fn(async () => ({ items: [] })),
      patch: vi.fn(async () => ({})),
    } as unknown as ReturnType<typeof createKubernetesClient>

    // 1. Control-plane resource mutation guard denies deployment-scope & parameter escalation
    await expect(
      assertControlPlaneResourceMutationAllowed(kube, {
        kind: 'AgentRun',
        metadata: {
          name: 'shared-submit-1',
          namespace: 'agents',
          annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson() },
        },
        spec: { agentRef: { name: 'agy-ultra' } },
      }),
    ).rejects.toThrow(/shared control-plane submission is denied/i)

    await expect(
      assertControlPlaneResourceMutationAllowed(kube, {
        kind: 'AgentRun',
        metadata: { name: 'shared-escalate-1', namespace: 'agents' },
        spec: { agentRef: { name: 'agy-ultra' }, parameters: { allow_kargo_retry: 'true' } },
      }),
    ).rejects.toThrow(/may not grant or expand deployment authority/i)

    // 2. HTTP POST /v1/agent-runs submit API returns 403 for deployment-scope annotation
    const submitRequest = new Request('http://localhost/v1/agent-runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'deploy-deny-1' },
      body: JSON.stringify({
        agentRef: { name: 'agy-ultra' },
        namespace: 'agents',
        metadata: { annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson() } },
        implementationSpecRef: { name: 'impl-saigak' },
        runtime: { type: 'job' },
      }),
    })
    const submitError = await Effect.runPromise(
      submitAgentRunEffect(submitRequest, {
        kubeClient: kube,
        storeFactory: () =>
          ({
            ready: Promise.resolve(),
            close: async () => undefined,
          }) as never,
      }).pipe(Effect.flip),
    )
    expect(submitError._tag).toBe('AgentRunForbiddenError')

    // 3. Admission webhook enforces owner-only CREATE, principal match, and immutable UPDATE even on Stage 0 providers
    const webhookDeps = {
      kube,
      authorizer: { authorize: vi.fn(), revoke: vi.fn() },
    }
    const baseRun = {
      metadata: {
        name: 'owner-deploy-1',
        namespace: 'agents',
        uid: '66666666-6666-4666-8666-666666666666',
        annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson({ approvedBy: 'oidc:greg' }) },
      },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }
    const wrapReview = (request: NonNullable<Parameters<typeof evaluateProviderAdmissionReview>[0]['request']>) => ({
      apiVersion: 'admission.k8s.io/v1' as const,
      kind: 'AdmissionReview' as const,
      request: {
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        kind: { group: 'agents.proompteng.ai', version: 'v1alpha1', kind: 'AgentRun' },
        ...request,
      },
    })

    const saDenied = await evaluateProviderAdmissionReview(
      wrapReview({
        uid: 'rev-1',
        namespace: 'agents',
        name: 'owner-deploy-1',
        operation: 'CREATE',
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: baseRun,
      }),
      webhookDeps,
    )
    expect(saDenied.response?.allowed).toBe(false)
    expect(saDenied.response?.status?.message).toMatch(/direct authenticated human owner/i)

    for (const forbiddenPrincipal of ['admin', 'system:anonymous', 'system:kube-scheduler']) {
      const denied = await evaluateProviderAdmissionReview(
        wrapReview({
          uid: `rev-forbidden-${forbiddenPrincipal}`,
          namespace: 'agents',
          name: 'owner-deploy-1',
          operation: 'CREATE',
          userInfo: { username: forbiddenPrincipal },
          object: {
            ...baseRun,
            metadata: {
              ...baseRun.metadata,
              annotations: { [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson({ approvedBy: forbiddenPrincipal }) },
            },
          },
        }),
        webhookDeps,
      )
      expect(denied.response?.allowed).toBe(false)
      expect(denied.response?.status?.message).toMatch(/direct authenticated human owner/i)
    }

    const forgedPrincipalDenied = await evaluateProviderAdmissionReview(
      wrapReview({
        uid: 'rev-2',
        namespace: 'agents',
        name: 'owner-deploy-1',
        operation: 'CREATE',
        userInfo: { username: 'oidc:other-user' },
        object: baseRun,
      }),
      webhookDeps,
    )
    expect(forgedPrincipalDenied.response?.allowed).toBe(false)
    expect(forgedPrincipalDenied.response?.status?.message).toMatch(
      /must match the authenticated submitting principal/i,
    )

    const ownerAllowed = await evaluateProviderAdmissionReview(
      wrapReview({
        uid: 'rev-3',
        namespace: 'agents',
        name: 'owner-deploy-1',
        operation: 'CREATE',
        userInfo: { username: 'oidc:greg' },
        object: baseRun,
      }),
      webhookDeps,
    )
    expect(ownerAllowed.response?.allowed).toBe(true)

    const updateDenied = await evaluateProviderAdmissionReview(
      wrapReview({
        uid: 'rev-4',
        namespace: 'agents',
        name: 'owner-deploy-1',
        operation: 'UPDATE',
        userInfo: { username: 'oidc:greg' },
        oldObject: baseRun,
        object: {
          ...baseRun,
          metadata: {
            ...baseRun.metadata,
            annotations: {
              [DEPLOYMENT_SCOPE_ANNOTATION]: makeScopeJson({
                approvedBy: 'oidc:greg',
                operations: ['inspect', 'sync_argo', 'retry_kargo_promotion', 'app_check'],
              }),
            },
          },
        },
      }),
      webhookDeps,
    )
    expect(updateDenied.response?.allowed).toBe(false)
    expect(updateDenied.response?.status?.message).toMatch(/immutable after admission/i)
  })

  it('serves sanitized durable receipts and deliveryVerified state over GET /v1/agent-runs/$id/delivery-receipts', async () => {
    const store = createInMemoryDeploymentReceiptStore()
    const runUid = '77777777-7777-4777-8777-777777777777'
    const { receipt } = await store.reserve({
      agentRunUid: runUid,
      agentRunName: 'agy-deploy-saigak-1',
      agentRunNamespace: 'agents',
      providerName: 'agy-ultra',
      serviceAccount: 'agy-ultra',
      operation: 'sync_argo_application',
      application: 'saigak',
      environment: 'production',
      idempotencyKey: 'saigak-sync-1',
      canonicalArgumentHash: canonicalDeploymentHash({ application: 'saigak' }),
      authorizationMode: 'scope_policy',
      approvedBy: 'oidc:greg',
      sourceCommit: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
      argoRevision: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
      lifecycleStages: defaultLifecycleStages(),
    })
    await store.claim(receipt.id)
    const now = new Date().toISOString()
    await store.complete(receipt.id, {
      state: 'succeeded',
      lifecycleStages: {
        ...defaultLifecycleStages(now),
        reconciliation: { status: 'verified', observedAt: now },
        rollout: { status: 'verified', observedAt: now },
        runtimeAcceptance: { status: 'verified', observedAt: now },
      },
    })

    const kube = {
      get: vi.fn(async (_res: string, name: string) =>
        name === 'agy-deploy-saigak-1'
          ? { metadata: { name, namespace: 'agents', uid: runUid }, status: { phase: 'Succeeded' } }
          : null,
      ),
    }

    const byName = await getAgentRunDeliveryReceiptsHandler(
      'agy-deploy-saigak-1',
      new Request('http://localhost/v1/agent-runs/agy-deploy-saigak-1/delivery-receipts?namespace=agents'),
      { kube, receiptStore: store },
    )
    expect(byName.status).toBe(200)
    expect(byName.headers.get('cache-control')).toBe('no-store')
    const byNameBody = (await byName.json()) as {
      ok: boolean
      deliveryVerified: boolean
      receipts: Array<{ id: string }>
    }
    expect(byNameBody.ok).toBe(true)
    expect(byNameBody.deliveryVerified).toBe(true)
    expect(byNameBody.receipts).toHaveLength(1)
    expect(byNameBody.receipts[0]!.id).toBe(receipt.id)

    // Historical lookup by UID still works after Kubernetes AgentRun GC
    const byUid = await getAgentRunDeliveryReceiptsHandler(
      runUid,
      new Request(`http://localhost/v1/agent-runs/${runUid}/delivery-receipts?namespace=agents`),
      { kube, receiptStore: store },
    )
    expect(byUid.status).toBe(200)
    const byUidBody = (await byUid.json()) as { deliveryVerified: boolean }
    expect(byUidBody.deliveryVerified).toBe(true)
  })
})
