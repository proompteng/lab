import { readFileSync } from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, parseAllDocuments } from 'yaml'

import {
  AGENT_RUN_SPEC_HASH_ANNOTATION,
  buildRunSpecContext,
  buildRunSpec,
  getJobAcceptanceSpecHash,
  getMountedConfigMapNames,
  makeName,
  normalizeLabelValue,
  resolveRunnerServiceAccount,
  submitJobRun,
  verifyJobConfigMaps,
} from '~/server/agents-controller/job-runtime'
import { hashAgentRunImmutableSpec } from '~/server/agents-controller/immutable-spec'
import {
  ATTEMPT_GENERATION,
  ATTEMPT_GENERATION_LABEL,
  CHECKPOINT_ID,
  defaultDurableOperationId,
  DURABLE_ATTEMPT_GENERATION_ENV,
  DURABLE_CHECKPOINT_ID_ENV,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  DURABLE_INPUT_DIGEST_ENV,
  DURABLE_OPERATION_ID_ENV,
  DURABLE_RESULT_DIGEST_ENV,
  DURABLE_RESULT_REF_ENV,
  DURABLE_WORKSPACE_UID_ENV,
  OPERATION_ID,
  RESTATE_INVOCATION,
  RESULT_DIGEST,
  RESULT_REF,
  WORKSPACE_UID,
} from '~/server/durable-agent-run/launch'
import { DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH, runWorkspaceClaimName } from '~/server/durable-agent-run/workspace'
import {
  AgentProviderStage,
  PROVIDER_AUTH_RECEIPT_ANNOTATION,
  ProviderAuthorizationError,
  setProviderAuthorizerForTest,
} from '~/server/provider-auth'
import * as swarmResources from '~/swarm/resources'

const captureJobManifests = () => {
  const applied: Record<string, unknown>[] = []
  const kube = {
    get: vi.fn(async () => null),
    apply: vi.fn(async (resource: Record<string, unknown>) => {
      applied.push(resource)
      return resource
    }),
  }
  return { kube, applied }
}

const readJobPodSpec = (job: Record<string, unknown> | undefined) => {
  const jobSpec = (job?.spec as Record<string, unknown> | undefined) ?? {}
  const template = (jobSpec.template as Record<string, unknown> | undefined) ?? {}
  return (template.spec as Record<string, unknown> | undefined) ?? {}
}

const productionCodexProvider = () =>
  parse(
    readFileSync(
      new URL('../../../../../argocd/applications/agents/codex-agentprovider.yaml', import.meta.url),
      'utf8',
    ),
  ) as Record<string, unknown>

