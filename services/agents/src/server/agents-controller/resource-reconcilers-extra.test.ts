import { describe, expect, it, vi } from 'vitest'

import { createResourceReconcilers } from '~/server/agents-controller/resource-reconcilers'
import { validateAutonomousCodexAuthSecret } from '~/server/agents-controller/policy'

const makeDeps = (now = '2026-01-01T00:00:00.000Z') => {
  const setStatus = vi.fn<
    (kube: unknown, resource: Record<string, unknown>, status: Record<string, unknown>) => Promise<void>
  >(async () => undefined)
  const deps = {
    setStatus,
    nowIso: () => now,
    implementationTextLimit: 128 * 1024,
    resolveVcsAuthMethod: () => 'none',
    validateVcsAuthConfig: () => ({ ok: true as const, warnings: [] as Array<{ reason: string; message: string }> }),
    parseIntOrString: (value: unknown) => {
      if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value).toString()
      if (typeof value === 'string' && value.trim()) return value.trim()
      return null
    },
    resolveAuthSecretConfig: () => ({ name: 'codex-auth', key: 'auth.json', mountPath: '/root/.codex' }),
    resolveSecretValue: (secret: Record<string, unknown>, key: string) => {
      const data = (secret.data as Record<string, unknown> | undefined) ?? {}
      const stringData = (secret.stringData as Record<string, unknown> | undefined) ?? {}
      const raw = stringData[key] ?? data[key]
      if (typeof raw !== 'string') return null
      if (key in stringData) return raw
      return Buffer.from(raw, 'base64').toString('utf8')
    },
    secretHasKey: (secret: Record<string, unknown>, key: string) => {
      const data = (secret.data as Record<string, unknown> | undefined) ?? {}
      const stringData = (secret.stringData as Record<string, unknown> | undefined) ?? {}
      return key in data || key in stringData
    },
    validateAutonomousCodexAuthSecret,
  }
  return { deps, setStatus }
}

