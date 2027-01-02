import { readFileSync } from 'node:fs'

import { Effect, pipe } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import type {
  AgentsAgentRunGetInput,
  AgentsAgentRunListInput,
  AgentsAgentRunLogsInput,
  AgentsAgentRunResourceListInput,
  AgentsAgentRunRerunSubmitInput,
  AgentsAgentRunSubmitInput,
  AgentsAgentRunTerminalEventAckInput,
  AgentsAgentRunTerminalEventsListInput,
  AgentsMemoryNoteRecord,
} from '@proompteng/agent-contracts'

import { STEERING_AUDIENCE } from '../steering/schema'
import { RESOURCE_MAP, type KubernetesClient } from './kube-types'
import {
  AgentRunsMcp,
  AgentRunsMcpLive,
  handleMcpRequestEffect,
  MemoryNotesMcp,
  type AgentRunsMcpService,
  type MemoryNotesMcpService,
} from './mcp'
import { authorizeWorkloadIsolatedSubmissionRequest } from './v1/agent-run-submit'
import { postAgentRunsHandler } from './v1/agent-runs'

const makeService = (): { service: MemoryNotesMcpService; saved: AgentsMemoryNoteRecord[] } => {
  const saved: AgentsMemoryNoteRecord[] = []

  const service: MemoryNotesMcpService = {
    persist: ({ namespace, content, summary, tags, metadata }) =>
      Effect.sync(() => {
        const record: AgentsMemoryNoteRecord = {
          id: `mem-${saved.length + 1}`,
          namespace: namespace ?? 'default',
          content,
          summary: summary ?? null,
          tags: tags ?? [],
          metadata: metadata ?? {},
          createdAt: new Date().toISOString(),
          retiredAt: null,
          retirementReason: null,
          replacementId: null,
        }
        saved.push(record)
        return record
      }),
    retrieve: ({ namespace, query, limit }) =>
      Effect.sync(() => ({
        memories: saved
          .filter((mem) => (namespace ? mem.namespace === namespace : true))
          .filter((mem) => mem.content.includes(query) || (mem.summary ?? '').includes(query))
          .slice(0, limit ?? 10),
        status: { state: 'ready' as const, canonical: 'ready' as const, knowledge: 'disabled' as const },
      })),
  }

  return { service, saved }
}

const makeAgentRunsService = () => {
  const calls: Record<string, unknown[]> = {
    create: [],
    createAuth: [],
    list: [],
    get: [],
    cancel: [],
    listResources: [],
    getLogs: [],
    listTerminalEvents: [],
    ackTerminalEvent: [],
    rerun: [],
  }

  const service: AgentRunsMcpService = {
    cancel: (input) =>
      Effect.sync(() => {
        calls.cancel.push(input)
        return { ok: true, cancellationRequested: true, agentRun: { id: input.id, status: 'Cancelling' } }
      }),
    create: (input: AgentsAgentRunSubmitInput, _actor, authorization) =>
      Effect.sync(() => {
        calls.create.push(input)
        calls.createAuth.push(authorization ?? null)
        return {
          ok: true,
          agentRun: { id: 'run-1', deliveryId: input.deliveryId, externalRunId: 'mcp-smoke-run' },
          resource: { kind: 'AgentRun', metadata: { name: 'mcp-smoke-run', namespace: 'agents' } },
        }
      }),
    list: (input: AgentsAgentRunListInput) =>
      Effect.sync(() => {
        calls.list.push(input)
        return { ok: true, runs: [{ id: 'run-1', status: 'Running', externalRunId: 'mcp-smoke-run' }] }
      }),
    get: (input: AgentsAgentRunGetInput) =>
      Effect.sync(() => {
        calls.get.push(input)
        return { ok: true, agentRun: { id: input.id, externalRunId: 'mcp-smoke-run' }, resource: null }
      }),
    listResources: (input: AgentsAgentRunResourceListInput) =>
      Effect.sync(() => {
        calls.listResources.push(input)
        return { ok: true, items: [{ kind: 'AgentRun', metadata: { name: 'mcp-smoke-run' } }] }
      }),
    getLogs: (input: AgentsAgentRunLogsInput) =>
      Effect.sync(() => {
        calls.getLogs.push(input)
        return {
          ok: true,
          name: input.name,
          namespace: input.namespace,
          pod: 'mcp-smoke-pod',
          container: 'agent-runner',
          tailLines: input.tailLines ?? null,
          pods: [],
          logs: 'line-4\nline-5\n',
        }
      }),
    listTerminalEvents: (input: AgentsAgentRunTerminalEventsListInput) =>
      Effect.sync(() => {
        calls.listTerminalEvents.push(input)
        return {
          ok: true,
          namespace: input.namespace ?? 'agents',
          consumer: input.consumer ?? null,
          total: 1,
          events: [{ eventId: 'agents/mcp-smoke-run/uid/Succeeded', phase: 'Succeeded' }],
        }
      }),
    ackTerminalEvent: (input: AgentsAgentRunTerminalEventAckInput) =>
      Effect.sync(() => {
        calls.ackTerminalEvent.push(input)
        return { ok: true, eventId: input.eventId, consumer: input.consumer }
      }),
    rerun: (input: AgentsAgentRunRerunSubmitInput) =>
      Effect.sync(() => {
        calls.rerun.push(input)
        return { ok: true, idempotent: false, agentRun: { id: input.agentRunId } }
      }),
  }

  return { service, calls }
}