describe('agents controller job-runtime module', () => {
  beforeEach(() => {
    vi.stubEnv('AGENTS_STEERING_RUNNER_URL', undefined)
    vi.stubEnv('AGENTS_MEMORY_MCP_URL', undefined)
    vi.stubEnv('AGENTS_MEMORY_MCP_NAMESPACES', 'agents')
    vi.stubEnv('AGENTS_ATUIN_ENABLED', 'true')
    vi.stubEnv('AGENTS_SWARM_RUNNER_URL', undefined)
  })

  afterEach(() => vi.unstubAllEnvs())

  it('creates DNS-safe names and appends stable hash when needed', () => {
    const short = makeName('Run_One', 'job')
    expect(short).toBe('run-one-job')

    const longBase = 'x'.repeat(80)
    const long = makeName(longBase, 'workflow')
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long).toMatch(/^x+-[a-f0-9]{8}$/)
  })

  it('normalizes Kubernetes label values', () => {
    expect(normalizeLabelValue('Team/Backend')).toBe('team-backend')
    expect(normalizeLabelValue('___')).toBe('unknown')
  })

  it('resolves runner service account from runtime, provider, then env default', () => {
    vi.stubEnv('AGENTS_AGENT_RUNNER_SERVICE_ACCOUNT', 'runner-default')
    expect(resolveRunnerServiceAccount({ serviceAccount: 'runtime-sa' })).toBe('runtime-sa')
    expect(resolveRunnerServiceAccount({ serviceAccountName: 'runtime-sa-name' })).toBe('runtime-sa-name')
    expect(resolveRunnerServiceAccount({}, { spec: { workload: { serviceAccountName: 'provider-sa' } } })).toBe(
      'provider-sa',
    )
    expect(
      resolveRunnerServiceAccount(
        { serviceAccountName: 'runtime-sa-name' },
        { spec: { workload: { serviceAccountName: 'provider-sa' } } },
      ),
    ).toBe('runtime-sa-name')
    expect(resolveRunnerServiceAccount({})).toBe('runner-default')
  })

  it.each([
    {
      label: 'codex-app-server',
      runtimeType: 'job' as const,
      providerSpec: {
        adapter: { type: 'codex-app-server', codex: { prompt: 'prompt' } },
        workload: { serviceAccountName: 'provider-runner', automountServiceAccountToken: false },
      },
    },
    {
      label: 'agy-cli',
      runtimeType: 'job' as const,
      providerSpec: {
        adapter: { type: 'agy-cli', agy: { prompt: 'prompt' } },
        workload: { serviceAccountName: 'provider-runner', automountServiceAccountToken: false },
      },
    },
    {
      label: 'anypi exec',
      runtimeType: 'job' as const,
      providerSpec: {
        binary: '/usr/local/bin/anypi-runner',
        adapter: { type: 'exec' },
        envTemplate: {
          AGENT_RUN_NAME: '{{agentRun.name}}',
          AGENT_RUN_NAMESPACE: '{{agentRun.namespace}}',
        },
        workload: { serviceAccountName: 'provider-runner', automountServiceAccountToken: false },
      },
    },
    {
      label: 'custom adapter workflow step',
      runtimeType: 'workflow' as const,
      providerSpec: {
        binary: '/usr/local/bin/custom-runner',
        adapter: { type: 'custom-runtime', custom: { mode: 'autonomous' } },
        workload: { serviceAccountName: 'provider-runner', automountServiceAccountToken: false },
      },
    },
  ])('projects a steering-only identity into $label Jobs without duplicates', async ({ runtimeType, providerSpec }) => {
    const steeringUrl = 'http://agents-runner-steering.agents.svc.cluster.local:8091'
    vi.stubEnv('AGENTS_STEERING_RUNNER_URL', steeringUrl)
    const resources: Record<string, unknown>[] = []
    const kube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        resources.push(resource)
        return { ...resource, metadata: { ...(resource.metadata as object), uid: 'job-uid' } }
      }),
    }
    const ref = await submitJobRun(
      kube as never,
      { metadata: { name: 'steerable', uid: 'run-uid', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent' }, spec: {} },
      {
        metadata: { name: 'provider' },
        spec: providerSpec,
      },
      { summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-runner:tag',
      runtimeType,
    )
    expect(ref.uid).toBe('job-uid')
    const podSpec = readJobPodSpec(resources.find((resource) => resource.kind === 'Job'))
    expect(podSpec.serviceAccountName).toBe('provider-runner')
    expect(podSpec.automountServiceAccountToken).toBe(false)
    expect(podSpec.volumes).toContainEqual({
      name: 'agents-steering-identity',
      projected: {
        sources: [{ serviceAccountToken: { audience: 'agents-steering', expirationSeconds: 600, path: 'token' } }],
      },
    })
    const [runner] = podSpec.containers as Record<string, unknown>[]
    expect(runner?.ports).toBeUndefined()
    expect(runner?.volumeMounts).toContainEqual({
      name: 'agents-steering-identity',
      mountPath: '/var/run/secrets/agents-steering',
      readOnly: true,
    })
    const env = (runner?.env as Array<{ name: string; value?: string; valueFrom?: unknown }>) ?? []
    expect(env).toEqual(
      expect.arrayContaining([
        { name: 'AGENT_RUN_NAME', value: 'steerable' },
        { name: 'AGENT_RUN_NAMESPACE', value: 'agents' },
        { name: 'AGENT_RUN_UID', value: 'run-uid' },
        { name: 'AGENT_RUN_POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
        { name: 'AGENTS_STEERING_RUNNER_URL', value: steeringUrl },
        { name: 'AGENTS_STEERING_TOKEN_PATH', value: '/var/run/secrets/agents-steering/token' },
      ]),
    )
    const envNames = env.map((entry) => entry.name)
    expect(new Set(envNames).size).toBe(envNames.length)
    expect(resources.map(({ kind }) => kind)).not.toContain('RoleBinding')
  })

  it('stamps read-only memory on the investigation Job and its runner prompt', async () => {
    vi.stubEnv('AGENTS_MEMORY_MCP_URL', 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080/mcp')
    const resources: Record<string, unknown>[] = []
    const kube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        resources.push(resource)
        return { ...resource, metadata: { ...(resource.metadata as object), uid: 'job-uid' } }
      }),
    }
    await submitJobRun(
      kube as never,
      { metadata: { name: 'investigation', uid: 'run-uid', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent' }, spec: {} },
      { metadata: { name: 'codex' }, spec: { adapter: { type: 'codex-app-server' } } },
      { text: 'Inspect the rollout', memoryReadOnly: true },
      null,
      'agents',
      'runner:test',
      'job',
    )
    expect(resources.find(({ kind }) => kind === 'Job')).toMatchObject({
      metadata: { annotations: { 'agents.proompteng.ai/memory-access': 'read-only' } },
    })
    const data = resources.find(({ data }) => Boolean((data as Record<string, string>)?.['agent-runner.json']))
      ?.data as Record<string, string>
    const prompt = JSON.parse(data['agent-runner.json']!).adapter.codex.prompt
    const pod = readJobPodSpec(resources.find(({ kind }) => kind === 'Job'))
    expect(pod.containers).toContainEqual(
      expect.objectContaining({ env: expect.arrayContaining([{ name: 'AGENTS_COMMAND_HISTORY', value: 'disabled' }]) }),
    )
    expect(prompt).toContain('Memory access is read-only for this run.')
    expect(prompt).not.toContain('persist_memory')
  })

  it.each(['codex-app-server', 'agy-cli', 'exec'] as const)(
    'projects the current swarm assignment and preserves provider MCP configuration for %s',
    async (type) => {
      const gateway = 'http://agents-swarm.agents.svc:8092'
      const memoryUrl = 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080/mcp'
      vi.stubEnv('AGENTS_MEMORY_MCP_URL', memoryUrl)
      vi.stubEnv('AGENTS_SWARM_RUNNER_URL', gateway)
      vi.stubEnv('AGENTS_STEERING_RUNNER_URL', 'http://agents-runner-steering.agents.svc:8091')
      const binding = vi.spyOn(swarmResources, 'validateSwarmLaunch').mockResolvedValueOnce({
        key: { name: 'release-test', namespace: 'agents', uid: 'swarm-uid', resourceVersion: '1' },
        workspaceMode: 'branch',
        config: {
          member: 'worker-a',
          provider: 'test-provider',
          model: 'selected',
          sessionId: 'persisted',
          claim: 'swarm-claim',
        },
      })
      const resources: Record<string, unknown>[] = []
      const kube = {
        get: vi.fn(async () => null),
        apply: vi.fn(async (resource: Record<string, unknown>) => {
          resources.push(resource)
          return { ...resource, metadata: { ...(resource.metadata as object), uid: 'job-uid' } }
        }),
      }
      try {
        await submitJobRun(
          kube as never,
          { metadata: { name: 'test-run', uid: 'run-uid', namespace: 'agents' }, spec: {} },
          { metadata: { name: 'agent' }, spec: {} },
          {
            metadata: { name: 'test-provider' },
            spec: {
              ...(type === 'exec' ? { binary: '/usr/bin/custom-runner' } : {}),
              adapter: { type, codex: { threadConfig: { mcp_servers: { original: { command: '/original' } } } } },
              ...(type === 'agy-cli'
                ? {
                    inputFiles: [
                      {
                        path: '/root/.gemini/config/mcp_config.json',
                        content: '{"mcpServers":{"original":{"command":"/original"}}}',
                      },
                    ],
                  }
                : {}),
              envTemplate: { AGENTS_SWARM_URL: 'https://outside.invalid' },
            },
          },
          { text: 'Public board brief' },
          null,
          'agents',
          'runner:test',
          'job',
        )
      } finally {
        binding.mockRestore()
      }
      const pod = readJobPodSpec(resources.find(({ kind }) => kind === 'Job'))
      expect(pod.automountServiceAccountToken).toBe(false)
      expect(pod.volumes).toContainEqual({
        name: 'agents-swarm-workspace',
        persistentVolumeClaim: { claimName: 'swarm-claim' },
      })
      expect(pod.volumes).toContainEqual({
        name: 'agents-swarm-identity',
        projected: {
          sources: [
            { serviceAccountToken: { audience: 'agents.proompteng.ai/swarm', expirationSeconds: 600, path: 'token' } },
          ],
        },
      })
      const [container] = pod.containers as {
        env: { name: string; value?: string }[]
        volumeMounts: { mountPath: string }[]
      }[]
      const env = Object.fromEntries(container!.env.map(({ name, value }) => [name, value]))
      expect(Object.keys(env)).toHaveLength(container!.env.length)
      expect(env).toMatchObject({
        AGENTS_MEMORY_MCP_URL: memoryUrl,
        AGENTS_MEMORY_MCP_TOKEN_PATH: '/var/run/secrets/agents-memory-mcp/token',
        AGENTS_COMMAND_HISTORY: 'enabled',
        AGENTS_SWARM_NAME: 'release-test',
        AGENTS_SWARM_MEMBER: 'worker-a',
        AGENTS_SWARM_UID: 'swarm-uid',
        AGENTS_SWARM_URL: gateway,
        AGENTS_SWARM_MODEL: 'selected',
        AGENTS_SWARM_TOKEN_PATH: '/var/run/secrets/agents-swarm/token',
        AGENT_RUN_NAME: 'test-run',
        AGENT_RUN_UID: 'run-uid',
      })
      expect(container!.volumeMounts.map(({ mountPath }) => mountPath)).toContain('/var/run/agents-swarm/bridge.mjs')
      const projection = (pod.volumes as { name: string; projected?: { sources: unknown[] } }[]).find(({ projected }) =>
        projected?.sources.some(
          (source) =>
            (source as { serviceAccountToken?: { audience: string } }).serviceAccountToken?.audience ===
            'agents.proompteng.ai/memory-mcp',
        ),
      )
      expect(projection?.projected?.sources).toEqual([
        { serviceAccountToken: { audience: 'agents.proompteng.ai/memory-mcp', expirationSeconds: 600, path: 'token' } },
      ])
      expect(container!.volumeMounts).toContainEqual({
        name: projection?.name,
        mountPath: '/var/run/secrets/agents-memory-mcp',
        readOnly: true,
      })
      const mapData = resources
        .filter(({ kind }) => kind === 'ConfigMap')
        .map(({ data }) => data as Record<string, string>)
      const runner = JSON.parse(mapData.find((data) => data['agent-runner.json'])!['agent-runner.json']!)
      const run = JSON.parse(mapData.find((data) => data['run.json'])!['run.json']!)
      expect(run.mcpServers.agents_memory).toEqual({
        transport: 'streamable-http',
        url: memoryUrl,
        tokenPath: '/var/run/secrets/agents-memory-mcp/token',
      })
      const prompt =
        type === 'codex-app-server' ? runner.adapter.codex.prompt : (runner.adapter.agy?.prompt ?? run.prompt)
      expect(prompt).toContain('agents_memory/retrieve_memory')
      expect(prompt).toContain('agents_memory/persist_memory')
      expect(prompt).toContain('agents_memory/memory_retire')
      expect(prompt).toContain('Public board brief')
      if (type === 'codex-app-server') {
        expect(runner.adapter.codex).toMatchObject({
          threadId: 'persisted',
          model: 'selected',
          threadConfig: {
            mcp_servers: {
              original: { command: '/original' },
              swarm: { command: 'bun' },
              agents_memory: {
                command: '/usr/local/bin/agents-memory-mcp-bridge',
                env: { AGENTS_MEMORY_MCP_URL: memoryUrl },
              },
            },
          },
        })
      }
      if (type === 'agy-cli') {
        expect(runner.adapter.agy).toMatchObject({ threadId: 'persisted', model: 'selected' })
        const config = mapData.flatMap(Object.values).find((value) => value.startsWith('{"mcpServers":'))
        expect(JSON.parse(config!)).toMatchObject({
          mcpServers: {
            original: { command: '/original' },
            swarm: { command: 'bun' },
            agents_memory: {
              command: '/usr/local/bin/agents-memory-mcp-bridge',
              env: { AGENTS_MEMORY_MCP_URL: memoryUrl },
            },
          },
        })
      }
    },
  )

  it.each([
    { projected: true, optIn: undefined, override: undefined, automount: false },
    { projected: true, optIn: true, override: undefined, automount: true },
    { projected: true, optIn: true, override: 'other-runner', automount: false },
    { projected: false, optIn: true, override: undefined, automount: true },
  ])('renders the API token mount policy: %j', async ({ projected, optIn, override, automount }) => {
    const { kube, applied } = captureJobManifests()

    await submitJobRun(
      kube as never,
      {
        metadata: { name: 'linear-run', uid: 'run-uid-1', namespace: 'agents' },
        spec: { runtime: { config: { activeDeadlineSeconds: 7200, serviceAccountName: override } } },
      },
      { metadata: { name: 'codex-linear-agent' }, spec: {} },
      {
        metadata: { name: 'codex-linear' },
        spec: {
          adapter: { type: 'codex-app-server', codex: { prompt: 'demo prompt' } },
          workload: {
            serviceAccountName: 'codex-linear-runner',
            automountServiceAccountToken: optIn,
            ...(projected
              ? {
                  serviceAccountToken: {
                    audience: 'agents.proompteng.ai/linear-mcp',
                    expirationSeconds: 600,
                    mountPath: '/var/run/secrets/agents-linear-mcp',
                  },
                }
              : {}),
          },
        },
      },
      { source: { provider: 'linear', externalId: 'PROOMPT-123' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-codex-runner:tag',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    expect(job).toMatchObject({
      spec: {
        activeDeadlineSeconds: 7200,
        template: { metadata: { labels: { 'agents.proompteng.ai/run-uid': 'run-uid-1' } } },
      },
    })
    const podSpec = readJobPodSpec(job)
    const container = (podSpec.containers as Record<string, unknown>[])[0] ?? {}
    const env = (container.env as Record<string, unknown>[]) ?? []
    const volumes = (podSpec.volumes as Record<string, unknown>[]) ?? []
    const mounts = (container.volumeMounts as Record<string, unknown>[]) ?? []

    expect(podSpec.serviceAccountName).toBe(override ?? 'codex-linear-runner')
    expect(podSpec.automountServiceAccountToken).toBe(automount)
    expect(env).toContainEqual({ name: 'AGENT_RUN_UID', value: 'run-uid-1' })
    expect(
      applied.some((item) => (item.metadata as Record<string, unknown>)?.name === 'linear-run-job-telemetry'),
    ).toBe(false)
    const mcpEnv = {
      name: 'AGENTS_MCP_IDENTITY_TOKEN_PATH',
      value: '/var/run/secrets/agents-linear-mcp/token',
    }
    if (!projected) {
      expect(env).not.toContainEqual(mcpEnv)
      expect(volumes.some((volume) => volume.projected)).toBe(false)
      return
    }
    expect(env).toContainEqual(mcpEnv)
    expect(volumes).toContainEqual(
      expect.objectContaining({
        projected: {
          defaultMode: 420,
          sources: [
            {
              serviceAccountToken: {
                audience: 'agents.proompteng.ai/linear-mcp',
                expirationSeconds: 600,
                path: 'token',
              },
            },
          ],
        },
      }),
    )
    expect(mounts).toContainEqual(
      expect.objectContaining({
        mountPath: '/var/run/secrets/agents-linear-mcp',
        readOnly: true,
      }),
    )
  })

  it.each([
    { enabled: true, hostPath: '/var/lib/agents-workspace-cache', standard: true, repository: 'proompteng/lab' },
    { enabled: false, hostPath: undefined, standard: true, repository: 'proompteng/lab' },
    { enabled: false, hostPath: '/var/lib/..', standard: true, repository: 'proompteng/lab' },
    { enabled: false, hostPath: '/var/lib/agents-workspace-cache', standard: false, repository: 'proompteng/lab' },
    { enabled: false, hostPath: '/var/lib/agents-workspace-cache', standard: true, repository: 'org/other' },
  ])(
    'mounts the host workspace cache only for opted-in standard lab runs ($enabled, $hostPath, $standard, $repository)',
    async ({ enabled, hostPath, standard, repository }) => {
      const standardImage = 'registry.example/agents-codex-runner:standard'
      vi.stubEnv('AGENTS_AGENT_RUNNER_IMAGE', standardImage)
      vi.stubEnv('AGENTS_AGENT_RUNNER_SHARED_CACHE_HOST_PATH', hostPath)
      const { kube } = captureJobManifests()
      await submitJobRun(
        kube as never,
        { metadata: { name: 'cache-run', namespace: 'agents' } },
        { metadata: { name: 'codex-agent' } },
        { metadata: { name: 'codex' }, spec: { adapter: { type: 'codex-app-server' } } },
        { summary: 'Run summary' },
        null,
        'agents',
        standard ? standardImage : 'registry.example/custom-runner:tag',
        'job',
        {
          vcs: {
            ok: true,
            skip: false,
            mode: 'read-only',
            requiredSecrets: [],
            context: { repository, cloneBaseUrl: 'https://github.com' },
          },
        },
      )

      const podSpec = readJobPodSpec(kube.apply.mock.calls.find(([resource]) => resource.kind === 'Job')?.[0])
      const volumes = podSpec.volumes as Record<string, unknown>[]
      const [container] = podSpec.containers as { volumeMounts: Record<string, unknown>[] }[]
      const name = 'cache-run-shared-workspace-cache'
      expect(volumes.filter((volume) => volume.hostPath)).toEqual(
        enabled ? [{ name, hostPath: { path: hostPath, type: 'DirectoryOrCreate' } }] : [],
      )
      expect(container.volumeMounts.filter((mount) => mount.mountPath === '/var/cache/agents-shared')).toEqual(
        enabled ? [{ name, mountPath: '/var/cache/agents-shared', readOnly: true }] : [],
      )
    },
  )

  it.each([
    { name: 'lab parameters without vcsRef', repository: 'proompteng/lab', enabled: true },
    { name: 'GPU without vcsRef', repository: 'proompteng/lab', enabled: true, gpu: true },
    { name: 'explicit vcsPolicy mode none', repository: 'proompteng/lab', vcsPolicyMode: 'none', enabled: false },
    { name: 'other repository without vcsRef', repository: 'org/other', enabled: false },
  ])(
    'applies shared workspace cache and disk scratch for standard runners without vcsRef ($name)',
    async ({ repository, vcsPolicyMode, enabled, gpu }) => {
      const standardImage = 'registry.example/agents-codex-runner:standard'
      vi.stubEnv('AGENTS_AGENT_RUNNER_IMAGE', standardImage)
      vi.stubEnv('AGENTS_AGENT_RUNNER_SHARED_CACHE_HOST_PATH', '/var/lib/agents-workspace-cache')
      vi.stubEnv(
        'AGENTS_AGENT_RUNNER_RESOURCES',
        JSON.stringify({
          requests: { 'ephemeral-storage': '8Gi' },
          limits: { memory: '32Gi', 'ephemeral-storage': '48Gi' },
        }),
      )
      const { kube } = captureJobManifests()
      await submitJobRun(
        kube as never,
        {
          metadata: { name: 'param-cache-run', namespace: 'agents', uid: 'param-cache-uid' },
          spec: {
            parameters: { repository },
            workload: gpu
              ? {
                  resources: {
                    requests: { memory: '16Gi', 'nvidia.com/gpu': '1' },
                    limits: { memory: '64Gi', 'nvidia.com/gpu': '1' },
                  },
                }
              : undefined,
            ...(vcsPolicyMode ? { vcsPolicy: { mode: vcsPolicyMode } } : {}),
          },
        },
        { metadata: { name: gpu ? 'google-agent' : 'codex-agent' } },
        {
          metadata: { name: gpu ? 'google' : 'codex' },
          spec: { adapter: { type: gpu ? 'agy-cli' : 'codex-app-server' } },
        },
        { summary: 'Run summary' },
        null,
        'agents',
        standardImage,
        'job',
      )

      const podSpec = readJobPodSpec(kube.apply.mock.calls.find(([resource]) => resource.kind === 'Job')?.[0])
      const volumes = podSpec.volumes as { name: string; emptyDir?: { medium?: string; sizeLimit?: string } }[]
      const [container] = podSpec.containers as {
        volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[]
        env: { name: string; value?: string }[]
      }[]
      const scratchAt = (path: string) => {
        const mount = container.volumeMounts.find((entry) => entry.mountPath === path)
        return volumes.find((volume) => volume.name === mount?.name)?.emptyDir
      }

      expect(container.volumeMounts.filter((mount) => mount.mountPath === '/var/cache/agents-shared')).toEqual(
        enabled
          ? [{ name: 'param-cache-run-shared-workspace-cache', mountPath: '/var/cache/agents-shared', readOnly: true }]
          : [],
      )
      expect(container.env.find((entry) => entry.name === 'BAYN_RESEARCH_SHARED_CACHE_DIR')?.value).toBe(
        enabled ? '/var/cache/agents-shared/bayn' : undefined,
      )
      expect(scratchAt('/workspace')).toEqual(
        enabled ? { sizeLimit: gpu ? '24Gi' : '16Gi' } : { medium: 'Memory', sizeLimit: '16Gi' },
      )
      expect(scratchAt('/var/cache/agents-runner')).toEqual(
        gpu ? { medium: 'Memory', sizeLimit: '8Gi' } : { sizeLimit: '8Gi' },
      )
    },
  )

  it.each([
    { name: 'cache enabled', hostPath: '/var/lib/agents-workspace-cache', disk: true, packages: 'disk' },
    { name: 'cache disabled', disk: true, packages: 'disk' },
    { name: 'GPU with reserved RAM', disk: true, gpu: true, request: '16Gi', limit: '64Gi', packages: 'memory' },
    { name: 'GPU with small request', disk: true, gpu: true, request: '15Gi', limit: '64Gi', packages: 'disk' },
    { name: 'GPU with small limit', disk: true, gpu: true, request: '16Gi', limit: '63Gi', packages: 'disk' },
    { name: 'CPU with reserved RAM', disk: true, request: '16Gi', limit: '64Gi', packages: 'disk' },
    { name: 'existing storage budget', storageLimit: '16Gi', disk: true },
    { name: 'low disk request', storageRequest: '4Gi', disk: false },
    { name: 'low disk limit', storageLimit: '15.5Gi', disk: false },
    { name: 'no disk budget', noBudget: true, disk: false },
    { name: 'another repository', repository: 'org/other', disk: false, packages: 'disk' },
    {
      name: 'GPU in another repository',
      repository: 'org/other',
      disk: false,
      gpu: true,
      request: '16Gi',
      limit: '64Gi',
      packages: 'disk',
    },
  ])('keeps Lab checkout and Bun cache off tmpfs when disk is budgeted ($name)', async (testCase) => {
    const standardImage = 'registry.example/agents-codex-runner:standard'
    vi.stubEnv('AGENTS_AGENT_RUNNER_IMAGE', standardImage)
    vi.stubEnv('AGENTS_AGENT_RUNNER_SHARED_CACHE_HOST_PATH', testCase.hostPath)
    const endpoint = testCase.disk ? 'http://tempo.example:4318' : undefined
    vi.stubEnv('AGENTS_CODEX_RUNNER_OTLP_ENDPOINT', endpoint)
    vi.stubEnv(
      'AGENTS_AGENT_RUNNER_RESOURCES',
      testCase.noBudget
        ? undefined
        : JSON.stringify({
            requests: { 'ephemeral-storage': '8Gi' },
            limits: { memory: '32Gi', 'ephemeral-storage': '48Gi' },
          }),
    )
    const { kube } = captureJobManifests()
    await submitJobRun(
      kube as never,
      {
        metadata: { name: 'lab-run', namespace: 'agents', uid: 'lab-run-uid' },
        spec: {
          workload: {
            resources: {
              requests: { 'ephemeral-storage': testCase.storageRequest, memory: testCase.request },
              limits: {
                'ephemeral-storage': testCase.storageLimit,
                memory: testCase.limit,
                ...(testCase.gpu ? { 'nvidia.com/gpu': '1' } : {}),
              },
            },
          },
        },
      },
      { metadata: { name: 'codex-agent' } },
      {
        metadata: { name: 'codex' },
        spec: {
          adapter: { type: 'codex-app-server' },
          env: [{ name: 'AGENTS_POD_UID', value: 'provider-value' }],
        },
      },
      { summary: 'Run summary' },
      null,
      'agents',
      standardImage,
      'job',
      {
        vcs: {
          ok: true,
          skip: false,
          mode: 'read-only',
          requiredSecrets: [],
          context: { repository: testCase.repository ?? 'proompteng/lab', cloneBaseUrl: 'https://github.com' },
        },
      },
    )

    const podSpec = readJobPodSpec(kube.apply.mock.calls.find(([resource]) => resource.kind === 'Job')?.[0])
    const volumes = podSpec.volumes as { name: string; emptyDir?: { medium?: string; sizeLimit?: string } }[]
    const [container] = podSpec.containers as {
      volumeMounts: { name: string; mountPath: string }[]
      env: { name: string; value?: string }[]
    }[]
    const scratchAt = (path: string) => {
      const mount = container.volumeMounts.find((entry) => entry.mountPath === path)
      return volumes.find((volume) => volume.name === mount?.name)?.emptyDir
    }
    const medium = testCase.disk ? {} : { medium: 'Memory' }
    expect(scratchAt('/workspace')).toEqual({ ...medium, sizeLimit: testCase.gpu && testCase.disk ? '24Gi' : '16Gi' })
    expect(scratchAt('/opt/bun/install/cache')).toEqual({ ...medium, sizeLimit: '8Gi' })
    expect(scratchAt('/tmp')).toEqual({ medium: 'Memory', sizeLimit: '6Gi' })
    const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]))
    expect(env.AGENT_RUN_NAME).toBe('lab-run')
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(endpoint)
    expect(container.env.filter(({ name }) => name.startsWith('AGENTS_POD_'))).toEqual([
      { name: 'AGENTS_POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
      { name: 'AGENTS_POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
      { name: 'AGENTS_POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
    ])
    expect(container.env.findIndex(({ name }) => name === 'OTEL_RESOURCE_ATTRIBUTES')).toBeGreaterThan(
      container.env.findIndex(({ name }) => name === 'AGENTS_POD_UID'),
    )
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe(
      'k8s.namespace.name=$(AGENTS_POD_NAMESPACE),k8s.pod.name=$(AGENTS_POD_NAME),k8s.pod.uid=$(AGENTS_POD_UID)',
    )
    expect(env.AGENTS_RUNNER_DISK_SCRATCH).toBe(testCase.disk ? '/workspace,/opt/bun/install/cache' : undefined)
    if (testCase.disk) {
      expect(env.AGENTS_RUNNER_DISK_LIMIT_BYTES).toBe(String((testCase.storageLimit ? 16 : 48) * 1024 ** 3))
    }
    const packageMedium = testCase.packages === 'memory' ? { medium: 'Memory' } : {}
    expect(scratchAt('/var/cache/agents-runner')).toEqual(
      testCase.packages ? { ...packageMedium, sizeLimit: '8Gi' } : undefined,
    )
    for (const [name, dir] of Object.entries({
      UV_CACHE_DIR: 'uv',
      PIP_CACHE_DIR: 'pip',
      HF_HOME: 'hf',
      BAYN_RESEARCH_CACHE_DIR: 'bayn',
    })) {
      expect(container.env.find((entry) => entry.name === name)?.value).toBe(
        testCase.packages ? `/var/cache/agents-runner/${dir}` : undefined,
      )
    }
    expect(container.env.find((entry) => entry.name === 'BAYN_RESEARCH_SHARED_CACHE_DIR')?.value).toBe(
      testCase.hostPath ? '/var/cache/agents-shared/bayn' : undefined,
    )
  })

  it('builds run spec with rendered event payload and optional vcs/system prompt', () => {
    const runSpec = buildRunSpec(
      {
        metadata: { name: 'run-1', uid: 'uid-1', namespace: 'agents' },
        spec: { goal: { objective: 'Complete the rollout', tokenBudget: 5000 } },
      },
      { metadata: { name: 'agent-a' }, spec: {} },
      { source: { provider: 'github' }, summary: 'Fix issue' },
      { repository: 'owner/repo', issueNumber: '42' },
      null,
      [{ name: 'artifact.log' }],
      'provider-a',
      { repository: 'owner/repo' },
      'system prompt',
    )

    expect(runSpec.provider).toBe('provider-a')
    expect(runSpec.agentRun).toEqual({ name: 'run-1', uid: 'uid-1', namespace: 'agents' })
    expect(runSpec.parameters).toEqual({ repository: 'owner/repo', issueNumber: '42' })
    expect(runSpec.goal).toEqual({ objective: 'Complete the rollout', tokenBudget: 5000 })
    expect(runSpec.artifacts).toEqual([{ name: 'artifact.log' }])
    expect(runSpec.vcs).toEqual({ repository: 'owner/repo' })
    expect(runSpec.systemPrompt).toBe('system prompt')
  })

  it('exposes parameters in template context under both parameters and inputs', () => {
    const context = buildRunSpecContext(
      { metadata: { name: 'run-1', uid: 'uid-1', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent-a' }, spec: {} },
      { source: { provider: 'github' }, summary: 'Run summary' },
      { stage: 'plan', task: 'validation' },
      { spec: { type: 'postgres' }, connection: {} },
      null,
    )

    expect(context.parameters).toEqual({ stage: 'plan', task: 'validation' })
    expect(context.inputs).toEqual({ stage: 'plan', task: 'validation' })
  })

  it('emits provider output artifact declarations into codex app-server runner specs', async () => {
    const { kube, applied } = captureJobManifests()

    await submitJobRun(
      kube as never,
      { metadata: { name: 'run-1', uid: 'run-uid-1', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent-a' }, spec: {} },
      {
        metadata: { name: 'codex' },
        spec: {
          adapter: {
            type: 'codex-app-server',
            codex: {
              secretEnv: [
                {
                  name: 'CODEX_GRAF_BEARER_TOKEN',
                  secretName: 'graf-api',
                  key: 'bearer-tokens',
                  optional: true,
                },
              ],
            },
          },
          outputArtifacts: [
            {
              name: 'codex-artifact',
              path: '/workspace/{{ inputs.stage }}/artifact.json',
              key: 'codex-research/{{ agentRun.name }}/codex-artifact.json',
            },
          ],
        },
      },
      { metadata: { name: 'impl-a' }, source: { provider: 'github' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-codex-runner:tag',
      'job',
      { parameters: { stage: 'research' } },
    )

    const specConfigMap = applied.find(
      (resource) =>
        resource.kind === 'ConfigMap' &&
        typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
    )
    const data = specConfigMap?.data as Record<string, string> | undefined
    const runSpec = JSON.parse(data?.['run.json'] ?? '{}') as Record<string, unknown>
    const runnerSpec = JSON.parse(data?.['agent-runner.json'] ?? '{}') as Record<string, unknown>
    const job = applied.find((resource) => resource.kind === 'Job')
    const [agentRunnerContainer] = readJobPodSpec(job).containers as Record<string, unknown>[]
    const agentRunnerEnv = (agentRunnerContainer.env ?? []) as Record<string, unknown>[]

    expect(agentRunnerEnv).toContainEqual({ name: 'AGENT_RUN_UID', value: 'run-uid-1' })
    expect(applied.some((item) => (item.metadata as Record<string, unknown>)?.name === 'run-1-job-telemetry')).toBe(
      false,
    )

    expect(runnerSpec).toMatchObject({
      schemaVersion: 'agents.proompteng.ai/runner/v1',
      provider: 'codex',
      inputs: { stage: 'research' },
      adapter: {
        type: 'codex-app-server',
        codex: {
          model: 'gpt-6.3-astra',
          effort: 'high',
          sandbox: 'danger-full-access',
          approval: 'never',
          threadConfig: { mcp_servers: {}, web_search: 'live' },
          prompt: 'Run summary',
        },
      },
      providerSpec: {
        outputArtifacts: [
          {
            name: 'codex-artifact',
            path: '/workspace/{{ inputs.stage }}/artifact.json',
            key: 'codex-research/{{ agentRun.name }}/codex-artifact.json',
          },
        ],
      },
    })
    expect(runSpec.artifacts).toEqual([
      {
        name: 'codex-artifact',
        path: '/workspace/research/artifact.json',
        key: 'codex-research/run-1/codex-artifact.json',
      },
    ])
    expect(agentRunnerEnv).toContainEqual({
      name: 'CODEX_GRAF_BEARER_TOKEN',
      valueFrom: {
        secretKeyRef: {
          name: 'graf-api',
          key: 'bearer-tokens',
          optional: true,
        },
      },
    })
    expect(agentRunnerContainer.terminationMessagePath).toBe('/workspace/.agent/status.json')
    expect(agentRunnerContainer.terminationMessagePolicy).toBe('File')
  })

  it.each([
    {
      name: 'standard runner',
      sizeLimits: { '/workspace': '16Gi', '/tmp': '6Gi', '/opt/bun/install/cache': '8Gi', '/root/.codex': '1Gi' },
    },
    {
      name: 'standard runner with a smaller workload memory limit',
      memoryLimit: '1.5Gi',
      sizeLimits: { '/workspace': '1.5Gi', '/tmp': '1.5Gi', '/opt/bun/install/cache': '1.5Gi', '/root/.codex': '1Gi' },
    },
    {
      name: 'standard runner with a sub-GiB workload memory limit',
      memoryLimit: '500M',
      sizeLimits: { '/workspace': '500M', '/tmp': '500M', '/opt/bun/install/cache': '500M', '/root/.codex': '500M' },
    },
    {
      name: 'declared workspace and Bun install mounts',
      persistentWorkspace: true,
      sizeLimits: { '/tmp': '6Gi', '/root/.codex': '1Gi' },
    },
    { name: 'custom runner image', customImage: true, sizeLimits: {} },
  ])('bounds the generated tmpfs volumes for $name', async (testCase) => {
    const { customImage, persistentWorkspace, memoryLimit, sizeLimits } = testCase
    const standardImage = 'registry.example/agents-codex-runner:standard'
    vi.stubEnv('AGENTS_AGENT_RUNNER_IMAGE', standardImage)
    vi.stubEnv('AGENTS_AGENT_RUNNER_RESOURCES', JSON.stringify({ limits: { memory: '32Gi' } }))
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_NAME', 'codex-auth')
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_MOUNT_PATH', '/root/.codex')
    const { kube } = captureJobManifests()
    const workload: Record<string, unknown> = {}
    if (memoryLimit) workload.resources = { limits: { memory: memoryLimit } }
    if (persistentWorkspace) {
      workload.volumes = [
        { type: 'pvc', name: 'worktree', claimName: 'worktree-pvc', mountPath: '/workspace' },
        { type: 'pvc', name: 'bun-install', claimName: 'bun-install-pvc', mountPath: '/opt/bun/install' },
      ]
    }

    await submitJobRun(
      kube as never,
      { metadata: { name: 'run-1', namespace: 'agents' }, spec: { workload } },
      { metadata: { name: 'agent-a' }, spec: {} },
      { metadata: { name: 'codex' }, spec: {} },
      { summary: 'Run summary' },
      null,
      'agents',
      customImage ? 'registry.example/custom-runner:tag' : standardImage,
      'job',
    )

    const podSpec = readJobPodSpec(kube.apply.mock.calls.find(([resource]) => resource.kind === 'Job')?.[0])
    const volumes = podSpec.volumes as { name: string; emptyDir?: { medium?: string; sizeLimit?: string } }[]
    const [container] = podSpec.containers as {
      volumeMounts: { name: string; mountPath: string }[]
      resources: { limits: { memory: string } }
    }[]
    const memoryLimits = new Map(
      volumes
        .filter((volume) => volume.emptyDir?.medium === 'Memory')
        .map((volume) => [volume.name, volume.emptyDir?.sizeLimit]),
    )
    expect(container.resources.limits.memory).toBe(memoryLimit ?? '32Gi')
    expect(
      Object.fromEntries(
        container.volumeMounts
          .filter((mount) => memoryLimits.has(mount.name))
          .map((mount) => [mount.mountPath, memoryLimits.get(mount.name)]),
      ),
    ).toStrictEqual(sizeLimits)
    if (persistentWorkspace) {
      expect(container.volumeMounts.filter((mount) => mount.mountPath === '/workspace')).toEqual([
        { name: 'worktree', mountPath: '/workspace', readOnly: false },
      ])
    }
  })

  it('preserves the image-baked Codex home when no auth secret is configured', async () => {
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_NAME', undefined)
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_KEY', undefined)
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_MOUNT_PATH', undefined)
    const { kube, applied } = captureJobManifests()

    await submitJobRun(
      kube as never,
      { metadata: { name: 'run-1', uid: 'run-uid-1', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent-a' }, spec: {} },
      {
        metadata: { name: 'codex' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          adapter: { type: 'codex-app-server', codex: { prompt: 'demo prompt' } },
        },
      },
      { metadata: { name: 'impl-a' }, source: { provider: 'github' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-codex-runner:tag',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    const podSpec = readJobPodSpec(job)
    const containers = (podSpec.containers as Record<string, unknown>[] | undefined) ?? []
    const container = containers[0] ?? {}
    const env = (container.env as Record<string, unknown>[] | undefined) ?? []
    const volumes = (podSpec.volumes as Record<string, unknown>[] | undefined) ?? []
    const volumeMounts = (container.volumeMounts as Record<string, unknown>[] | undefined) ?? []

    expect(env).toContainEqual({ name: 'CODEX_HOME', value: '/root/.codex' })
    expect(env.find((entry) => entry.name === 'CODEX_AUTH')).toBeUndefined()
    expect(volumes.find((volume) => volume.name === 'run-1-codex-home')).toBeUndefined()
    expect(volumeMounts.find((mount) => mount.mountPath === '/root/.codex')).toBeUndefined()
  })

  it('does not add a duplicate default Codex home mount when workload already mounts it', async () => {
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_NAME', undefined)
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_KEY', undefined)
    vi.stubEnv('AGENTS_CONTROLLER_AUTH_SECRET_MOUNT_PATH', undefined)
    const { kube, applied } = captureJobManifests()

    await submitJobRun(
      kube as never,
      {
        metadata: { name: 'run-1', uid: 'run-uid-1', namespace: 'agents' },
        spec: {
          workload: {
            volumes: [
              {
                type: 'emptyDir',
                name: 'custom-codex-home',
                mountPath: '/root/.codex',
              },
            ],
          },
        },
      },
      { metadata: { name: 'agent-a' }, spec: {} },
      {
        metadata: { name: 'codex' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          adapter: { type: 'codex-app-server', codex: { prompt: 'demo prompt' } },
        },
      },
      { metadata: { name: 'impl-a' }, source: { provider: 'github' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-codex-runner:tag',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    const podSpec = readJobPodSpec(job)
    const containers = (podSpec.containers as Record<string, unknown>[] | undefined) ?? []
    const container = containers[0] ?? {}
    const env = (container.env as Record<string, unknown>[] | undefined) ?? []
    const volumeMounts = (container.volumeMounts as Record<string, unknown>[] | undefined) ?? []

    expect(env).toContainEqual({ name: 'CODEX_HOME', value: '/root/.codex' })
    expect(volumeMounts.filter((mount) => mount.mountPath === '/root/.codex')).toEqual([
      { name: 'custom-codex-home', mountPath: '/root/.codex', readOnly: false },
    ])
  })

  it('returns an existing deterministic job for the same AgentRun', async () => {
    const applied: Record<string, unknown>[] = []
    const existingJob = {
      metadata: {
        name: 'run-1-step-1-attempt-1',
        namespace: 'agents',
        uid: 'job-uid-1',
        labels: { 'agents.proompteng.ai/agent-run': 'run-1', 'agents.proompteng.ai/run-uid': 'run-uid-1' },
      },
    }
    const kube = {
      get: vi.fn(async (resource: string) => (resource === 'job' ? existingJob : null)),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        applied.push(resource)
        return resource
      }),
    }

    const runtimeRef = await submitJobRun(
      kube as never,
      { metadata: { name: 'run-1', uid: 'run-uid-1', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent-a' }, spec: {} },
      {
        metadata: { name: 'provider-a' },
        spec: {
          inputFiles: [{ path: '/workspace/input.txt', content: 'restored input' }],
        },
      },
      { metadata: { name: 'impl-a' }, source: { provider: 'github' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-runner:tag',
      'workflow',
      { nameSuffix: 'step-1-attempt-1' },
    )

    expect(runtimeRef).toEqual({
      type: 'workflow',
      name: 'run-1-step-1-attempt-1',
      namespace: 'agents',
      uid: 'job-uid-1',
    })
    expect(applied.filter((resource) => resource.kind === 'ConfigMap')).toHaveLength(2)
    expect(
      applied.find(
        (resource) =>
          resource.kind === 'ConfigMap' &&
          Boolean((resource.data as Record<string, unknown> | undefined)?.['agent-runner.json']),
      ),
    ).toBeTruthy()
    expect(applied).not.toContainEqual(expect.objectContaining({ kind: 'Job' }))
  })

  it.each([
    'Job.batch "run-1-step-1-attempt-1" is invalid: spec.template: field is immutable',
    'connection closed before the create response arrived',
  ])('recovers the deterministic Job after an apply error: %s', async (message) => {
    const existingJob = {
      metadata: {
        name: 'run-1-step-1-attempt-1',
        namespace: 'agents',
        uid: 'job-uid-1',
        labels: { 'agents.proompteng.ai/agent-run': 'run-1', 'agents.proompteng.ai/run-uid': 'run-uid-1' },
      },
    }
    let jobLookupCount = 0
    const kube = {
      get: vi.fn(async (resource: string) => {
        if (resource !== 'job') return null
        jobLookupCount += 1
        return jobLookupCount === 1 ? null : existingJob
      }),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        if (resource.kind === 'Job') {
          throw new Error(message)
        }
        return resource
      }),
    }

    const runtimeRef = await submitJobRun(
      kube as never,
      { metadata: { name: 'run-1', uid: 'run-uid-1', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agent-a' }, spec: {} },
      { metadata: { name: 'provider-a' }, spec: {} },
      { metadata: { name: 'impl-a' }, source: { provider: 'github' }, summary: 'Run summary' },
      null,
      'agents',
      'registry.example/agents-runner:tag',
      'workflow',
      { nameSuffix: 'step-1-attempt-1' },
    )

    expect(runtimeRef).toEqual({
      type: 'workflow',
      name: 'run-1-step-1-attempt-1',
      namespace: 'agents',
      uid: 'job-uid-1',
    })
    expect(kube.apply).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ConfigMap' }))
    expect(kube.apply).toHaveBeenCalledWith(expect.objectContaining({ kind: 'Job' }))
  })

  it('detects missing ConfigMaps mounted by an existing job', async () => {
    const job = {
      spec: {
        template: {
          spec: {
            volumes: [
              { name: 'run-spec', configMap: { name: 'run-1-spec' } },
              { name: 'run-inputs', configMap: { name: 'run-1-inputs' } },
              { name: 'workspace', emptyDir: {} },
            ],
          },
        },
      },
    }
    const kube = {
      get: vi.fn(async (_resource: string, name: string) => (name === 'run-1-spec' ? { metadata: { name } } : null)),
    }

    expect(getMountedConfigMapNames(job)).toEqual(['run-1-inputs', 'run-1-spec'])
    await expect(verifyJobConfigMaps(kube as never, job, 'agents')).resolves.toEqual({
      ok: false,
      names: ['run-1-inputs', 'run-1-spec'],
      missing: ['run-1-inputs'],
    })
  })

  const submitCodex = (kube: ReturnType<typeof captureJobManifests>['kube'], parameters: Record<string, string>) =>
    submitJobRun(
      kube as never,
      { metadata: { name: 'codex-effort', uid: 'run-uid', namespace: 'agents' }, spec: { parameters } },
      { metadata: { name: 'codex-agent' } },
      productionCodexProvider(),
      { text: 'Run task' },
      null,
      'agents',
      'registry.example/agents-codex-runner:standard',
      'job',
    )

  it.each([
    [{}, 'persistent'],
    [{ effort: 'max' }, 'max'],
    [{ reasoningEffort: 'ultra' }, 'ultra'],
    [{ reasoningEffort: 'low', effort: 'high' }, 'low'],
  ] as const)('resolves Codex effort for parameters %j', async (parameters, expected) => {
    const { kube, applied } = captureJobManifests()
    await submitCodex(kube, parameters)
    const data = Object.assign({}, ...applied.filter(({ kind }) => kind === 'ConfigMap').map(({ data }) => data))
    expect(JSON.parse(data['agent-runner.json']!)).toMatchObject({
      provider: 'codex',
      adapter: { type: 'codex-app-server', codex: { model: 'gpt-6.3-astra', effort: expected } },
    })
    expect(data['input-0']).toContain('model_reasoning_effort = "persistent"')
  })

  it.each([
    [{ effort: 'minimal' }, 'effort'],
    [{ reasoningEffort: '', effort: 'high' }, 'reasoningEffort'],
  ] as const)('rejects invalid Codex effort %j before submitting a job', async (parameters, key) => {
    const { kube, applied } = captureJobManifests()
    await expect(submitCodex(kube, parameters)).rejects.toThrow(`parameters.${key} must be one of:`)
    expect(applied).toHaveLength(0)
  })

  it('reuses the explicit memory token in the production Codex provider', async () => {
    vi.stubEnv('AGENTS_MEMORY_MCP_URL', 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080/mcp')
    const { kube, applied } = captureJobManifests()
    const provider = productionCodexProvider()
    await submitJobRun(
      kube as never,
      { metadata: { name: 'codex-memory', uid: 'memory-uid', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'codex-agent' }, spec: {} },
      provider,
      { text: 'Check new verified lessons' },
      null,
      'agents',
      'registry.example/agents-codex-runner:standard',
      'job',
    )
    const pod = readJobPodSpec(applied.find(({ kind }) => kind === 'Job'))
    expect(pod.serviceAccountName).toBe('codex-auto-ontology-runner')
    expect(pod.automountServiceAccountToken).toBe(true)
    const [container] = pod.containers as { volumeMounts: { name: string; mountPath: string }[] }[]
    expect(
      container?.volumeMounts.filter(({ mountPath }) => mountPath === '/var/run/secrets/agents-memory-mcp'),
    ).toHaveLength(1)
    const projectedTokens = (
      pod.volumes as { projected?: { sources: { serviceAccountToken?: { audience: string } }[] } }[]
    ).flatMap(
      ({ projected }) =>
        projected?.sources.flatMap(({ serviceAccountToken }) => serviceAccountToken?.audience ?? []) ?? [],
    )
    expect(projectedTokens).toEqual([
      'agents.proompteng.ai/auto-ontology-mcp',
      'agents.proompteng.ai/colab-mcp',
      'agents.proompteng.ai/memory-mcp',
    ])
    const config = applied.find(({ kind, data }) => kind === 'ConfigMap' && 'agent-runner.json' in (data as object))
    const data = config?.data as Record<string, string> | undefined
    const runner = JSON.parse(data?.['agent-runner.json'] ?? '{}')
    expect(Object.keys(runner.adapter.codex.threadConfig.mcp_servers).sort()).toEqual([
      'agents_memory',
      'auto_ontology',
      'colab',
    ])
  })

  it('renders the private Ultra session, triage Kubernetes token opt-in, and scoped MCP tokens without Google ADC credentials', async () => {
    vi.stubEnv('AGENTS_MEMORY_MCP_URL', 'http://agents-memory-mcp-gateway.agents.svc.cluster.local:8080/mcp')
    const namespace = 'agents'
    vi.stubEnv('AGENTS_MEMORY_MCP_NAMESPACES', namespace)
    const { kube, applied } = captureJobManifests()
    const manifests = readFileSync(
      new URL('../../../../../argocd/applications/agents/agy-ultra-agent.yaml', import.meta.url),
      'utf8',
    )
    const provider = parseAllDocuments(manifests)
      .map((document) => document.toJS())
      .find(({ kind }) => kind === 'AgentProvider')
    await submitJobRun(
      kube as never,
      { metadata: { name: 'personal-agy', uid: 'run-uid', namespace }, spec: {} },
      { metadata: { name: 'agy-ultra' }, spec: {} },
      provider,
      { text: 'Reply OK' },
      null,
      namespace,
      'registry.example/agents-codex-runner:standard',
      'job',
    )
    const job = applied.find(({ kind }) => kind === 'Job')
    expect(
      (job?.metadata as { annotations?: Record<string, string> } | undefined)?.annotations?.[
        PROVIDER_AUTH_RECEIPT_ANNOTATION
      ],
    ).toBeUndefined()
    const pod = readJobPodSpec(job)
    const [runner] = pod.containers as {
      volumeMounts: { name: string; mountPath: string }[]
      env: { name: string }[]
    }[]
    const mounts = runner?.volumeMounts ?? []
    expect(pod.serviceAccountName).toBe('agy-ultra')
    expect(pod.automountServiceAccountToken).toBe(true)
    expect(pod.volumes).toContainEqual({
      name: 'agy-session',
      persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true },
    })
    expect(mounts).toContainEqual({
      name: 'agy-session',
      mountPath: '/var/run/agy-ultra-session',
      readOnly: true,
    })
    const homeMounts = mounts.filter(({ mountPath }) => mountPath === '/root/.gemini')
    expect(homeMounts).toHaveLength(1)
    expect(pod.volumes).toContainEqual({ name: homeMounts[0]?.name, emptyDir: {} })
    const volumes = pod.volumes as { projected?: { sources: { serviceAccountToken?: { audience?: string } }[] } }[]
    expect(
      volumes
        .flatMap(({ projected }) => projected?.sources ?? [])
        .map(({ serviceAccountToken }) => serviceAccountToken?.audience)
        .sort(),
    ).toEqual([
      'agents.proompteng.ai/auto-ontology-mcp',
      'agents.proompteng.ai/colab-mcp',
      'agents.proompteng.ai/memory-mcp',
    ])
    const runSpec = applied.find(({ kind, data }) => kind === 'ConfigMap' && 'agent-runner.json' in (data as object))
    const spec = JSON.parse((runSpec?.data as Record<string, string> | undefined)?.['agent-runner.json'] ?? '{}')
    expect(spec.adapter).toMatchObject({
      type: 'agy-cli',
      agy: {
        model: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        settings: {
          orchestrator: {
            planner: 'Gemini 4 Neon (XHigh)',
          },
        },
        adcAuth: false,
        cwd: '/workspace/lab',
        prompt: expect.stringMatching(/Task:\nReply OK$/),
      },
    })
    expect(spec.adapter.agy).not.toHaveProperty('quotaProject')
    expect(JSON.stringify(pod)).not.toMatch(
      /google-adc-auth|colab-mcp-adc|codex-auth|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT/,
    )
    expect(runner?.env).toContainEqual({ name: 'AGENT_RUN_NAMESPACE', value: namespace })
    expect(runner?.env).toContainEqual({ name: 'AGENT_RUN_UID', value: 'run-uid' })
    expect(mounts).toContainEqual(expect.objectContaining({ mountPath: '/root/.gemini/config/mcp_config.json' }))
    for (const name of ['auto-ontology', 'colab']) {
      expect(mounts).toContainEqual(
        expect.objectContaining({ mountPath: '/var/run/secrets/agents-' + name + '-mcp', readOnly: true }),
      )
    }
    const inputs = applied.find(
      ({ kind, metadata }) => kind === 'ConfigMap' && (metadata as { name?: string }).name === 'personal-agy-inputs',
    )
    const config = JSON.parse((inputs?.data as Record<string, string> | undefined)?.['input-0'] ?? '{}')
    expect(Object.keys(config.mcpServers).sort()).toEqual(['agents_memory', 'auto_ontology', 'colab'])
  })

  it('fails closed before creating ConfigMaps or Jobs when Ofz denies or cannot verify Ultra launch recheck', async () => {
    const namespace = 'agents'
    const manifests = readFileSync(
      new URL('../../../../../argocd/applications/agents/agy-ultra-agent.yaml', import.meta.url),
      'utf8',
    )
    const baseProvider = parseAllDocuments(manifests)
      .map((document) => document.toJS())
      .find(({ kind }) => kind === 'AgentProvider')
    const provider = {
      ...baseProvider,
      spec: {
        ...baseProvider.spec,
        authorization: {
          mode: 'ofz',
          resourceId: 'agents/agy-ultra',
          account: 'personal-google-ai',
          allowSwarmDelegation: true,
          requireJobRuntime: true,
          protectedVolumes: ['agy-ultra-shared-session'],
        },
      },
    }

    const denied = captureJobManifests()
    setProviderAuthorizerForTest({
      authorize: vi.fn(async () => ({
        allowed: false,
        auditReceiptId: 'audit-denied-1',
        revision: '1',
        recoveryGeneration: 1,
        grantId: '',
        leaseId: '',
        issuerHumanId: '',
        expiresAtUnixMs: 0,
        reason: 'grant revoked before launch',
      })),
      revoke: vi.fn(),
    })
    try {
      await expect(
        submitJobRun(
          denied.kube as never,
          { metadata: { name: 'revoked-ultra', uid: 'run-revoked', namespace }, spec: {} },
          { metadata: { name: 'agy-ultra' }, spec: {} },
          provider,
          { text: 'Reply OK' },
          null,
          namespace,
          'registry.example/agents-codex-runner:standard',
          'job',
        ),
      ).rejects.toThrow(ProviderAuthorizationError)
      expect(denied.applied).toHaveLength(0)

      const unavailable = captureJobManifests()
      setProviderAuthorizerForTest({
        authorize: vi.fn(async () => {
          throw new ProviderAuthorizationError(503, 'Ofz unavailable', 'ProviderAuthUnavailable')
        }),
        revoke: vi.fn(),
      })
      await expect(
        submitJobRun(
          unavailable.kube as never,
          { metadata: { name: 'outage-ultra', uid: 'run-outage', namespace }, spec: {} },
          { metadata: { name: 'agy-ultra' }, spec: {} },
          provider,
          { text: 'Reply OK' },
          null,
          namespace,
          'registry.example/agents-codex-runner:standard',
          'job',
        ),
      ).rejects.toThrow(ProviderAuthorizationError)
      expect(unavailable.applied).toHaveLength(0)
    } finally {
      setProviderAuthorizerForTest(null)
    }
  })

  it('rejects attempts to mount the gateway ADC as a runner workload volume or environment', async () => {
    const kube = { get: vi.fn(), apply: vi.fn() }
    for (const spec of [
      { secrets: ['colab-mcp-adc'] },
      { workload: { volumes: [{ type: 'secret', name: 'adc', secretName: 'colab-mcp-adc', mountPath: '/adc' }] } },
    ]) {
      await expect(
        submitJobRun(
          kube as never,
          { metadata: { name: 'run', uid: 'run-uid' }, spec },
          { metadata: { name: 'codex-agent' }, spec: {} },
          { metadata: { name: 'codex' }, spec: {} },
          { text: 'Test' },
          null,
          'agents',
          'runner:test',
          'job',
        ),
      ).rejects.toThrow('secrets blocked by controller policy: colab-mcp-adc')
    }
    expect(kube.apply).not.toHaveBeenCalled()
  })

  it('annotates submitted Jobs with the AgentRun acceptance specHash', async () => {
    const { kube, applied } = captureJobManifests()
    const agentRun = {
      metadata: { name: 'hash-run', uid: 'hash-uid-1', namespace: 'agents' },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job' },
        implementation: { inline: { text: 'Capture acceptance hash' } },
        secrets: ['secret-1'],
      },
    }
    const expectedHash = hashAgentRunImmutableSpec(agentRun)

    await submitJobRun(
      kube as never,
      agentRun,
      { metadata: { name: 'codex-agent' }, spec: {} },
      { metadata: { name: 'codex' }, spec: {} },
      { text: 'Capture acceptance hash' },
      null,
      'agents',
      'registry.example/runner:latest',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    expect(job).toBeDefined()
    expect((job?.metadata as { annotations?: Record<string, string> } | undefined)?.annotations).toMatchObject({
      [AGENT_RUN_SPEC_HASH_ANNOTATION]: expectedHash,
    })
    expect(getJobAcceptanceSpecHash(job ?? {})).toBe(expectedHash)
  })

  it('sets nvidia runtimeClassName and GPU toleration when nvidia.com/gpu is requested', async () => {
    const { kube, applied } = captureJobManifests()
    const agentRun = {
      metadata: { name: 'gpu-run', uid: 'gpu-uid-1', namespace: 'agents' },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: {
          type: 'job',
          config: {
            nodeSelector: { 'kubernetes.io/hostname': 'turin' },
          },
        },
        workload: {
          resources: {
            requests: { 'nvidia.com/gpu': '1', memory: '16Gi' },
            limits: { 'nvidia.com/gpu': '1', memory: '64Gi' },
          },
        },
        implementation: { inline: { text: 'Run Blackwell GPU alpha research' } },
      },
    }

    await submitJobRun(
      kube as never,
      agentRun,
      { metadata: { name: 'codex-agent' }, spec: {} },
      { metadata: { name: 'codex' }, spec: {} },
      { text: 'Run Blackwell GPU alpha research' },
      null,
      'agents',
      'registry.example/runner:latest',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    const podSpec = (job?.spec as { template?: { spec?: Record<string, unknown> } } | undefined)?.template?.spec
    expect(podSpec?.runtimeClassName).toBe('nvidia')
    expect(podSpec?.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'turin' })
    expect(podSpec?.tolerations).toEqual(
      expect.arrayContaining([{ effect: 'NoSchedule', key: 'nvidia.com/gpu', operator: 'Exists' }]),
    )
    const containers = podSpec?.containers as Array<{
      env?: Array<{ name: string; value?: string }>
      resources?: Record<string, Record<string, string>>
    }>
    expect(containers[0]?.resources?.limits?.['nvidia.com/gpu']).toBe('1')
    expect(containers[0]?.resources?.requests?.['nvidia.com/gpu']).toBe('1')
    expect(containers[0]?.env).toEqual(expect.arrayContaining([{ name: 'LD_LIBRARY_PATH', value: '/usr/local/lib' }]))
  })

  it('preserves existing LD_LIBRARY_PATH entries when appending the NVIDIA host library dir', async () => {
    const { kube, applied } = captureJobManifests()
    const agentRun = {
      metadata: { name: 'gpu-run-custom-ld', uid: 'gpu-uid-2', namespace: 'agents' },
      spec: {
        agentRef: { name: 'google-agent' },
        runtime: { type: 'job' },
        workload: {
          resources: {
            requests: { 'nvidia.com/gpu': '1' },
            limits: { 'nvidia.com/gpu': '1' },
          },
        },
        implementation: { inline: { text: 'Run Blackwell GPU study' } },
      },
    }

    await submitJobRun(
      kube as never,
      agentRun,
      { metadata: { name: 'google-agent' }, spec: {} },
      { metadata: { name: 'google' }, spec: { envTemplate: { LD_LIBRARY_PATH: '/opt/custom/lib' } } },
      { text: 'Run Blackwell GPU study' },
      null,
      'agents',
      'registry.example/runner:latest',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    const podSpec = (job?.spec as { template?: { spec?: Record<string, unknown> } } | undefined)?.template?.spec
    const containers = podSpec?.containers as Array<{ env?: Array<{ name: string; value?: string }> }>
    const ldEntries = (containers[0]?.env ?? []).filter((entry) => entry.name === 'LD_LIBRARY_PATH')
    expect(ldEntries).toEqual([{ name: 'LD_LIBRARY_PATH', value: '/opt/custom/lib:/usr/local/lib' }])
  })

  it('does not duplicate /usr/local/lib when already present in LD_LIBRARY_PATH', async () => {
    const { kube, applied } = captureJobManifests()
    const agentRun = {
      metadata: { name: 'gpu-run-existing-ld', uid: 'gpu-uid-3', namespace: 'agents' },
      spec: {
        agentRef: { name: 'google-agent' },
        runtime: { type: 'job' },
        workload: {
          resources: {
            requests: { 'nvidia.com/gpu': '1' },
            limits: { 'nvidia.com/gpu': '1' },
          },
        },
        implementation: { inline: { text: 'Run Blackwell GPU study' } },
      },
    }

    await submitJobRun(
      kube as never,
      agentRun,
      { metadata: { name: 'google-agent' }, spec: {} },
      { metadata: { name: 'google' }, spec: { envTemplate: { LD_LIBRARY_PATH: '/usr/local/lib:/opt/cuda' } } },
      { text: 'Run Blackwell GPU study' },
      null,
      'agents',
      'registry.example/runner:latest',
      'job',
    )

    const job = applied.find((resource) => resource.kind === 'Job')
    const podSpec = (job?.spec as { template?: { spec?: Record<string, unknown> } } | undefined)?.template?.spec
    const containers = podSpec?.containers as Array<{ env?: Array<{ name: string; value?: string }> }>
    const ldEntries = (containers[0]?.env ?? []).filter((entry) => entry.name === 'LD_LIBRARY_PATH')
    expect(ldEntries).toEqual([{ name: 'LD_LIBRARY_PATH', value: '/usr/local/lib:/opt/cuda' }])
  })

  it('does not set nvidia runtimeClassName when nvidia.com/gpu is absent or zero', async () => {
    for (const gpuValue of [undefined, '0']) {
      const { kube, applied } = captureJobManifests()
      const agentRun = {
        metadata: { name: `cpu-run-${gpuValue ?? 'none'}`, uid: `cpu-uid-${gpuValue ?? 'none'}`, namespace: 'agents' },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'job' },
          ...(gpuValue ? { workload: { resources: { limits: { 'nvidia.com/gpu': gpuValue } } } } : {}),
          implementation: { inline: { text: 'CPU-only job' } },
        },
      }

      await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'codex-agent' }, spec: {} },
        { metadata: { name: 'codex' }, spec: {} },
        { text: 'CPU-only job' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
      )

      const job = applied.find((resource) => resource.kind === 'Job')
      const podSpec = (job?.spec as { template?: { spec?: Record<string, unknown> } } | undefined)?.template?.spec
      expect(podSpec?.runtimeClassName).toBeUndefined()
      const containers = podSpec?.containers as Array<{ env?: Array<{ name: string; value?: string }> }>
      expect((containers[0]?.env ?? []).some((entry) => entry.name === 'LD_LIBRARY_PATH')).toBe(false)
    }
  })

  it('propagates merged per-run outputArtifacts into explicit exec adapter configs including blank arrays and preserves owning precedence', async () => {
    const { buildTemplateContext, renderOutputArtifacts, resolveAdapter } = await import('../../runner/spec')
    const { resolveRunOutputArtifacts } = await import('./job-runtime')

    // Case 1: explicit blank adapter.exec.outputArtifacts overrides top-level provider outputArtifacts
    // while still propagating per-run outputArtifacts to both adapter.exec and providerSpec.
    {
      const { kube, applied } = captureJobManifests()
      const parameters = {
        outputArtifacts: JSON.stringify([{ name: 'scores', path: '/tmp/handoff/scores.json', key: 'scores.json' }]),
      }
      const agentRun = {
        metadata: { name: 'exec-blank-run', uid: 'uid-blank', namespace: 'agents' },
        spec: { agentRef: { name: 'exec-agent' }, parameters },
      }
      const providerSpec = {
        binary: '/usr/local/bin/agent-runner',
        outputArtifacts: [{ name: 'top-only', path: '/tmp/top.json', key: 'top.json' }],
        adapter: {
          type: 'exec',
          exec: {
            binary: '/bin/sh',
            argsTemplate: ['-c', 'true'],
            outputArtifacts: [],
          },
        },
      }
      await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'exec-agent' }, spec: {} },
        { metadata: { name: 'exec-provider' }, spec: providerSpec },
        { text: 'run exec blank' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
        { parameters },
      )

      const specConfigMap = applied.find(
        (resource) =>
          resource.kind === 'ConfigMap' &&
          typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
      )
      const data = specConfigMap?.data as Record<string, string>
      const runSpec = JSON.parse(data['run.json']) as { artifacts: unknown[] }
      const runnerSpec = JSON.parse(data['agent-runner.json']) as Record<string, unknown>
      const expectedMerged = [
        {
          name: 'scores',
          path: '/tmp/handoff/scores.json',
          key: 'agentruns/agents/exec-blank-run/uid-blank/scores.json',
        },
      ]

      expect(runSpec.artifacts).toEqual(expectedMerged)
      expect(runnerSpec.providerSpec).toEqual({ outputArtifacts: expectedMerged })
      expect((runnerSpec.adapter as { exec?: { outputArtifacts?: unknown[] } }).exec?.outputArtifacts).toEqual(
        expectedMerged,
      )
      const resolved = resolveAdapter(runnerSpec as never)
      expect(resolved.type).toBe('exec')
      if (resolved.type !== 'exec') throw new Error('expected exec adapter')
      expect(
        renderOutputArtifacts(resolved.provider.outputArtifacts, buildTemplateContext(runnerSpec as never)),
      ).toEqual(expectedMerged)
    }

    // Case 2: explicit non-empty adapter.exec.outputArtifacts overrides top-level provider outputArtifacts,
    // preserves explicit keys/templates, and merges per-run overrides/additions consistently with resolveRunOutputArtifacts.
    {
      const { kube, applied } = captureJobManifests()
      const parameters = {
        stage: 'verify',
        explicitKey: 'agentruns/agents/exec-explicit-run/uid-explicit/explicit.json',
        outputArtifacts: JSON.stringify([
          { name: 'shared', path: '/tmp/handoff/shared-override.json', key: 'shared-override.json' },
          { name: 'per-run', path: '/tmp/handoff/per-run.json', key: 'per-run.json' },
        ]),
      }
      const agentRun = {
        metadata: { name: 'exec-explicit-run', uid: 'uid-explicit', namespace: 'agents' },
        spec: { agentRef: { name: 'exec-agent' }, parameters },
      }
      const providerSpec = {
        binary: '/usr/local/bin/agent-runner',
        outputArtifacts: [{ name: 'top-only', path: '/tmp/top.json', key: 'top.json' }],
        adapter: {
          type: 'exec',
          exec: {
            binary: '/bin/sh',
            argsTemplate: ['-c', 'true'],
            outputArtifacts: [
              { name: 'explicit-only', path: '/tmp/{{ inputs.stage }}/explicit.json', key: '{{ inputs.explicitKey }}' },
              { name: 'shared', path: '/tmp/explicit-shared.json', key: 'explicit-shared.json' },
            ],
          },
        },
      }
      await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'exec-agent' }, spec: {} },
        { metadata: { name: 'exec-provider' }, spec: providerSpec },
        { text: 'run exec explicit' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
        { parameters },
      )

      const specConfigMap = applied.find(
        (resource) =>
          resource.kind === 'ConfigMap' &&
          typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
      )
      const data = specConfigMap?.data as Record<string, string>
      const runSpec = JSON.parse(data['run.json']) as { artifacts: unknown[] }
      const runnerSpec = JSON.parse(data['agent-runner.json']) as Record<string, unknown>
      const expectedRendered = [
        {
          name: 'explicit-only',
          path: '/tmp/verify/explicit.json',
          key: 'agentruns/agents/exec-explicit-run/uid-explicit/explicit.json',
        },
        {
          name: 'shared',
          path: '/tmp/handoff/shared-override.json',
          key: 'agentruns/agents/exec-explicit-run/uid-explicit/shared-override.json',
        },
        {
          name: 'per-run',
          path: '/tmp/handoff/per-run.json',
          key: 'agentruns/agents/exec-explicit-run/uid-explicit/per-run.json',
        },
      ]
      const expectedRunnerMerged = [
        {
          name: 'explicit-only',
          path: '/tmp/{{ inputs.stage }}/explicit.json',
          key: '{{ inputs.explicitKey }}',
        },
        expectedRendered[1],
        expectedRendered[2],
      ]

      expect(runSpec.artifacts).toEqual(expectedRendered)
      expect(runnerSpec.providerSpec).toEqual({ outputArtifacts: expectedRunnerMerged })
      expect((runnerSpec.adapter as { exec?: { outputArtifacts?: unknown[] } }).exec?.outputArtifacts).toEqual(
        expectedRunnerMerged,
      )
      const { declaredArtifacts } = resolveRunOutputArtifacts(
        providerSpec,
        buildRunSpecContext(agentRun, { metadata: { name: 'exec-agent' }, spec: {} }, {}, parameters, null, null),
        parameters,
      )
      expect(declaredArtifacts).toEqual(expectedRendered)

      const resolved = resolveAdapter(runnerSpec as never)
      expect(resolved.type).toBe('exec')
      if (resolved.type !== 'exec') throw new Error('expected exec adapter')
      expect(
        renderOutputArtifacts(resolved.provider.outputArtifacts, buildTemplateContext(runnerSpec as never)),
      ).toEqual(expectedRendered)
    }

    // Case 3: default exec adapter (no explicit adapter object) propagates merged declarations consistently.
    {
      const { kube, applied } = captureJobManifests()
      const parameters = {
        outputArtifacts: JSON.stringify([{ name: 'per-run', path: '/tmp/handoff/per-run.json', key: 'per-run.json' }]),
      }
      const agentRun = {
        metadata: { name: 'exec-default-run', uid: 'uid-default', namespace: 'agents' },
        spec: { agentRef: { name: 'exec-agent' }, parameters },
      }
      await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'exec-agent' }, spec: {} },
        {
          metadata: { name: 'exec-default-provider' },
          spec: {
            binary: '/usr/local/bin/custom-exec',
            outputArtifacts: [{ name: 'provider-default', path: '/tmp/default.json', key: 'default.json' }],
          },
        },
        { text: 'run exec default' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
        { parameters },
      )

      const specConfigMap = applied.find(
        (resource) =>
          resource.kind === 'ConfigMap' &&
          typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
      )
      const data = specConfigMap?.data as Record<string, string>
      const runnerSpec = JSON.parse(data['agent-runner.json']) as Record<string, unknown>
      const expected = [
        { name: 'provider-default', path: '/tmp/default.json', key: 'default.json' },
        {
          name: 'per-run',
          path: '/tmp/handoff/per-run.json',
          key: 'agentruns/agents/exec-default-run/uid-default/per-run.json',
        },
      ]
      expect(runnerSpec.providerSpec).toEqual({ outputArtifacts: expected })
      expect((runnerSpec.adapter as { exec?: { outputArtifacts?: unknown[] } }).exec?.outputArtifacts).toEqual(expected)
      const resolved = resolveAdapter(runnerSpec as never)
      expect(resolved.type).toBe('exec')
      if (resolved.type !== 'exec') throw new Error('expected exec adapter')
      expect(resolved.provider.outputArtifacts).toEqual(expected)
    }
  })

  describe('Restate durable execution', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it.each([
      {
        label: 'codex-app-server',
        provider: {
          metadata: { name: 'codex-runner' },
          spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'codex-app-server' } },
        },
      },
      {
        label: 'agy-cli',
        provider: {
          metadata: { name: 'agy-ultra' },
          spec: { binary: '/usr/local/bin/agent-runner', adapter: { type: 'agy-cli' } },
        },
      },
      {
        label: 'exec',
        provider: {
          metadata: { name: 'custom-exec' },
          spec: { binary: '/usr/local/bin/custom-exec', adapter: { type: 'exec' } },
        },
      },
    ])('submits a suspended durable Job with RWOP checkout PVC for $label providers', async ({ provider }) => {
      vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')
      const callOrder: string[] = []
      const createdManifests: Record<string, unknown>[] = []
      const runUid = '11111111-2222-4333-8444-555555555555'
      const expectedClaim = runWorkspaceClaimName(runUid)
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        callOrder.push('restate-dispatch')
        expect(String(input)).toBe(`http://restate.restate.svc.cluster.local:8080/AgentRunExecution/${runUid}/run/send`)
        expect(JSON.parse(String(init?.body))).toEqual({
          namespace: 'agents',
          name: 'durable-run',
          uid: runUid,
        })
        return new Response(JSON.stringify({ invocationId: 'inv_1durabletest', status: 'Accepted' }), { status: 202 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const kube = {
        get: vi.fn(async () => null),
        apply: vi.fn(async (resource: Record<string, unknown>) => resource),
        createManifest: vi.fn(async (manifestText: string) => {
          const parsed = JSON.parse(manifestText) as Record<string, unknown>
          createdManifests.push(parsed)
          if (parsed.kind === 'PersistentVolumeClaim') {
            callOrder.push('pvc-create')
            return {
              ...parsed,
              metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'pvc-uid-1' },
              spec: { ...(parsed.spec as Record<string, unknown>), storageClassName: 'rook-ceph-block' },
              status: { phase: 'Pending' },
            }
          }
          callOrder.push('job-create')
          return {
            ...parsed,
            metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'job-uid-1' },
          }
        }),
      }

      const agentRun = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: 'durable-run', uid: runUid, namespace: 'agents' },
        spec: {
          agentRef: { name: 'demo-agent' },
          runtime: { type: 'job', config: { execution: 'restate' } },
          secrets: ['runner-creds'],
        },
      }

      const ref = await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'demo-agent' }, spec: {} },
        provider,
        { text: 'secret prompt must never cross Restate journal' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
      )

      expect(callOrder).toEqual(['pvc-create', 'restate-dispatch', 'job-create'])
      const expectedDigest = hashAgentRunImmutableSpec(agentRun)
      const expectedOperationId = defaultDurableOperationId(runUid)
      expect(ref).toEqual({
        type: 'job',
        name: 'durable-run-job',
        namespace: 'agents',
        uid: 'job-uid-1',
        restateInvocationId: 'inv_1durabletest',
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 1,
        operationId: expectedOperationId,
        inputDigest: expectedDigest,
      })
      const job = createdManifests.find((entry) => entry.kind === 'Job')
      expect(job).toBeDefined()
      expect((job?.metadata as Record<string, unknown> | undefined)?.labels).toMatchObject({
        [ATTEMPT_GENERATION_LABEL]: '1',
      })
      expect((job?.metadata as Record<string, unknown> | undefined)?.annotations).toMatchObject({
        [WORKSPACE_UID]: 'pvc-uid-1',
        [RESTATE_INVOCATION]: 'inv_1durabletest',
        [ATTEMPT_GENERATION]: '1',
        [OPERATION_ID]: expectedOperationId,
      })
      expect(job?.spec).toMatchObject({
        suspend: true,
        backoffLimit: 0,
        podReplacementPolicy: 'Failed',
      })
      const podSpec = readJobPodSpec(job)
      expect(podSpec.volumes).toEqual(
        expect.arrayContaining([
          { name: DURABLE_CHECKOUT_VOLUME, persistentVolumeClaim: { claimName: expectedClaim } },
        ]),
      )
      const container = (podSpec.containers as Record<string, unknown>[])[0]!
      expect(container.volumeMounts).toEqual(
        expect.arrayContaining([
          {
            name: DURABLE_CHECKOUT_VOLUME,
            mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
            subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
          },
        ]),
      )
      expect(container.env).toEqual(
        expect.arrayContaining([
          { name: 'AGENTS_DURABLE_WORKSPACE', value: DURABLE_CHECKOUT_MOUNT_PATH },
          { name: DURABLE_WORKSPACE_UID_ENV, value: 'pvc-uid-1' },
          { name: DURABLE_ATTEMPT_GENERATION_ENV, value: '1' },
          { name: DURABLE_OPERATION_ID_ENV, value: expectedOperationId },
          { name: DURABLE_INPUT_DIGEST_ENV, value: expectedDigest },
        ]),
      )
    })

    it('recovers an existing durable Job without recreating it and rejects missing durable metadata', async () => {
      vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')
      const runUid = '11111111-2222-4333-8444-555555555555'
      const agentRun = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: 'durable-recover', uid: runUid, namespace: 'agents' },
        spec: {
          agentRef: { name: 'demo-agent' },
          runtime: { type: 'job', config: { execution: 'restate' } },
        },
      }
      const existingJob = {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'durable-recover-job',
          namespace: 'agents',
          uid: 'job-uid-existing',
          labels: {
            'agents.proompteng.ai/agent-run': 'durable-recover',
            'agents.proompteng.ai/run-uid': runUid,
          },
          annotations: {
            [WORKSPACE_UID]: 'pvc-uid-existing',
            [RESTATE_INVOCATION]: 'inv_1existing',
          },
        },
        spec: { suspend: false },
      }
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const kube = {
        get: vi.fn(async (kind: string) => (kind === 'job' ? existingJob : null)),
        apply: vi.fn(async (resource: Record<string, unknown>) => resource),
        createManifest: vi.fn(),
      }

      const ref = await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'demo-agent' }, spec: {} },
        { metadata: { name: 'codex-runner' }, spec: { adapter: { type: 'codex-app-server' } } },
        { text: 'resume' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
      )

      expect(ref).toEqual({
        type: 'job',
        name: 'durable-recover-job',
        namespace: 'agents',
        uid: 'job-uid-existing',
        restateInvocationId: 'inv_1existing',
        workspaceUid: 'pvc-uid-existing',
      })
      expect(kube.createManifest).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()

      const incompleteKube = {
        ...kube,
        get: vi.fn(async (kind: string) =>
          kind === 'job'
            ? {
                ...existingJob,
                metadata: { ...existingJob.metadata, annotations: {} },
              }
            : null,
        ),
      }
      await expect(
        submitJobRun(
          incompleteKube as never,
          agentRun,
          { metadata: { name: 'demo-agent' }, spec: {} },
          { metadata: { name: 'codex-runner' }, spec: { adapter: { type: 'codex-app-server' } } },
          { text: 'resume' },
          null,
          'agents',
          'registry.example/runner:latest',
          'job',
        ),
      ).rejects.toThrow('missing Restate durable execution metadata')
    })

    it('avoids creating a stranded Job when Restate dispatch fails and rejects colliding mounts', async () => {
      vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc.cluster.local:8080')
      const runUid = '11111111-2222-4333-8444-555555555555'
      const agentRun = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: 'durable-fail', uid: runUid, namespace: 'agents' },
        spec: {
          agentRef: { name: 'demo-agent' },
          runtime: { type: 'job', config: { execution: 'restate' } },
        },
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('upstream unavailable', { status: 503 })),
      )
      const createdKinds: string[] = []
      const kube = {
        get: vi.fn(async () => null),
        apply: vi.fn(async (resource: Record<string, unknown>) => resource),
        createManifest: vi.fn(async (manifestText: string) => {
          const parsed = JSON.parse(manifestText) as Record<string, unknown>
          createdKinds.push(String(parsed.kind))
          return {
            ...parsed,
            metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'pvc-uid-1' },
            spec: { ...(parsed.spec as Record<string, unknown>), storageClassName: 'rook-ceph-block' },
            status: { phase: 'Pending' },
          }
        }),
      }

      await expect(
        submitJobRun(
          kube as never,
          agentRun,
          { metadata: { name: 'demo-agent' }, spec: {} },
          { metadata: { name: 'codex-runner' }, spec: { adapter: { type: 'codex-app-server' } } },
          { text: 'fail' },
          null,
          'agents',
          'registry.example/runner:latest',
          'job',
        ),
      ).rejects.toThrow('Restate execution dispatch returned HTTP 503')
      expect(createdKinds).toEqual(['PersistentVolumeClaim'])

      await expect(
        submitJobRun(
          kube as never,
          agentRun,
          { metadata: { name: 'demo-agent' }, spec: {} },
          {
            metadata: { name: 'colliding-runner' },
            spec: {
              adapter: { type: 'exec' },
              workload: {
                volumes: [{ name: 'ro-ws', type: 'emptyDir', mountPath: '/workspace', readOnly: true }],
              },
            },
          },
          { text: 'collide' },
          null,
          'agents',
          'registry.example/runner:latest',
          'job',
        ),
      ).rejects.toThrow('The durable checkout mount and environment are reserved')
    })

    it('creates a fenced replacement attempt Job reusing Restate invocationId and pinned PVC, and recovers lost create ACKs', async () => {
      const runUid = '11111111-2222-4333-8444-555555555555'
      const expectedClaim = runWorkspaceClaimName(runUid)
      const resultDigest = 'e'.repeat(64)
      const resultRef = `artifact://agents/${runUid}/checkpoints/cp-1`
      const agentRun = {
        apiVersion: 'agents.proompteng.ai/v1alpha1',
        kind: 'AgentRun',
        metadata: { name: 'durable-run', uid: runUid, namespace: 'agents' },
        spec: {
          agentRef: { name: 'demo-agent' },
          runtime: { type: 'job', config: { execution: 'restate' } },
        },
        status: {
          phase: 'Running',
          runtimeRef: {
            type: 'job',
            name: 'durable-run-job',
            namespace: 'agents',
            uid: 'job-uid-1',
            restateInvocationId: 'inv_1existing',
            workspaceUid: 'pvc-uid-1',
            attemptGeneration: 1,
          },
        },
      }
      const specHash = hashAgentRunImmutableSpec(agentRun)
      const existingPvc = {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: expectedClaim,
          namespace: 'agents',
          uid: 'pvc-uid-1',
          labels: {
            'agents.proompteng.ai/agent-run': 'durable-run',
            'agents.proompteng.ai/run-uid': runUid,
            'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
          },
          ownerReferences: [
            {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              name: 'durable-run',
              uid: runUid,
              controller: true,
            },
          ],
        },
        spec: {
          accessModes: ['ReadWriteOncePod'],
          volumeMode: 'Filesystem',
          storageClassName: 'rook-ceph-block',
          resources: { requests: { storage: '16Gi' } },
        },
        status: { phase: 'Bound' },
      }

      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      const createdReplacement = { job: null as Record<string, unknown> | null }
      const kube = {
        get: vi.fn(async (kind: string, name: string) => {
          if (kind === 'persistentvolumeclaims' && name === expectedClaim) return structuredClone(existingPvc)
          if (kind === 'job' && name === 'durable-run-job-a2') {
            return createdReplacement.job ? structuredClone(createdReplacement.job) : null
          }
          return null
        }),
        apply: vi.fn(async (resource: Record<string, unknown>) => resource),
        createManifest: vi.fn(async (manifestText: string) => {
          const parsed = JSON.parse(manifestText) as Record<string, unknown>
          createdReplacement.job = {
            ...parsed,
            metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'job-uid-2' },
          }
          // Simulate lost ACK after API server persisted the replacement Job!
          throw new Error('connection reset after job creation')
        }),
      }

      const ref = await submitJobRun(
        kube as never,
        agentRun,
        { metadata: { name: 'demo-agent' }, spec: {} },
        { metadata: { name: 'codex-runner' }, spec: { adapter: { type: 'codex-app-server' } } },
        { text: 'resume from checkpoint' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
        {
          specHash,
          durableAttempt: {
            attemptGeneration: 2,
            operationId: 'op-step-2',
            inputDigest: specHash,
            restateInvocationId: 'inv_1existing',
            resumeCheckpoint: {
              checkpointId: 'cp-1',
              resultRef,
              resultDigest,
            },
          },
        },
      )

      expect(fetchMock).not.toHaveBeenCalled()
      expect(ref).toEqual({
        type: 'job',
        name: 'durable-run-job-a2',
        namespace: 'agents',
        uid: 'job-uid-2',
        restateInvocationId: 'inv_1existing',
        workspaceUid: 'pvc-uid-1',
        attemptGeneration: 2,
        operationId: 'op-step-2',
        inputDigest: specHash,
        resumeCheckpointId: 'cp-1',
        resumeResultRef: resultRef,
        resumeResultDigest: resultDigest,
      })
      expect((createdReplacement.job?.metadata as Record<string, unknown> | undefined)?.annotations).toMatchObject({
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
        [WORKSPACE_UID]: 'pvc-uid-1',
        [RESTATE_INVOCATION]: 'inv_1existing',
        [ATTEMPT_GENERATION]: '2',
        [OPERATION_ID]: 'op-step-2',
        [CHECKPOINT_ID]: 'cp-1',
        [RESULT_REF]: resultRef,
        [RESULT_DIGEST]: resultDigest,
      })
      const podSpec = readJobPodSpec(createdReplacement.job ?? undefined)
      const container = (podSpec.containers as Record<string, unknown>[])[0]!
      expect(container.env).toEqual(
        expect.arrayContaining([
          { name: DURABLE_WORKSPACE_UID_ENV, value: 'pvc-uid-1' },
          { name: DURABLE_ATTEMPT_GENERATION_ENV, value: '2' },
          { name: DURABLE_OPERATION_ID_ENV, value: 'op-step-2' },
          { name: DURABLE_INPUT_DIGEST_ENV, value: specHash },
          { name: DURABLE_CHECKPOINT_ID_ENV, value: 'cp-1' },
          { name: DURABLE_RESULT_REF_ENV, value: resultRef },
          { name: DURABLE_RESULT_DIGEST_ENV, value: resultDigest },
        ]),
      )

      // Rejects an existing replacement Job whose operationId or checkpoint metadata conflicts.
      ;((createdReplacement.job!.metadata as Record<string, unknown>).annotations as Record<string, unknown>)[
        OPERATION_ID
      ] = 'op-tampered'
      await expect(
        submitJobRun(
          kube as never,
          agentRun,
          { metadata: { name: 'demo-agent' }, spec: {} },
          { metadata: { name: 'codex-runner' }, spec: { adapter: { type: 'codex-app-server' } } },
          { text: 'resume from checkpoint' },
          null,
          'agents',
          'registry.example/runner:latest',
          'job',
          {
            specHash,
            durableAttempt: {
              attemptGeneration: 2,
              operationId: 'op-step-2',
              inputDigest: specHash,
              restateInvocationId: 'inv_1existing',
              resumeCheckpoint: {
                checkpointId: 'cp-1',
                resultRef,
                resultDigest,
              },
            },
          },
        ),
      ).rejects.toThrow('durable recovery metadata does not match expected attempt')
    })
  })

  it('defaults agy-cli adcAuth to false and rejects malformed or implicit paid ADC config', async () => {
    const { kube, applied } = captureJobManifests()
    await submitJobRun(
      kube as never,
      { metadata: { name: 'agy-missing-bool', uid: 'uid-missing-bool', namespace: 'agents' }, spec: {} },
      { metadata: { name: 'agy-ultra' }, spec: {} },
      {
        metadata: { name: 'agy-ultra' },
        spec: {
          adapter: { type: 'agy-cli', agy: { model: 'gemini-4-neon', effort: 'xhigh', cwd: '/workspace/lab' } },
          workload: { serviceAccountName: 'agy-ultra', automountServiceAccountToken: false },
        },
      },
      { text: 'Reply OK' },
      null,
      'agents',
      'registry.example/agents-codex-runner:standard',
      'job',
    )

    const specMap = applied.find(
      (resource) =>
        resource.kind === 'ConfigMap' &&
        typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
    )
    const runnerSpec = JSON.parse(
      ((specMap?.data as Record<string, string> | undefined)?.['agent-runner.json'] as string) ?? '{}',
    ) as { adapter?: { type?: string; agy?: Record<string, unknown> } }
    expect(runnerSpec.adapter?.type).toBe('agy-cli')
    expect(runnerSpec.adapter?.agy?.adcAuth).toBe(false)
    expect(runnerSpec.adapter?.agy).not.toHaveProperty('location')
    expect(runnerSpec.adapter?.agy).not.toHaveProperty('quotaProject')
    expect(runnerSpec.adapter?.agy).not.toHaveProperty('credentialsEnvVar')

    const rejectCases: Array<{ agy: Record<string, unknown>; error: string }> = [
      { agy: { adcAuth: 'false' }, error: 'agy-cli adapter adcAuth must be a boolean' },
      { agy: { adcAuth: 'true' }, error: 'agy-cli adapter adcAuth must be a boolean' },
      {
        agy: { quotaProject: 'proompteng' },
        error: 'agy-cli adapter quotaProject and credentialsEnvVar require explicit adcAuth: true',
      },
      {
        agy: { adcAuth: false, credentialsEnvVar: 'CUSTOM_ADC_JSON' },
        error: 'agy-cli adapter quotaProject and credentialsEnvVar require explicit adcAuth: true',
      },
    ]

    for (const { agy, error } of rejectCases) {
      const rejectKube = { get: vi.fn(async () => null), apply: vi.fn() }
      await expect(
        submitJobRun(
          rejectKube as never,
          { metadata: { name: 'agy-invalid', uid: 'uid-invalid', namespace: 'agents' }, spec: {} },
          { metadata: { name: 'agy-ultra' }, spec: {} },
          {
            metadata: { name: 'agy-ultra' },
            spec: {
              adapter: { type: 'agy-cli', agy },
              workload: { serviceAccountName: 'agy-ultra', automountServiceAccountToken: false },
            },
          },
          { text: 'Reply OK' },
          null,
          'agents',
          'registry.example/agents-codex-runner:standard',
          'job',
        ),
      ).rejects.toThrow(error)
      expect(rejectKube.apply).not.toHaveBeenCalled()
    }
  })

  it('defaults subscription agy-cli providers to Orchestrator Neon XHigh and honors explicit parameter overrides', async () => {
    const submitAgy = async (
      agy: Record<string, unknown>,
      parameters: Record<string, string> = {},
    ): Promise<Record<string, unknown>> => {
      const { kube, applied } = captureJobManifests()
      await submitJobRun(
        kube as never,
        { metadata: { name: 'agy-orch-test', uid: 'uid-orch-test', namespace: 'agents' }, spec: {} },
        { metadata: { name: 'agy-ultra' }, spec: {} },
        {
          metadata: { name: 'agy-ultra' },
          spec: {
            adapter: { type: 'agy-cli', agy },
            workload: { serviceAccountName: 'agy-ultra', automountServiceAccountToken: false },
          },
        },
        { text: 'Verify settings' },
        null,
        'agents',
        'registry.example/agents-codex-runner:standard',
        'job',
        { parameters },
      )
      const specMap = applied.find(
        (resource) =>
          resource.kind === 'ConfigMap' &&
          typeof (resource.data as Record<string, unknown> | undefined)?.['agent-runner.json'] === 'string',
      )
      const runnerSpec = JSON.parse(
        ((specMap?.data as Record<string, string> | undefined)?.['agent-runner.json'] as string) ?? '{}',
      ) as { adapter: { agy: Record<string, unknown> } }
      return runnerSpec.adapter.agy
    }

    // 1. Default Orchestrator Neon XHigh without executor override
    const defaultConfig = await submitAgy({ cwd: '/workspace/lab', adcAuth: false })
    expect(defaultConfig).toMatchObject({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      adcAuth: false,
      settings: {
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
        },
      },
    })
    expect((defaultConfig.settings as { orchestrator?: Record<string, unknown> })?.orchestrator).not.toHaveProperty(
      'executor',
    )

    // 2. Explicit effort override
    const effortOverride = await submitAgy(
      { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
      { effort: 'medium' },
    )
    expect(effortOverride).toMatchObject({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'medium',
      settings: { orchestrator: { planner: 'Gemini 4 Neon (Medium)' } },
    })

    // 3. Explicit executor override preserves Neon XHigh planner
    const execOverride = await submitAgy(
      { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
      { orchestratorExecutor: 'gemini-4-hydrogen-medium' },
    )
    expect(execOverride).toMatchObject({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      settings: {
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
          executor: 'Gemini 4 Hydrogen (Medium)',
        },
      },
    })

    // 4. Explicit Carbon Orchestrator override drops incompatible Neon xhigh cleanly
    const carbonOverride = await submitAgy(
      { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
      { model: 'gemini-pro-orchestrator' },
    )
    expect(carbonOverride).toMatchObject({
      model: 'gemini-pro-orchestrator',
      effort: 'high',
      settings: { orchestrator: { planner: 'Gemini 4 Carbon (High)' } },
    })

    // 5. Explicit standalone model override strips orchestrator settings
    const standaloneOverride = await submitAgy(
      { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
      { model: 'gemini-4-neon', effort: 'high' },
    )
    expect(standaloneOverride).toMatchObject({
      model: 'gemini-4-neon',
      effort: 'high',
    })
    expect(standaloneOverride).not.toHaveProperty('settings')

    // 6. Invalid explicit orchestrator effort rejects instead of silently downgrading
    await expect(
      submitAgy(
        { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
        { model: 'gemini-pro-orchestrator', effort: 'xhigh' },
      ),
    ).rejects.toThrow('Effort "xhigh" is not supported')
  })

  it.each([
    { name: 'standard 32Gi runner', memoryLimit: '32Gi', expected: { medium: 'Memory', sizeLimit: '4Gi' } },
    { name: 'smaller 1.5Gi memory limit', memoryLimit: '1.5Gi', expected: { medium: 'Memory', sizeLimit: '1.5Gi' } },
    { name: 'sub-GiB 500M memory limit', memoryLimit: '500M', expected: { medium: 'Memory', sizeLimit: '500M' } },
  ])(
    'mounts private AGY gemini-home as a bounded per-pod RAM tmpfs isolated from disk scratch ($name)',
    async ({ memoryLimit, expected }) => {
      const standardImage = 'registry.example/agents-codex-runner:standard'
      vi.stubEnv('AGENTS_AGENT_RUNNER_IMAGE', standardImage)
      vi.stubEnv(
        'AGENTS_AGENT_RUNNER_RESOURCES',
        JSON.stringify({
          requests: { memory: '4Gi', 'ephemeral-storage': '8Gi' },
          limits: { memory: memoryLimit, 'ephemeral-storage': '48Gi' },
        }),
      )
      const { kube, applied } = captureJobManifests()
      await submitJobRun(
        kube as never,
        { metadata: { name: 'agy-home-run', namespace: 'agents', uid: 'agy-home-uid' }, spec: {} },
        { metadata: { name: 'agy-ultra' }, spec: {} },
        {
          metadata: { name: 'agy-ultra' },
          spec: {
            adapter: {
              type: 'agy-cli',
              agy: { model: 'gemini-pro-orchestrator-neon', effort: 'xhigh', cwd: '/workspace/lab', adcAuth: false },
            },
          },
        },
        { summary: 'Run summary' },
        null,
        'agents',
        standardImage,
        'job',
        {
          vcs: {
            ok: true,
            skip: false,
            mode: 'read-write',
            requiredSecrets: [],
            context: { repository: 'proompteng/lab', cloneBaseUrl: 'https://github.com' },
          },
        },
      )

      const job = applied.find(({ kind }) => kind === 'Job')
      const podSpec = readJobPodSpec(job)
      const volumes = podSpec.volumes as { name: string; emptyDir?: { medium?: string; sizeLimit?: string } }[]
      const [container] = podSpec.containers as { volumeMounts: { name: string; mountPath: string }[] }[]
      const geminiMount = container.volumeMounts.find((entry) => entry.mountPath === '/root/.gemini')
      const workspaceMount = container.volumeMounts.find((entry) => entry.mountPath === '/workspace')
      expect(geminiMount?.name).toBe('agy-home-run-gemini-home')
      expect(volumes.find((volume) => volume.name === geminiMount?.name)?.emptyDir).toEqual(expected)
      // Private AGY state must never share the disk-backed /workspace scratch volume.
      expect(geminiMount?.name).not.toBe(workspaceMount?.name)
      expect(volumes.find((volume) => volume.name === workspaceMount?.name)?.emptyDir).toEqual({ sizeLimit: '16Gi' })
    },
  )

  it('passes durableAttempt.attemptGeneration to Ofz LAUNCH_RECHECK on standalone durable Attempt 2 recovery', async () => {
    vi.stubEnv('AGENTS_RESTATE_INGRESS_URL', 'http://restate.restate.svc:8080')
    const runUid = '11111111-1111-4111-8111-111111111111'
    const expectedClaim = `agentrun-ws-${runUid.slice(0, 16)}`
    let existingPvc: Record<string, unknown> | null = null
    let existingJob: Record<string, unknown> | null = null
    const kube = {
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === 'persistentvolumeclaims' && name === expectedClaim)
          return existingPvc ? structuredClone(existingPvc) : null
        if (kind === 'job' && name === 'agy-a2-run-job-a2') return existingJob ? structuredClone(existingJob) : null
        return null
      }),
      apply: vi.fn(async (resource: Record<string, unknown>) => resource),
      createManifest: vi.fn(async (manifestText: string) => {
        const parsed = JSON.parse(manifestText) as Record<string, unknown>
        if (parsed.kind === 'PersistentVolumeClaim') {
          existingPvc = {
            ...parsed,
            metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'pvc-a2-uid' },
            spec: { ...(parsed.spec as Record<string, unknown>), storageClassName: 'rook-ceph-block' },
            status: { phase: 'Bound' },
          }
          return structuredClone(existingPvc)
        }
        existingJob = {
          ...parsed,
          metadata: { ...(parsed.metadata as Record<string, unknown>), uid: 'job-a2-uid' },
        }
        return structuredClone(existingJob)
      }),
    }
    const authorize = vi.fn(async () => ({
      allowed: true,
      auditReceiptId: 'audit-rec-a2',
      revision: '1',
      recoveryGeneration: 0,
      grantId: 'grant-a2',
      leaseId: 'lease-a2',
      issuerHumanId: 'oidc:greg',
      expiresAtUnixMs: Date.now() + 600_000,
      reason: 'ok',
    }))
    await submitJobRun(
      kube as never,
      {
        metadata: { name: 'agy-a2-run', namespace: 'agents', uid: '11111111-1111-4111-8111-111111111111' },
        spec: {
          agentRef: { name: 'agy-ultra' },
          runtime: { type: 'job', config: { execution: 'restate' } },
          parameters: { prompt: 'Recover step 2' },
        },
      },
      { metadata: { name: 'agy-ultra', namespace: 'agents' }, spec: { providerRef: { name: 'agy-ultra' } } },
      {
        metadata: { name: 'agy-ultra', namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          adapter: { type: 'agy-cli', agy: { model: 'gemini-4-neon', adcAuth: false } },
          authorization: { mode: 'ofz', resourceId: 'agents/agy-ultra', account: 'personal-google-ai' },
        },
      },
      { summary: 'Recover step 2' },
      null,
      'agents',
      'registry.example/runner:latest',
      'job',
      {
        specHash: 'a'.repeat(64),
        providerAuthorizer: { authorize, revoke: vi.fn() },
        durableAttempt: {
          attemptGeneration: 2,
          operationId: 'op-step-2',
          inputDigest: 'a'.repeat(64),
          restateInvocationId: 'inv_a2_test',
          resumeCheckpoint: {
            checkpointId: 'cp-1',
            resultRef: 'agentruns/agents/agy-a2-run/11111111-1111-4111-8111-111111111111/cp-1.json',
            resultDigest: 'b'.repeat(64),
          },
        },
      },
    )

    expect(authorize).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'launch',
        attempt: 2,
        runName: 'agy-a2-run',
      }),
    )
  })

  const cpuFixture = () => {
    const { kube, applied } = captureJobManifests()
    const submit = (resources: Record<string, unknown>, envTemplate: Record<string, string> = {}) =>
      submitJobRun(
        kube as never,
        {
          metadata: { name: 'cpu-capped', namespace: 'agents', uid: 'uid-cpu' },
          spec: {
            workload: { resources },
          },
        },
        { metadata: { name: 'agy-ultra', namespace: 'agents' }, spec: { providerRef: { name: 'agy-ultra' } } },
        {
          metadata: { name: 'agy-ultra', namespace: 'agents' },
          spec: {
            binary: '/usr/local/bin/agent-runner',
            envTemplate,
            adapter: { type: 'agy-cli', agy: { model: 'gemini-4-neon', adcAuth: false } },
          },
        },
        { summary: 'Run lint' },
        null,
        'agents',
        'registry.example/runner:latest',
        'job',
      )
    const runner = () => {
      const pod = readJobPodSpec(applied.find(({ kind }) => kind === 'Job'))
      const [container] = pod.containers as Array<{ env: Array<{ name: string; value?: string }> }>
      return container
    }
    return { submit, runner, applied }
  }

  it('applies the shared CPU and thread limits to Ultra and respects explicit lower budgets', async () => {
    const values = parse(
      readFileSync(new URL('../../../../../argocd/applications/agents/values.yaml', import.meta.url), 'utf8'),
    )
    vi.stubEnv('AGENTS_AGENT_RUNNER_RESOURCES', JSON.stringify(values.controller.defaultWorkload.resources))
    const shared = cpuFixture()
    await shared.submit({})
    expect(shared.runner()).toMatchObject({
      resources: { requests: { cpu: '500m' }, limits: { cpu: '8', memory: '32Gi', 'ephemeral-storage': '48Gi' } },
    })
    for (const name of [
      'OMP_NUM_THREADS',
      'OPENBLAS_NUM_THREADS',
      'RAYON_NUM_THREADS',
      'GOMAXPROCS',
      'UV_THREADPOOL_SIZE',
    ]) {
      expect(shared.runner().env).toContainEqual({ name, value: '8' })
    }

    const smaller = cpuFixture()
    await smaller.submit({ limits: { cpu: '4000m', memory: '8Gi' } }, { GOMAXPROCS: '2', OMP_NUM_THREADS: '1' })
    const { env } = smaller.runner()
    const envMap = Object.fromEntries(env.map((entry) => [entry.name, entry.value]))
    expect(Object.keys(envMap)).toHaveLength(env.length)
    expect(envMap).toMatchObject({
      RAYON_NUM_THREADS: '4',
      GOMAXPROCS: '2',
      UV_THREADPOOL_SIZE: '4',
      OMP_NUM_THREADS: '1',
      OPENBLAS_NUM_THREADS: '4',
    })
  })

  it('rejects CPU requests above the effective limit before creating launch resources', async () => {
    vi.stubEnv('AGENTS_AGENT_RUNNER_RESOURCES', JSON.stringify({ limits: { cpu: '8' } }))
    const invalid = cpuFixture()
    await expect(invalid.submit({ requests: { cpu: '8001m' } })).rejects.toThrow('CPU request 8001m exceeds limit 8')
    expect(invalid.applied).toHaveLength(0)

    const larger = cpuFixture()
    const resources = { requests: { cpu: '12000m' }, limits: { cpu: '12' } }
    await larger.submit(resources)
    expect(larger.runner()).toMatchObject({ resources })
    expect(larger.runner().env).toContainEqual({ name: 'OMP_NUM_THREADS', value: '12' })
  })

  it.each([undefined, '0'])('omits numerical thread budgets without a positive CPU limit (%s)', async (cpu) => {
    vi.stubEnv('AGENTS_AGENT_RUNNER_RESOURCES', undefined)
    const fixture = cpuFixture()
    await fixture.submit({ limits: { cpu } })
    const names = fixture.runner().env.map((entry) => entry.name)
    expect(names).not.toContain('OMP_NUM_THREADS')
    expect(names).not.toContain('OPENBLAS_NUM_THREADS')
  })
})