describe('agents controller resource reconcilers module', () => {
  it('marks agent invalid when provider ref is missing', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileAgent } = createResourceReconcilers(deps)

    await reconcileAgent(
      {
        get: vi.fn(),
      },
      { metadata: { generation: 1 }, spec: {} },
      'agents',
      [],
      [],
    )

    expect(setStatus).toHaveBeenCalledTimes(1)
    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', status: 'True', reason: 'MissingProviderRef' }),
      ]),
    )
  })

  it('clears a stale missing-provider condition when the referenced provider becomes ready', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileAgent } = createResourceReconcilers(deps)
    const agent = { metadata: { generation: 1 }, spec: { providerRef: { name: 'personal' } } }
    const kube = { get: vi.fn() }

    await reconcileAgent(kube, agent, 'private', [], [])
    const [, , missing] = setStatus.mock.calls[0]!
    expect(missing.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', status: 'True', reason: 'MissingProvider' }),
        expect.objectContaining({ type: 'Ready', status: 'False', reason: 'MissingProvider' }),
      ]),
    )

    const provider = { metadata: { name: 'personal' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }
    await reconcileAgent(kube, { ...agent, status: missing }, 'private', [provider], [])
    const [, , recovered] = setStatus.mock.calls[1]!
    expect(recovered.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', status: 'False', reason: 'ValidSpec' }),
        expect.objectContaining({ type: 'Ready', status: 'True', reason: 'ValidSpec' }),
      ]),
    )
  })

  it('marks implementation spec invalid when text is missing', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileImplementationSpec } = createResourceReconcilers(deps)

    await reconcileImplementationSpec({ get: vi.fn() }, { metadata: { generation: 1 }, spec: {} })

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'InvalidSpec', status: 'True', reason: 'MissingText' })]),
    )
  })

  it('marks memory unreachable when backing secret is absent', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileMemory } = createResourceReconcilers(deps)

    await reconcileMemory(
      {
        get: vi.fn(async () => null),
      },
      {
        metadata: { generation: 2 },
        spec: {
          type: 'custom',
          connection: {
            secretRef: {
              name: 'memory-secret',
              key: 'token',
            },
          },
        },
      },
      'agents',
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'Unreachable', status: 'True', reason: 'SecretNotFound' }),
      ]),
    )
  })

  it('marks autonomous codex providers ready when auth secret uses chatgpt mode', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileAgentProvider } = createResourceReconcilers(deps)

    await reconcileAgentProvider(
      {
        get: vi.fn(async () => ({
          data: {
            'auth.json': Buffer.from(JSON.stringify({ auth_mode: 'chatgpt' })).toString('base64'),
          },
        })),
      },
      {
        metadata: { generation: 1, namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          envTemplate: {
            AGENT_PROVIDER_PATH: '/root/.codex/provider-codex-spark.json',
          },
        },
      },
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'Ready', status: 'True', reason: 'ValidSpec' })]),
    )
  })

  it('marks autonomous codex providers ready when auth secret is API-backed', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileAgentProvider } = createResourceReconcilers(deps)

    await reconcileAgentProvider(
      {
        get: vi.fn(async () => ({
          data: {
            'auth.json': Buffer.from(
              JSON.stringify({
                auth_mode: 'apikey',
                OPENAI_API_KEY: 'test-key',
              }),
            ).toString('base64'),
          },
        })),
      },
      {
        metadata: { generation: 1, namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          envTemplate: {
            AGENT_PROVIDER_PATH: '/root/.codex/provider-codex-spark.json',
          },
        },
      },
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'Ready', status: 'True', reason: 'ValidSpec' })]),
    )
  })

  it('marks autonomous codex providers not ready when recent agent runs prove auth is unavailable', async () => {
    const { deps, setStatus } = makeDeps('2026-01-01T00:10:00.000Z')
    const { reconcileAgentProvider } = createResourceReconcilers(deps)

    await reconcileAgentProvider(
      {
        get: vi.fn(async () => ({
          data: {
            'auth.json': Buffer.from(JSON.stringify({ auth_mode: 'chatgpt' })).toString('base64'),
          },
        })),
      },
      {
        metadata: { name: 'codex-spark', generation: 1, namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          envTemplate: {
            AGENT_PROVIDER_PATH: '/root/.codex/provider-codex-spark.json',
          },
        },
      },
      [
        {
          metadata: { name: 'codex-spark-agent' },
          spec: { providerRef: { name: 'codex-spark' } },
        },
      ],
      [
        {
          metadata: { name: 'swarm-verify-failed', creationTimestamp: '2026-01-01T00:04:00.000Z' },
          spec: { agentRef: { name: 'codex-spark-agent' } },
          status: {
            phase: 'Failed',
            reason: 'ProviderAuthUnavailable',
            message:
              'workflow step verify: provider auth unavailable: access token could not be refreshed because refresh token was already used',
            workflow: {
              lastTransitionTime: '2026-01-01T00:05:00.000Z',
            },
          },
        },
      ],
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'InvalidSpec', status: 'False', reason: 'ValidSpec' }),
        expect.objectContaining({ type: 'Unreachable', status: 'True', reason: 'ProviderAuthUnavailable' }),
        expect.objectContaining({ type: 'Ready', status: 'False', reason: 'ProviderAuthUnavailable' }),
      ]),
    )
  })

  it('marks autonomous codex providers ready after a newer agent run succeeds', async () => {
    const { deps, setStatus } = makeDeps('2026-01-01T00:10:00.000Z')
    const { reconcileAgentProvider } = createResourceReconcilers(deps)

    await reconcileAgentProvider(
      {
        get: vi.fn(async () => ({
          data: {
            'auth.json': Buffer.from(JSON.stringify({ auth_mode: 'chatgpt' })).toString('base64'),
          },
        })),
      },
      {
        metadata: { name: 'codex-spark', generation: 1, namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          envTemplate: {
            AGENT_PROVIDER_PATH: '/root/.codex/provider-codex-spark.json',
          },
        },
      },
      [
        {
          metadata: { name: 'codex-spark-agent' },
          spec: { providerRef: { name: 'codex-spark' } },
        },
      ],
      [
        {
          metadata: { name: 'swarm-verify-failed', creationTimestamp: '2026-01-01T00:04:00.000Z' },
          spec: { agentRef: { name: 'codex-spark-agent' } },
          status: {
            phase: 'Failed',
            reason: 'ProviderAuthUnavailable',
            message:
              'workflow step verify: provider auth unavailable: access token could not be refreshed because refresh token was already used',
            workflow: {
              lastTransitionTime: '2026-01-01T00:05:00.000Z',
            },
          },
        },
        {
          metadata: { name: 'swarm-smoke-succeeded', creationTimestamp: '2026-01-01T00:06:00.000Z' },
          spec: { agentRef: { name: 'codex-spark-agent' } },
          status: {
            phase: 'Succeeded',
            completedAt: '2026-01-01T00:07:00.000Z',
          },
        },
      ],
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'Ready', status: 'True', reason: 'ValidSpec' })]),
    )
  })

  it('marks autonomous codex providers not ready when auth secret uses an unknown auth mode', async () => {
    const { deps, setStatus } = makeDeps()
    const { reconcileAgentProvider } = createResourceReconcilers(deps)

    await reconcileAgentProvider(
      {
        get: vi.fn(async () => ({
          data: {
            'auth.json': Buffer.from(JSON.stringify({ auth_mode: 'mystery' })).toString('base64'),
          },
        })),
      },
      {
        metadata: { generation: 1, namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          envTemplate: {
            AGENT_PROVIDER_PATH: '/root/.codex/provider-codex-spark.json',
          },
        },
      },
    )

    const [, , status] = setStatus.mock.calls[0]
    expect(status.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'Ready', status: 'False', reason: 'UnsupportedAuthMode' }),
      ]),
    )
  })
})