const post = async (
  service: MemoryNotesMcpService,
  body: unknown,
  headers: Record<string, string> = {},
  agentRunsService: AgentRunsMcpService = makeAgentRunsService().service,
) => {
  const request = new Request('http://agents.local/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

  const response = await Effect.runPromise(
    pipe(
      handleMcpRequestEffect(request),
      Effect.provideService(MemoryNotesMcp, service),
      Effect.provideService(AgentRunsMcp, agentRunsService),
    ),
  )
  const json = response.status === 202 || response.status === 204 ? null : await response.json()
  return { response, json }
}

describe('Agents MCP handler', () => {
  it('supports initialize + tools/list', async () => {
    const { service } = makeService()

    const init = await post(service, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(init.response.status).toBe(200)
    expect(init.json?.result?.serverInfo?.name).toBe('agents-control-plane')

    const list = await post(service, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.response.status).toBe(200)
    const tools = list.json?.result?.tools as Array<{
      name: string
      description?: string
      inputSchema?: { properties?: Record<string, unknown> }
    }>
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'persist_memory',
        'retrieve_memory',
        'create_agent_run',
        'list_agent_runs',
        'get_agent_run',
        'list_agent_run_resources',
        'get_agent_run_logs',
        'inspect_agent_run',
        'steer_agent_run',
        'list_agent_run_terminal_events',
        'ack_agent_run_terminal_event',
        'rerun_agent_run',
      ]),
    )
    const createTool = tools.find((tool) => tool.name === 'create_agent_run')
    expect(createTool?.description).toContain('secretBindingRef')
    expect(createTool?.description).toContain('payload.parameters.repository')
    expect(createTool?.inputSchema?.properties?.secretBindingRef).toBeDefined()
  })

  it('does not borrow control-plane credentials for steering MCP calls', async () => {
    const { service } = makeService()
    const call = (name: string, args: Record<string, unknown>) =>
      post(service, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })
    const read = await call('inspect_agent_run', { name: 'example' })
    expect(read.json?.error).toMatchObject({ code: -32000, data: { status: 401 } })
    const steer = await call('steer_agent_run', { name: 'example', mode: 'interrupt', message: '   ' })
    expect(steer.json?.error).toMatchObject({ code: -32602 })
  })

  it('supports resources/list + resources/templates/list', async () => {
    const { service } = makeService()

    const resources = await post(service, { jsonrpc: '2.0', id: 1, method: 'resources/list' })
    expect(resources.response.status).toBe(200)
    expect(resources.json?.result?.resources?.[0]?.uri).toBe('agents://config')

    const templates = await post(service, { jsonrpc: '2.0', id: 2, method: 'resources/templates/list' })
    expect(templates.response.status).toBe(200)
    expect(templates.json?.result?.resourceTemplates).toEqual([])
  })

  it('supports resources/read for the config resource', async () => {
    const { service } = makeService()

    const resource = await post(service, {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'agents://config' },
    })
    expect(resource.response.status).toBe(200)
    const text = resource.json?.result?.contents?.[0]?.text as string
    expect(text).toContain('"serverInfo"')
    expect(text).toContain('"agents-control-plane"')
  })

  it('supports persist_memory + retrieve_memory', async () => {
    const { service } = makeService()

    const persist = await post(service, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'persist_memory', arguments: { namespace: 'n1', content: 'hello world', tags: ['a'] } },
    })
    expect(persist.response.status).toBe(200)
    expect(persist.json?.result?.content?.[0]?.type).toBe('text')

    const retrieve = await post(service, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'retrieve_memory', arguments: { namespace: 'n1', query: 'hello', limit: 5 } },
    })
    expect(retrieve.response.status).toBe(200)
    const text = retrieve.json?.result?.content?.[0]?.text as string
    expect(text).toContain('hello world')
  })

  it('returns JSON-RPC invalid params errors for missing required arguments', async () => {
    const { service } = makeService()

    const persist = await post(service, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'persist_memory', arguments: { namespace: 'n1' } },
    })
    expect(persist.response.status).toBe(200)
    expect(persist.json?.error?.code).toBe(-32602)

    const retrieve = await post(service, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'retrieve_memory', arguments: { namespace: 'n1' } },
    })
    expect(retrieve.response.status).toBe(200)
    expect(retrieve.json?.error?.code).toBe(-32602)
  })

  it('supports AgentRun create, read, logs, terminal ack, and rerun tools', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-1',
            payload: {
              agentRef: { name: 'codex-agent' },
              runtime: { type: 'workflow' },
              goal: { objective: 'prove mcp AgentRun creation' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )
    expect(create.response.status).toBe(200)
    expect(create.json?.result?.content?.[0]?.text).toContain('mcp-smoke-run')
    expect(calls.create).toEqual([
      {
        deliveryId: 'delivery-1',
        payload: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'workflow' },
          goal: { objective: 'prove mcp AgentRun creation' },
        },
        dryRun: null,
      },
    ])

    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_agent_runs', arguments: { statuses: ['Running'], limit: 5 } },
      },
      {},
      agentRunsService,
    )
    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_agent_run', arguments: { id: 'run-1' } },
      },
      {},
      agentRunsService,
    )
    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_agent_run_logs', arguments: { name: 'mcp-smoke-run', namespace: 'agents', tailLines: 5 } },
      },
      {},
      agentRunsService,
    )
    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'list_agent_run_terminal_events',
          arguments: { namespace: 'agents', consumer: 'codex-mcp-smoke', limit: 5 },
        },
      },
      {},
      agentRunsService,
    )
    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'ack_agent_run_terminal_event',
          arguments: {
            eventId: 'agents/mcp-smoke-run/uid/Succeeded',
            consumer: 'codex-mcp-smoke',
            outcome: 'checked',
          },
        },
      },
      {},
      agentRunsService,
    )
    await post(
      service,
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'rerun_agent_run',
          arguments: { agentRunId: 'run-1', deliveryId: 'rerun-1', payload: { reason: 'mcp smoke' } },
        },
      },
      {},
      agentRunsService,
    )

    expect(calls.list).toEqual([{ agentName: null, statuses: ['Running'], limit: 5 }])
    expect(calls.get).toEqual([{ id: 'run-1', namespace: 'agents' }])
    expect(calls.getLogs).toEqual([
      { name: 'mcp-smoke-run', namespace: 'agents', pod: null, container: null, tailLines: 5 },
    ])
    expect(calls.listTerminalEvents).toEqual([
      { namespace: 'agents', runIdPrefix: null, consumer: 'codex-mcp-smoke', includeAcked: null, limit: 5 },
    ])
    expect(calls.ackTerminalEvent).toEqual([
      {
        eventId: 'agents/mcp-smoke-run/uid/Succeeded',
        consumer: 'codex-mcp-smoke',
        outcome: 'checked',
        message: null,
        receiptRef: null,
        annotations: null,
      },
    ])
    expect(calls.rerun).toEqual([{ agentRunId: 'run-1', deliveryId: 'rerun-1', payload: { reason: 'mcp smoke' } }])
  })

  it('injects create_agent_run secretBindingRef into payload policy', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-with-secrets',
            secretBindingRef: 'codex-github-token',
            payload: {
              agentRef: { name: 'codex-agent' },
              implementation: { text: 'Implement the requested change.' },
              runtime: { type: 'job' },
              secrets: ['github-token', 'codex-auth'],
              parameters: {
                repository: 'proompteng/lab',
                base: 'main',
                head: 'codex/demo',
                stage: 'implementation',
              },
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(calls.create).toEqual([
      {
        deliveryId: 'delivery-with-secrets',
        payload: {
          agentRef: { name: 'codex-agent' },
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job' },
          secrets: ['github-token', 'codex-auth'],
          parameters: {
            repository: 'proompteng/lab',
            base: 'main',
            head: 'codex/demo',
            stage: 'implementation',
          },
          policy: { secretBindingRef: 'codex-github-token' },
        },
        dryRun: null,
      },
    ])
  })

  it('forwards create_agent_run dryRun to the AgentRun API client layer', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-dry-run',
            dryRun: true,
            payload: {
              agentRef: { name: 'anypi-agent' },
              implementation: { text: 'Implement the requested change.' },
              runtime: { type: 'job' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(calls.create).toEqual([
      {
        deliveryId: 'delivery-dry-run',
        dryRun: 'true',
        payload: {
          agentRef: { name: 'anypi-agent' },
          implementation: { text: 'Implement the requested change.' },
          runtime: { type: 'job' },
        },
      },
    ])
  })

  it('rejects create_agent_run submissions that request secrets without a SecretBinding', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-missing-binding',
            payload: {
              agentRef: { name: 'codex-agent' },
              implementation: { text: 'Implement the requested change.' },
              runtime: { type: 'job' },
              secrets: ['github-token'],
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(create.json?.error?.code).toBe(-32602)
    expect(create.json?.error?.message).toContain('payload.policy.secretBindingRef is required')
    expect(calls.create).toEqual([])
  })

  it('rejects create_agent_run VCS credential requests without a SecretBinding', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-missing-vcs-binding',
            payload: {
              agentRef: { name: 'codex-agent' },
              implementation: { text: 'Implement the requested change.' },
              runtime: { type: 'job' },
              vcsRef: { name: 'github' },
              vcsPolicy: { required: true, mode: 'read-write' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(create.json?.error?.code).toBe(-32602)
    expect(create.json?.error?.message).toContain('payload.policy.secretBindingRef is required')
    expect(calls.create).toEqual([])
  })

  it('rejects create_agent_run VCS submissions without a repository parameter', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-missing-vcs-repository',
            payload: {
              agentRef: { name: 'codex-agent' },
              implementation: { text: 'Implement the requested change.' },
              runtime: { type: 'job' },
              policy: { secretBindingRef: 'codex-github-token' },
              vcsRef: { name: 'github' },
              vcsPolicy: { required: true, mode: 'read-write' },
              parameters: { head: 'codex/demo' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(create.json?.error?.code).toBe(-32602)
    expect(create.json?.error?.message).toContain('payload.parameters.repository is required')
    expect(calls.create).toEqual([])
  })

  it('rejects create_agent_run prompt parameters before calling the AgentRun API', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const create = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-prompt',
            payload: {
              agentRef: { name: 'codex-agent' },
              implementationSpecRef: { name: 'demo-spec' },
              runtime: { type: 'job' },
              parameters: { prompt: 'do the thing' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )

    expect(create.response.status).toBe(200)
    expect(create.json?.error?.code).toBe(-32602)
    expect(create.json?.error?.message).toContain('payload.parameters.prompt is not allowed')
    expect(calls.create).toEqual([])
  })

  it('defaults omitted runtime to job and forwards only HTTP Authorization headers for create_agent_run', async () => {
    const { service } = makeService()
    const { service: agentRunsService, calls } = makeAgentRunsService()

    const defaultRuntime = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-default-runtime',
            payload: {
              agentRef: { name: 'agy-ultra' },
              implementation: { text: 'Reply with AGY_READY.' },
              vcsPolicy: { mode: 'none' },
              authorization: 'Bearer spoofed-arg-token',
            },
          },
        },
      },
      { authorization: 'Bearer operator-header-token' },
      agentRunsService,
    )

    expect(defaultRuntime.response.status).toBe(200)
    expect(defaultRuntime.json?.error).toBeUndefined()
    expect(calls.create).toEqual([
      {
        deliveryId: 'delivery-default-runtime',
        dryRun: null,
        payload: {
          agentRef: { name: 'agy-ultra' },
          implementation: { text: 'Reply with AGY_READY.' },
          vcsPolicy: { mode: 'none' },
          authorization: 'Bearer spoofed-arg-token',
          runtime: { type: 'job' },
        },
      },
    ])
    expect(calls.createAuth).toEqual(['Bearer operator-header-token'])

    const unauth = await post(
      service,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_agent_run',
          arguments: {
            deliveryId: 'delivery-no-header',
            payload: {
              agentRef: { name: 'agy-ultra' },
              implementation: { text: 'Reply with AGY_READY.' },
              runtime: { type: 'workflow' },
            },
          },
        },
      },
      {},
      agentRunsService,
    )
    expect(unauth.response.status).toBe(200)
    expect(calls.create[1]).toMatchObject({
      deliveryId: 'delivery-no-header',
      payload: { runtime: { type: 'workflow' } },
    })
    expect(calls.createAuth[1]).toBeNull()
  })

  it('forwards authenticated operator bearer tokens through POST /mcp to POST /v1/agent-runs for agy-ultra and defaults only github VCS', async () => {
    const readYaml = (relativePath: string) =>
      parseAllDocuments(readFileSync(new URL(relativePath, import.meta.url), 'utf8')).map(
        (doc) => doc.toJS() as Record<string, unknown>,
      )
    const ultraDocs = readYaml('../../../../argocd/applications/agents/agy-ultra-agent.yaml')
    const ultraProvider = ultraDocs.find((doc) => doc.kind === 'AgentProvider')!
    const ultraAgent = ultraDocs.find((doc) => doc.kind === 'Agent')!
    const ultraSecretBinding = readYaml('../../../../argocd/applications/agents/agy-ultra-secretbinding.yaml')[0]!
    const codexSecretBinding = readYaml('../../../../argocd/applications/agents/codex-secretbinding.yaml')[0]!
    const githubVcsProvider = readYaml('../../../../argocd/applications/agents/codex-versioncontrolprovider.yaml')[0]!

    const recordsByDeliveryId = new Map<string, Record<string, unknown>>()
    const createdRuns = new Map<string, Record<string, unknown>>()
    const kube = {
      get: vi.fn(async (resource: string, name: string, namespace: string) => {
        if (namespace !== 'agents') return null
        if (resource === RESOURCE_MAP.Agent && name === 'agy-ultra') return ultraAgent
        if (resource === RESOURCE_MAP.AgentProvider && name === 'agy-ultra') return ultraProvider
        if (resource === RESOURCE_MAP.SecretBinding && name === 'agy-ultra-github-token') return ultraSecretBinding
        if (resource === RESOURCE_MAP.SecretBinding && name === 'codex-github-token') return codexSecretBinding
        if (resource === RESOURCE_MAP.VersionControlProvider && name === 'github') return githubVcsProvider
        if (resource === RESOURCE_MAP.AgentRun) return createdRuns.get(name) ?? null
        return null
      }),
      list: vi.fn(async () => ({ items: [] })),
      createManifest: vi.fn(async (manifest: string) => {
        const parsed = JSON.parse(manifest) as Record<string, unknown>
        const name = 'agy-ultra-mcp-1'
        const resource = {
          ...parsed,
          metadata: { ...(parsed.metadata as Record<string, unknown>), name, uid: 'uid-agy-ultra-mcp-1' },
          status: { phase: 'Pending' },
        }
        createdRuns.set(name, resource)
        return resource
      }),
    } as unknown as KubernetesClient

    const store = {
      ready: Promise.resolve(),
      close: async () => {},
      listAgentRuns: async () => [],
      getAgentRunByDeliveryId: async (deliveryId: string) => recordsByDeliveryId.get(deliveryId) ?? null,
      getAgentRunIdempotencyKey: async () => null,
      reserveAgentRunIdempotencyKey: async (input: {
        namespace: string
        agentName: string
        idempotencyKey: string
      }) => ({
        created: true,
        record: { ...input, agentRunName: null, agentRunUid: null, createdAt: new Date() },
      }),
      deleteAgentRunIdempotencyKey: async () => true,
      assignIdempotencyKey: async () => null,
      assignAgentRunIdempotencyKey: async () => null,
      createAgentRun: async (input: {
        agentName: string
        deliveryId: string
        provider: string
        status: string
        externalRunId: string | null
        payload: Record<string, unknown>
      }) => {
        const record = { id: 'record-agy-1', ...input, createdAt: new Date(), updatedAt: new Date() }
        recordsByDeliveryId.set(input.deliveryId, record)
        return record
      },
      createAuditEvent: async () => ({ id: 'audit-1' }),
    }

    const fakeAuthenticator = {
      review: async (token: string) => {
        if (token === 'operator-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'denied-token') {
          return {
            authenticated: true,
            username: 'oidc:viewer',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'unrelated-sa-token') {
          return {
            authenticated: true,
            username: 'system:serviceaccount:agents:codex-auto-ontology-runner',
            groups: ['system:serviceaccounts:agents'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'runner-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: [],
            extra: {},
            audiences: [STEERING_AUDIENCE],
            error: null,
          }
        }
        return { authenticated: false, username: null, groups: [], extra: {}, audiences: [], error: 'invalid token' }
      },
      checkResource: async (reviewIdentity: { username: string | null }) => reviewIdentity.username === 'oidc:greg',
    }

    const apiDeps = {
      storeFactory: () => store as never,
      kubeClient: kube,
      runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.ide-newton.ts.net/lab/agents-runner:pinned' } },
      authorizeWorkloadIsolatedSubmission: (
        request: Request,
        input: { namespace: string; providerName: string; kube: Pick<KubernetesClient, 'get'> },
      ) => authorizeWorkloadIsolatedSubmissionRequest(request, { ...input, authenticator: fakeAuthenticator }),
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (init?.redirect !== undefined) expect(request.redirect).toBe('error')
      return postAgentRunsHandler(request, apiDeps)
    })

    const callLive = async (args: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const response = await Effect.runPromise(
        pipe(
          handleMcpRequestEffect(
            new Request('http://agents.local/mcp', {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...headers },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'create_agent_run', arguments: args },
              }),
            }),
          ),
          Effect.provideService(MemoryNotesMcp, makeService().service),
          Effect.provide(AgentRunsMcpLive),
        ),
      )
      return response.json() as Promise<{
        result?: { structuredContent?: { ok?: boolean; result?: Record<string, unknown> } }
        error?: { code: number; message: string; data?: { status?: number } }
      }>
    }

    try {
      const basePayload = {
        namespace: 'agents',
        agentRef: { name: 'agy-ultra' },
        implementation: { text: 'Reply with AGY_READY.' },
        vcsPolicy: { required: false, mode: 'none' },
      }

      const dryRun = await callLive(
        { deliveryId: 'agy-dry-1', dryRun: true, payload: basePayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(dryRun.error).toBeUndefined()
      expect(dryRun.result?.structuredContent?.result).toMatchObject({
        ok: true,
        dryRun: true,
        providerName: 'agy-ultra',
        resolvedWorkloadImage: 'registry.ide-newton.ts.net/lab/agents-runner:pinned',
        resource: { spec: { runtime: { type: 'job' } } },
      })

      const created = await callLive(
        { deliveryId: 'agy-live-1', payload: basePayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(created.error).toBeUndefined()
      expect(created.result?.structuredContent?.result).toMatchObject({
        ok: true,
        agentRun: { id: 'record-agy-1', deliveryId: 'agy-live-1', externalRunId: 'agy-ultra-mcp-1' },
      })

      const replayAuthed = await callLive(
        { deliveryId: 'agy-live-1', payload: basePayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(replayAuthed.error).toBeUndefined()
      expect(replayAuthed.result?.structuredContent?.result).toMatchObject({
        ok: true,
        idempotent: true,
        agentRun: { id: 'record-agy-1' },
      })

      const unauth = await callLive({ deliveryId: 'agy-unauth-1', dryRun: true, payload: basePayload })
      expect(unauth.error).toMatchObject({ code: -32000, data: { status: 401 } })
      expect(unauth.error?.message).toContain(
        'Kubernetes bearer token required to submit workload-isolated provider agy-ultra',
      )

      const unauthReplay = await callLive({ deliveryId: 'agy-live-1', payload: basePayload })
      expect(unauthReplay.error).toMatchObject({ code: -32000, data: { status: 401 } })

      for (const badToken of ['denied-token', 'unrelated-sa-token', 'runner-token']) {
        const denied = await callLive(
          { deliveryId: `agy-deny-${badToken}`, dryRun: true, payload: basePayload },
          { authorization: `Bearer ${badToken}` },
        )
        expect(denied.error).toMatchObject({ code: -32000, data: { status: 403 } })
      }

      const imageOverride = await callLive(
        {
          deliveryId: 'agy-bad-image',
          dryRun: true,
          payload: { ...basePayload, workload: { image: 'alpine:3.20' } },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(imageOverride.error).toMatchObject({ code: -32000, data: { status: 403 } })

      const workflowOverride = await callLive(
        {
          deliveryId: 'agy-bad-runtime',
          dryRun: true,
          payload: { ...basePayload, runtime: { type: 'workflow' }, workflow: { steps: [{ name: 'step-1' }] } },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(workflowOverride.error).toMatchObject({ code: -32000, data: { status: 403 } })

      const githubPayload = {
        namespace: 'agents',
        agentRef: { name: 'agy-ultra' },
        implementation: { text: 'Open a bounded PR for proompteng/lab.' },
        parameters: { repository: 'proompteng/lab' },
        vcsRef: { name: 'github' },
        vcsPolicy: { required: true, mode: 'read-write' },
      }
      const vcsDefaultDryRun = await callLive(
        { deliveryId: 'agy-vcs-default-dry', dryRun: true, payload: githubPayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsDefaultDryRun.error).toBeUndefined()
      expect(vcsDefaultDryRun.result?.structuredContent?.result).toMatchObject({
        ok: true,
        dryRun: true,
        providerName: 'agy-ultra',
        policy: { secretBindingRef: 'agy-ultra-github-token', requiredSecrets: ['github-token'] },
        resource: { spec: { runtime: { type: 'job' }, vcsRef: { name: 'github' } } },
      })

      const vcsDefaultCreate = await callLive(
        { deliveryId: 'agy-vcs-default-live', payload: githubPayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsDefaultCreate.error).toBeUndefined()
      expect(vcsDefaultCreate.result?.structuredContent?.result).toMatchObject({
        ok: true,
        agentRun: { deliveryId: 'agy-vcs-default-live', externalRunId: 'agy-ultra-mcp-1' },
      })

      const vcsDefaultReplay = await callLive(
        { deliveryId: 'agy-vcs-default-live', payload: githubPayload },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsDefaultReplay.error).toBeUndefined()
      expect(vcsDefaultReplay.result?.structuredContent?.result).toMatchObject({ ok: true, idempotent: true })

      const vcsDefaultUnauth = await callLive({
        deliveryId: 'agy-vcs-default-live',
        payload: githubPayload,
      })
      expect(vcsDefaultUnauth.error).toMatchObject({ code: -32000, data: { status: 401 } })

      const vcsBadRepo = await callLive(
        {
          deliveryId: 'agy-vcs-bad-repo',
          dryRun: true,
          payload: { ...githubPayload, parameters: { repository: 'other/repo' } },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsBadRepo.error).toMatchObject({ code: -32000, data: { status: 403 } })
      expect(vcsBadRepo.error?.message).toContain('not allowed')

      const vcsMissingRepo = await callLive(
        {
          deliveryId: 'agy-vcs-missing-repo',
          dryRun: true,
          payload: { ...githubPayload, parameters: {} },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsMissingRepo.error?.code).toBe(-32602)
      expect(vcsMissingRepo.error?.message).toContain('payload.parameters.repository is required')

      const vcsNonGithub = await callLive(
        {
          deliveryId: 'agy-vcs-gitlab',
          dryRun: true,
          payload: { ...githubPayload, vcsRef: { name: 'gitlab' } },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsNonGithub.error?.code).toBe(-32602)
      expect(vcsNonGithub.error?.message).toContain('payload.policy.secretBindingRef is required')

      const vcsOtherNamespace = await callLive(
        {
          deliveryId: 'agy-vcs-other-ns',
          dryRun: true,
          payload: { ...githubPayload, namespace: 'other' },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsOtherNamespace.error?.code).toBe(-32602)
      expect(vcsOtherNamespace.error?.message).toContain('payload.policy.secretBindingRef is required')

      const vcsWithSecrets = await callLive(
        {
          deliveryId: 'agy-vcs-secrets',
          dryRun: true,
          payload: { ...githubPayload, secrets: ['github-token'] },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsWithSecrets.error?.code).toBe(-32602)
      expect(vcsWithSecrets.error?.message).toContain('payload.policy.secretBindingRef is required')

      const vcsOtherAgent = await callLive(
        {
          deliveryId: 'agy-vcs-codex-agent',
          dryRun: true,
          payload: { ...githubPayload, agentRef: { name: 'codex-agent' } },
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsOtherAgent.error?.code).toBe(-32602)
      expect(vcsOtherAgent.error?.message).toContain('payload.policy.secretBindingRef is required')

      const vcsCodexBinding = await callLive(
        {
          deliveryId: 'agy-vcs-codex-binding',
          dryRun: true,
          secretBindingRef: 'codex-github-token',
          payload: githubPayload,
        },
        { authorization: 'Bearer operator-token' },
      )
      expect(vcsCodexBinding.error).toMatchObject({ code: -32000, data: { status: 403 } })
      expect(vcsCodexBinding.error?.message).toContain('does not include subject Agent/agy-ultra')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('returns JSON-RPC tool errors when the underlying service fails', async () => {
    const failing: MemoryNotesMcpService = {
      persist: () => Effect.fail(new Error('persist failed')),
      retrieve: () => Effect.fail(new Error('retrieve failed')),
    }

    const persist = await post(failing, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'persist_memory', arguments: { content: 'hello world' } },
    })
    expect(persist.response.status).toBe(200)
    expect(persist.json?.error?.code).toBe(-32000)
    expect(persist.json?.error?.message).toContain('persist failed')

    const retrieve = await post(failing, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'retrieve_memory', arguments: { query: 'hello' } },
    })
    expect(retrieve.response.status).toBe(200)
    expect(retrieve.json?.error?.code).toBe(-32000)
    expect(retrieve.json?.error?.message).toContain('retrieve failed')
  })

  it('handles batches with mixed successes and failures', async () => {
    const failing: MemoryNotesMcpService = {
      persist: () => Effect.fail(new Error('persist failed')),
      retrieve: () => Effect.fail(new Error('retrieve failed')),
    }

    const batch = await post(
      failing,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'persist_memory', arguments: { content: 'hello world' } },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'retrieve_memory', arguments: { query: 'hello' } },
        },
      ],
      { 'Mcp-Session-Id': 'session-1' },
    )
    expect(batch.response.status).toBe(200)
    expect(batch.response.headers.get('Mcp-Session-Id')).toBe('session-1')
    expect(Array.isArray(batch.json)).toBe(true)
    expect(batch.json?.map((item: { id: number }) => item.id)).toEqual([1, 2, 3])
    expect(batch.json?.find((item: { id: number }) => item.id === 1)?.result?.serverInfo?.name).toBe(
      'agents-control-plane',
    )
    expect(batch.json?.find((item: { id: number }) => item.id === 2)?.error?.code).toBe(-32000)
    expect(batch.json?.find((item: { id: number }) => item.id === 3)?.error?.code).toBe(-32000)
  })
})
