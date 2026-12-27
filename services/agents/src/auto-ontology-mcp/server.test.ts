import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it, vi } from 'vitest'

import { McpRunIdentityError } from '../server/mcp-run-identity'
import { createObservabilityClient } from './observability'
import { createAutoOntologyGatewayHandler } from './server'
import { createAutoOntologyUpstream } from './upstream'

const gatewayUrl = new URL('http://gateway.test/mcp')
const apiUrl = new URL('http://frontend.auto-ontology.svc.cluster.local:3000')
const apiToken = 'auto_ontology_test'

const fixture = (
  overrides: Partial<Parameters<typeof createAutoOntologyUpstream>[0]> = {},
  serviceAccount = 'catalog-only',
) => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    expect(url.origin).toBe(apiUrl.origin)
    if (url.pathname === '/api/health') {
      expect(headers.has('x-api-key')).toBe(false)
    } else {
      expect(headers.get('x-api-key')).toBe(apiToken)
    }
    expect(headers.has('authorization')).toBe(false)
    expect(init?.redirect).toBe('error')
    calls.push({
      method,
      path: url.pathname + url.search,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    })
    if (url.pathname === '/api/health') return Response.json({ status: 'ok', postgres: { status: 'ok' } })
    if (url.pathname === '/api/semantic-compilation/status') return Response.json({ calculated: true })
    if (url.pathname === '/api/datasources/dbs') return Response.json({ data: [{ id: 'db-1', name: 'warehouse' }] })
    if (url.pathname === '/api/terms/revenue-v1') {
      return Response.json({ data: { id: 'revenue-v1', name: 'Net Revenue', description: 'Revenue less refunds.' } })
    }
    if (url.pathname === '/api/chat/completions') {
      expect(headers.get('accept')).toBe('text/event-stream')
      return new Response(
        ': ping\r\n\r\ndata: {"type":"step","label":"Querying"}\r\n\r\n' +
          'data: {"type":"result","answer":{"response":"One café","sql_code":"SELECT 1","sql_response_from_db":["[{\\"count\\":1}]"]}}\r\n\r\n' +
          'data: [DONE]\r\n\r\n',
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      )
    }
    return Response.json({ data: [], count: 0 })
  })
  const verify = vi.fn(async (token: string) => {
    if (token !== 'runner-token') throw new McpRunIdentityError(403, 'identity_denied')
    return { agentRun: 'test-run', agentRunUid: 'test-uid', namespace: 'agents', serviceAccount }
  })
  const upstream = createAutoOntologyUpstream({
    url: apiUrl,
    token: apiToken,
    maxResponseBytes: 1024,
    timeoutMs: 1000,
    chatTimeoutMs: 1000,
    fetch,
    ...overrides,
  })
  const observeQuestionCall = vi.fn()
  const query = vi.fn(async (input: URL, _init?: RequestInit) =>
    Response.json(
      input.pathname === '/api/search' ? { traces: [{ traceID: 'BCD' }] } : { status: 'success', data: [] },
    ),
  )
  const handler = createAutoOntologyGatewayHandler({
    verify,
    upstream,
    observability: createObservabilityClient(query),
    canReadObservability: ({ serviceAccount }) => ['codex-triage', 'google-triage'].includes(serviceAccount),
    maxRequestBytes: 1024,
    observeQuestionCall,
  })
  const client = new Client({ name: 'fixture', version: '1' })
  const transport = new StreamableHTTPClientTransport(gatewayUrl, {
    fetch: (input, init) => handler(new Request(input, init)),
    requestInit: { headers: { authorization: 'Bearer runner-token' } },
  })
  return { calls, fetch, verify, query, handler, client, transport, upstream, observeQuestionCall }
}

const mcpRequest = (body: string | ReadableStream<Uint8Array>, overrides: HeadersInit = {}) => {
  const headers = new Headers({
    authorization: 'Bearer runner-token',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  })
  new Headers(overrides).forEach((value, key) => headers.set(key, value))
  const init = { method: 'POST', headers, body, duplex: 'half' as const }
  return new Request(gatewayUrl, init)
}

const exposedTools = [
  'check_readiness',
  'search_terms',
  'get_term',
  'get_term_columns',
  'get_term_sql_attributes',
  'get_sql_attribute',
  'describe_table',
  'list_acronyms',
  'list_rules',
  'list_custom_analyses',
  'check_answerable',
  'ask_question',
]

describe('Auto Ontology Streamable HTTP gateway', () => {
  it('reports only linked cross-service spans from a Tempo trace', async () => {
    const { client, transport, query } = fixture({}, 'codex-triage')
    const resource = (service: string, namespace: string, spans: { spanId: string; parentSpanId?: string }[]) => ({
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: service } },
          { key: 'k8s.namespace.name', value: { stringValue: namespace } },
        ],
      },
      scopeSpans: [{ spans }],
    })
    const trace = {
      resourceSpans: [
        resource('tengri', 'tengri', [
          { spanId: 'root' },
          { spanId: 'local', parentSpanId: 'root' },
          { spanId: 'conflict' },
        ]),
        resource('ofz', 'ofz', [
          { spanId: 'remote', parentSpanId: 'local' },
          { spanId: 'remote', parentSpanId: 'local' },
          { spanId: 'remote2', parentSpanId: 'root' },
          { spanId: 'unlinked', parentSpanId: 'absent' },
          { spanId: 'ambiguous', parentSpanId: 'conflict' },
        ]),
        resource('another-service', 'other', [{ spanId: 'conflict' }]),
      ],
    }
    query.mockResolvedValueOnce(Response.json({ trace }))
    await client.connect(transport)
    try {
      const result = await client.callTool(
        {
          name: 'get_trace',
          arguments: { trace_id: 'ab'.repeat(16), start: '2026-12-03T00:00:00Z', end: '2026-12-03T00:10:00Z' },
        },
        CallToolResultSchema,
      )
      expect(result.structuredContent).toMatchObject({
        result: { trace },
        observed_service_dependencies: {
          links: [
            {
              source: { name: 'tengri', namespace: 'tengri' },
              target: { name: 'ofz', namespace: 'ofz' },
              linked_spans: 2,
            },
          ],
          truncated: false,
        },
      })
    } finally {
      await client.close()
    }
  })

  it('joins the catalog and LGTM in one MCP session for an authorized triage identity', async () => {
    const { client, transport, query } = fixture({}, 'codex-triage')
    const start = '2026-12-03T00:00:00.000Z'
    const end = '2026-12-03T00:10:00.000Z'
    const window = { start, end }
    await client.connect(transport)
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
        ...exposedTools,
        'fleet_signal_coverage',
        'pod_signal_coverage',
        'query_metrics',
        'query_logs',
        'search_traces',
        'get_trace',
        'query_trace_metrics',
        'discover_telemetry',
        'inspect_alerting',
        'find_dashboards',
      ])
      const call = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args }, CallToolResultSchema)
      expect((await call('check_readiness')).structuredContent).toMatchObject({ ready: true })
      for (const [name, args, source, path, params] of [
        ['query_metrics', { query: 'up', at: end }, 'mimir', '/prometheus/api/v1/query', { query: 'up', time: end }],
        [
          'query_metrics',
          { query: 'up', ...window, step_seconds: 30 },
          'mimir',
          '/prometheus/api/v1/query_range',
          { step: '30', start },
        ],
        [
          'query_logs',
          { query: '{namespace="kafka"} |= "x&end=0"', ...window },
          'loki',
          '/loki/api/v1/query_range',
          { query: '{namespace="kafka"} |= "x&end=0"', end, limit: '25' },
        ],
        [
          'search_traces',
          { query: '{ resource.service.name = "Restate" }', ...window },
          'tempo',
          '/api/search',
          { start: '1796256000', end: '1796256600' },
        ],
        ['get_trace', { trace_id: 'AB'.repeat(16), ...window }, 'tempo', '/api/v2/traces/' + 'ab'.repeat(16), {}],
        [
          'query_trace_metrics',
          { query: '{} | rate()', ...window, step_seconds: 30 },
          'tempo',
          '/api/metrics/query_range',
          { step: '30s' },
        ],
        [
          'discover_telemetry',
          { source: 'tempo', label: 'resource.service.name', ...window },
          'tempo',
          '/api/v2/search/tag/resource.service.name/values',
          {},
        ],
        [
          'discover_telemetry',
          { source: 'mimir', label: 'job', selector: '{namespace="agents"}', ...window },
          'mimir',
          '/prometheus/api/v1/label/job/values',
          { 'match[]': '{namespace="agents"}' },
        ],
        ['discover_telemetry', { source: 'loki', ...window }, 'loki', '/loki/api/v1/labels', { start, end }],
        [
          'inspect_alerting',
          { view: 'rules', rule_group: 'ceph-performance.rules' },
          'mimir',
          '/prometheus/api/v1/rules',
          { 'rule_group[]': 'ceph-performance.rules' },
        ],
        [
          'inspect_alerting',
          { view: 'alerts', label: 'namespace', value: 'rook-ceph' },
          'alertmanager',
          '/alertmanager/api/v2/alerts',
          { filter: 'namespace="rook-ceph"' },
        ],
        ['inspect_alerting', { view: 'groups' }, 'alertmanager', '/alertmanager/api/v2/alerts/groups', {}],
        ['inspect_alerting', { view: 'silences' }, 'alertmanager', '/alertmanager/api/v2/silences', {}],
        ['find_dashboards', { title: 'CI Build' }, 'grafana', '/grafana/api/search', { query: 'CI Build' }],
        ['find_dashboards', { uid: 'ci-build-performance' }, 'grafana', '/api/dashboards/uid/ci-build-performance', {}],
      ] as const) {
        expect(await call(name, args)).toMatchObject({
          structuredContent: {
            source,
            path,
            grafana_url: expect.stringContaining('https://grafana.ide-newton.ts.net/'),
            result: name === 'search_traces' ? { traces: [{ traceID: 'bcd'.padStart(32, '0') }] } : { data: [] },
          },
        })
        const [url, init] = query.mock.lastCall!
        expect(url.origin).toBe('http://agents-observability-query.agents.svc.cluster.local:8080')
        expect(url.pathname).toBe(path)
        expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
        expect(init?.headers).toBeUndefined()
        expect(Object.fromEntries(url.searchParams)).toMatchObject(params)
      }
      for (const [name, args] of [
        ['get_trace', { trace_id: '../../../health', ...window }],
        ['find_dashboards', { uid: '../search' }],
        ['query_logs', { query: '{}', ...window, end: '2026-12-05T00:00:00Z' }],
        ['query_metrics', { query: 'up', ...window, step_seconds: 1 }],
        ['query_trace_metrics', { query: '{} | rate()', ...window, step_seconds: 1 }],
        ['discover_telemetry', { source: 'tempo', label: '../search', ...window }],
        ['inspect_alerting', { view: 'silences', label: 'namespace' }],
      ] as const) {
        expect(await call(name, args)).toMatchObject({ isError: true, structuredContent: { error: 'argument_denied' } })
      }
      expect(query).toHaveBeenCalledTimes(15)
      query.mockResolvedValueOnce(new Response('private response', { status: 503 }))
      const failure = await call('find_dashboards')
      expect(failure).toMatchObject({ isError: true, structuredContent: { error: 'telemetry_http_error' } })
      expect(JSON.stringify(failure)).not.toContain('private response')
      query.mockResolvedValueOnce(Response.json({ oversized: 'x'.repeat(256 * 1024) }))
      expect(await call('find_dashboards')).toMatchObject({
        isError: true,
        structuredContent: { error: 'telemetry_response_too_large' },
      })
    } finally {
      await client.close()
    }
  })

  it('reports fleet coverage using the real labels and preserves source errors', async () => {
    const { client, transport, query } = fixture({}, 'codex-triage')
    query.mockImplementation(async (url) => {
      if (url.pathname.startsWith('/loki/')) return new Response('Unavailable', { status: 503 })
      if (url.pathname === '/api/v2/search/tag/resource.k8s.namespace.name/values') {
        return Response.json({ metrics: {}, tagValues: [{ value: 'bayn' }] })
      }
      if (url.pathname === '/api/v2/search/tag/span.k8s.namespace.name/values') {
        return Response.json({ metrics: {}, tagValues: [{ value: 'agents' }] })
      }
      if (url.pathname === '/api/v2/search/tag/resource.service.name/values') return Response.json({ metrics: {} })
      return Response.json({ status: 'success', data: ['torghut', 'agents', 'agents'] })
    })
    await client.connect(transport)
    try {
      const args = { start: '2026-12-03T00:00:00Z', end: '2026-12-03T02:00:00Z' }
      const result = await client.callTool({ name: 'fleet_signal_coverage', arguments: args }, CallToolResultSchema)
      expect(result.structuredContent).toMatchObject({
        ...args,
        observations: {
          pod_metrics: { source: 'mimir', values: ['agents', 'torghut'] },
          scrape_targets: { source: 'mimir', values: ['agents', 'torghut'] },
          log_namespaces: { error: 'telemetry_http_error' },
          trace_namespaces: { source: 'tempo', values: ['bayn'] },
          trace_span_namespaces: { source: 'tempo', values: ['agents'] },
          trace_services: { source: 'tempo', values: [] },
        },
      })
      expect(query.mock.calls.map(([url]) => url.searchParams.get('match[]')).filter(Boolean)).toEqual([
        'kube_pod_info',
        'up',
      ])
      expect(result.structuredContent).not.toHaveProperty('trace_identity')
    } finally {
      await client.close()
    }
  })

  it('counts service versions with and without Pod UID tags and surfaces incomplete Tempo responses', async () => {
    const { client, transport, query } = fixture({}, 'codex-triage')
    const args = { start: '2026-12-03T00:00:00Z', end: '2026-12-03T00:15:00Z' }
    const row = (name: string, version: string, spans: number, namespace?: string) => ({
      labels: Object.entries({
        'resource.service.name': name,
        'resource.service.version': version,
        ...(namespace && { 'resource.service.namespace': namespace }),
        'span.private_payload': 'private value',
      }).map(([key, stringValue]) => ({ key, value: { stringValue } })),
      value: spans,
    })
    let status: 'COMPLETE' | 'PARTIAL' = 'COMPLETE'
    query.mockImplementation(async (url) => {
      if (url.pathname !== '/api/metrics/query') return Response.json({ data: [] })
      const traceql = url.searchParams.get('q') ?? ''
      if (traceql.includes('resource.k8s.pod.uid != nil || span.k8s.pod.uid != nil'))
        return Response.json({ status, metrics: {}, series: [row('tengri-bff', 'new', 11, 'tengri')] })
      return Response.json({
        metrics: {},
        series: [row('tengri-bff', 'old', 19, 'tengri'), row('codex-app-server', 'desktop', 30)],
      })
    })
    await client.connect(transport)
    try {
      const call = () => client.callTool({ name: 'fleet_signal_coverage', arguments: args }, CallToolResultSchema)
      const result = await call()
      expect(result.structuredContent).toMatchObject({
        trace_identity: {
          with_pod_uid: {
            services: [{ service: 'tengri-bff', service_namespace: 'tengri', service_version: 'new', spans: 11 }],
          },
          without_pod_uid: {
            services: [
              { service: 'codex-app-server', service_namespace: null, service_version: 'desktop', spans: 30 },
              { service: 'tengri-bff', service_namespace: 'tengri', service_version: 'old', spans: 19 },
            ],
          },
        },
      })
      expect(JSON.stringify(result)).not.toContain('private value')
      const traceQueries = query.mock.calls.map(([url]) => url).filter((url) => url.pathname === '/api/metrics/query')
      expect(traceQueries).toHaveLength(2)
      expect(traceQueries[1]?.searchParams.get('q')).toContain('resource.k8s.pod.uid = nil && span.k8s.pod.uid = nil')
      for (const url of traceQueries) {
        expect(url.searchParams.get('q')).toContain(
          'by(resource.service.name,resource.service.namespace,resource.service.version)',
        )
        expect(url.searchParams.get('start')).toBe(args.start)
        expect(url.searchParams.get('end')).toBe(args.end)
      }
      status = 'PARTIAL'
      expect((await call()).structuredContent).toMatchObject({
        trace_identity: { with_pod_uid: { error: 'telemetry_partial_response' }, without_pod_uid: { source: 'tempo' } },
      })
    } finally {
      await client.close()
    }
  })

  it('checks exact Pod telemetry while keeping empty, failed and observed signals distinct', async () => {
    const { client, transport, query } = fixture({}, 'codex-triage')
    const trace = 'dbd8c9492baf43f7a16961c7b3ffe54b'
    const args = {
      namespace: 'agents',
      pod: 'agents-controller-123',
      pod_uid: '30593454-a2df-4b21-a94b-f97d0b89305b',
      start: '2026-12-03T00:00:00Z',
      end: '2026-12-03T00:12:00Z',
    }
    query.mockImplementation(async (url) => {
      if (url.pathname === '/api/search')
        return Response.json({ traces: [{ traceID: trace, rootTraceName: 'private' }] })
      if (url.pathname === '/loki/api/v1/query') return new Response('private', { status: 503 })
      const expr = url.searchParams.get('query') ?? ''
      if (expr.includes('container_memory_working_set_bytes')) return new Response('private', { status: 503 })
      const sample =
        expr.includes('kube_pod_info') || expr.includes('container_cpu_usage_seconds_total')
          ? [{ value: [0, '24'] }]
          : []
      return Response.json({ status: 'success', data: { resultType: 'vector', result: sample } })
    })
    await client.connect(transport)
    try {
      const call = (argumentsValue: Record<string, unknown>) =>
        client.callTool({ name: 'pod_signal_coverage', arguments: argumentsValue }, CallToolResultSchema)
      const result = await call(args)
      expect(result.structuredContent).toMatchObject({
        ...args,
        observations: {
          pod_state_samples: { source: 'mimir', state: 'observed', count: 24 },
          scrape_target_samples: { source: 'mimir', state: 'empty', count: 0 },
          log_lines: { state: 'unavailable', error: 'telemetry_http_error' },
          pod_tagged_traces: { source: 'tempo', state: 'observed', trace_ids: [trace.padStart(32, '0')] },
          pod_cpu_samples: { source: 'mimir', state: 'observed', count: 24 },
          pod_memory_samples: { state: 'unavailable', error: 'telemetry_http_error' },
        },
      })
      expect(JSON.stringify(result)).not.toContain('private')
      const queries = query.mock.calls.map(([url]) => url.searchParams.get('query') ?? url.searchParams.get('q'))
      expect(queries).toContain(
        'sum(count_over_time(kube_pod_info{namespace="agents",pod="agents-controller-123"}[720000ms]))',
      )
      expect(queries[3]).toContain('span.k8s.namespace.name = "agents" && span.k8s.pod.name = "agents-controller-123"')
      expect(queries[3]).toContain(`resource.k8s.pod.uid = "${args.pod_uid}"`)
      expect(queries[3]).toContain(`span.k8s.pod.uid = "${args.pod_uid}"`)
      expect(queries).toContain(
        `sum(count_over_time(container_cpu_usage_seconds_total{namespace="agents",pod="agents-controller-123",job="kubelet-cadvisor",id=~"/kubepods/(?:[^/]+/)*pod${args.pod_uid}"}[720000ms]))`,
      )
      expect(await call({ ...args, pod: 'unsafe"}' })).toMatchObject({
        isError: true,
        structuredContent: { error: 'argument_denied' },
      })
      expect(query).toHaveBeenCalledTimes(6)
      const staticHash = 'c8810b33353a8f7a029da17a74cf5643'
      const mirror = await call({ ...args, static_pod_config_hash: staticHash })
      expect(mirror.structuredContent).toMatchObject({ static_pod_config_hash: staticHash })
      const mirrorQueries = query.mock.calls
        .slice(6)
        .map(([url]) => url.searchParams.get('query') ?? url.searchParams.get('q'))
      expect(mirrorQueries[4]).toContain(`pod${staticHash}"`)
      expect(mirrorQueries[3]).toContain(`resource.k8s.pod.uid = "${args.pod_uid}"`)
    } finally {
      await client.close()
    }
  })

  it('denies direct telemetry calls from a catalog-only identity', async () => {
    const { client, transport, query } = fixture()
    await client.connect(transport)
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(exposedTools)
      expect(await client.callTool({ name: 'find_dashboards', arguments: {} }, CallToolResultSchema)).toMatchObject({
        isError: true,
        structuredContent: { error: 'tool_not_exposed' },
      })
      expect(query).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('answers exact glossary definitions with one authenticated GET per call and no model request', async () => {
    const { client, transport, calls, observeQuestionCall } = fixture()
    await client.connect(transport)
    try {
      const call = (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args }, CallToolResultSchema)
      expect((await call('check_answerable', { term_id: 'revenue-v1' })).structuredContent).toMatchObject({
        answerable: true,
        source: 'catalog',
        term: { id: 'revenue-v1' },
      })
      expect((await call('ask_question', { term_id: 'revenue-v1' })).structuredContent).toMatchObject({
        answer: 'Revenue less refunds.',
        sql: '',
        rows: [],
        source: 'catalog',
      })
      await expect(call('ask_question', { term_id: 'revenue-v1', question: 'ambiguous' })).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: 'argument_denied' },
      })
      expect(calls).toEqual(Array(2).fill({ method: 'GET', path: '/api/terms/revenue-v1' }))
      expect(observeQuestionCall.mock.calls.map(([event]) => event.outcome)).toEqual(['success', 'success'])
    } finally {
      await client.close()
    }
  })

  it('reports a sustained model outage without leaking the SSE body or retrying catalog calls', async () => {
    const fetch = vi.fn(async (input: URL | RequestInfo) => {
      if (input instanceof URL && input.pathname === '/api/terms/revenue-v1')
        return Response.json({ data: { id: 'revenue-v1', description: 'Revenue' } })
      return new Response('data: {"type":"error","error_type":"UpstreamModelError","message":"private host"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const { client, transport, observeQuestionCall } = fixture({ chatTimeoutMs: 5000, fetch })
    await client.connect(transport)
    try {
      const call = (args: Record<string, string>) =>
        client.callTool({ name: 'ask_question', arguments: args }, CallToolResultSchema)
      for (let i = 0; i < 2; i++) {
        const result = await call({ question: 'private question' })
        expect(result).toMatchObject({
          isError: true,
          structuredContent: { error: 'upstream_model_unavailable', retryAfterSeconds: expect.any(Number) },
        })
        expect(JSON.stringify(result)).not.toContain('private')
      }
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(observeQuestionCall).toHaveBeenCalledTimes(2)
      expect(observeQuestionCall).toHaveBeenCalledWith({
        tool: 'ask_question',
        outcome: 'error',
        errorCode: 'upstream_model_unavailable',
        durationMs: expect.any(Number),
      })
      expect((await call({ term_id: 'revenue-v1' })).structuredContent).toMatchObject({
        source: 'catalog',
        answer: 'Revenue',
      })
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally {
      await client.close()
    }
  })

  it('emits one timeout observation without retaining the question or token', async () => {
    const { client, transport, observeQuestionCall } = fixture({
      chatTimeoutMs: 20,
      fetch: async () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }),
    })
    await client.connect(transport)
    try {
      const result = await client.callTool(
        { name: 'ask_question', arguments: { question: 'private question' } },
        CallToolResultSchema,
      )
      expect(result).toMatchObject({ isError: true, structuredContent: { error: 'upstream_timeout' } })
      expect(observeQuestionCall).toHaveBeenCalledTimes(1)
      expect(observeQuestionCall).toHaveBeenCalledWith({
        tool: 'ask_question',
        outcome: 'timeout',
        errorCode: 'upstream_timeout',
        durationMs: expect.any(Number),
      })
    } finally {
      await client.close()
    }
  })

  it('distinguishes HTTP auth rejection from stream failure without logging the response', async () => {
    const fetch = vi.fn(async () => new Response('private credentials', { status: 401 }))
    const { client, transport, observeQuestionCall } = fixture({ fetch })
    await client.connect(transport)
    try {
      const result = await client.callTool(
        { name: 'ask_question', arguments: { question: 'private question' } },
        CallToolResultSchema,
      )
      expect(result).toMatchObject({ isError: true, structuredContent: { error: 'upstream_http_error' } })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(observeQuestionCall.mock.calls).toEqual([
        [
          {
            tool: 'ask_question',
            outcome: 'error',
            errorCode: 'upstream_http_error',
            httpStatus: 401,
            durationMs: expect.any(Number),
          },
        ],
      ])
      expect(JSON.stringify(result)).not.toContain('private')
    } finally {
      await client.close()
    }
  })

  it('advertises only curated read-only tools and uses the pinned REST paths and argument shapes', async () => {
    const { client, transport, calls, verify } = fixture()
    await client.connect(transport)
    try {
      const { tools } = await client.listTools()
      expect(tools.map(({ name }) => name)).toEqual(exposedTools)
      for (const tool of tools) {
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
        expect(tool.inputSchema.additionalProperties).toBe(false)
      }
      const call = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args }, CallToolResultSchema)
      expect((await call('check_readiness')).structuredContent).toEqual({
        ready: true,
        semantic_layer_built: true,
        catalog_present: true,
        databases: ['warehouse'],
      })
      await call('search_terms', { query: 'net & gross', skip: 5, limit: 2 })
      await call('get_term', { term_id: 'term-1' })
      await call('get_term_columns', { term_id: 'term-1' })
      await call('get_term_sql_attributes', { term_id: 'term-1', skip: 25 })
      await call('get_sql_attribute', { attr_id: 'att-1' })
      await call('describe_table', { table_id: 'table-1', limit: 1 })
      await call('list_acronyms')
      await call('list_rules', { query: 'test' })
      await call('list_custom_analyses')
      await call('check_answerable', { question: 'What is net revenue?', max_distance: 0.5 })
      const answer = await call('ask_question', { question: 'What is net revenue?', evidence: 'Use USD' })
      expect(answer.structuredContent).toEqual({
        answer: 'One café',
        sql: 'SELECT 1',
        rows: [{ count: 1 }],
        row_count: 1,
        truncated: false,
      })
      expect(calls).toEqual([
        { method: 'GET', path: '/api/semantic-compilation/status' },
        { method: 'GET', path: '/api/datasources/dbs' },
        { method: 'GET', path: '/api/terms?skip=5&limit=2&query=net+%26+gross' },
        { method: 'GET', path: '/api/terms/term-1' },
        { method: 'GET', path: '/api/terms/term-1/column-attributes?limit=25' },
        { method: 'GET', path: '/api/terms/term-1/sql-attributes?skip=25&limit=25' },
        { method: 'GET', path: '/api/sql-attributes/att-1' },
        { method: 'GET', path: '/api/exploration/tables/table-1/details?limit=1' },
        { method: 'GET', path: '/api/acronyms' },
        { method: 'GET', path: '/api/rules?limit=25&query=test' },
        { method: 'GET', path: '/api/custom-analyses?limit=25' },
        {
          method: 'POST',
          path: '/api/question-entity-coverage',
          body: { question: 'What is net revenue?', max_distance: 0.5 },
        },
        {
          method: 'POST',
          path: '/api/chat/completions',
          body: { question: 'What is net revenue?', evidence: 'Use USD' },
        },
      ])
      expect(verify).toHaveBeenCalledWith('runner-token')
      expect(verify.mock.calls.length).toBeGreaterThan(exposedTools.length)
    } finally {
      await client.close()
    }
  })

  it('denies mutation tools, unsafe IDs, unexpected arguments and invalid pagination before sending HTTP', async () => {
    const { client, transport, fetch } = fixture()
    await client.connect(transport)
    try {
      for (const [name, args, code] of [
        ['delete_term', {}, 'tool_not_exposed'],
        ['constructor', {}, 'tool_not_exposed'],
        ['get_term', { term_id: '..' }, 'argument_denied'],
        ['get_term', { term_id: 'x%2f..' }, 'argument_denied'],
        ['get_term', { term_id: 'x/../../connections' }, 'argument_denied'],
        ['get_term', { term_id: 'valid', url: 'https://example.com' }, 'argument_denied'],
        ['search_terms', { limit: 101 }, 'argument_denied'],
        ['search_terms', { limit: '25' }, 'argument_denied'],
        ['ask_question', { question: 'Read data', conversation_id: 'persist-it' }, 'argument_denied'],
        ['ask_question', { question: 'Read data', target_db: 'other' }, 'argument_denied'],
        ['ask_question', { question: ' ' }, 'argument_denied'],
      ] as const) {
        const result = await client.callTool({ name, arguments: args }, CallToolResultSchema)
        expect(result).toMatchObject({ isError: true, structuredContent: { error: code } })
      }
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('requires projected identity and rejects malformed or oversized HTTP requests', async () => {
    const { handler, verify, fetch } = fixture()
    expect((await handler(mcpRequest('{}', { authorization: '' }))).status).toBe(401)
    expect((await handler(mcpRequest('{}', { authorization: 'Bearer wrong-token' }))).status).toBe(403)
    expect((await handler(mcpRequest('{}', { origin: 'https://untrusted.test' }))).status).toBe(403)
    expect((await handler(mcpRequest('{}', { 'content-type': 'text/plain' }))).status).toBe(415)
    expect((await handler(new Request(gatewayUrl))).status).toBe(405)
    expect((await handler(mcpRequest('{malformed'))).status).toBe(400)
    expect((await handler(mcpRequest('{}', { 'content-length': '1025' }))).status).toBe(413)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(900))
        controller.enqueue(new Uint8Array(200))
        controller.close()
      },
    })
    expect((await handler(mcpRequest(stream))).status).toBe(413)
    expect(fetch).not.toHaveBeenCalled()
    verify.mockRejectedValueOnce(new Error('private Kubernetes API response'))
    const response = await handler(mcpRequest('{}'))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'identity_unavailable' })
  })

  it('probes unauthenticated upstream /api/health for /readyz and reports uncompiled catalog via check_readiness', async () => {
    const { handler, fetch, upstream } = fixture()
    fetch.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      if (url.pathname === '/api/health') {
        expect(headers.has('x-api-key')).toBe(false)
        return Response.json({ status: 'ok', postgres: { status: 'ok' } })
      }
      expect(headers.get('x-api-key')).toBe(apiToken)
      return Response.json(url.pathname.endsWith('/status') ? { calculated: false } : { data: [] })
    })
    expect(await upstream.checkReadiness()).toMatchObject({ ready: false, catalog_present: false })
    expect((await handler(new Request(new URL('/readyz', gatewayUrl)))).status).toBe(200)
    fetch.mockImplementation(async () => Response.json({ status: 'degraded' }))
    expect((await handler(new Request(new URL('/readyz', gatewayUrl)))).status).toBe(503)
    fetch.mockImplementation(async () => new Response('private upstream response', { status: 401 }))
    expect((await handler(new Request(new URL('/readyz', gatewayUrl)))).status).toBe(503)
    expect((await handler(new Request(new URL('/healthz', gatewayUrl)))).status).toBe(200)
    await expect(upstream.get('/api/terms', new AbortController().signal)).rejects.toThrow(
      'Auto Ontology returned HTTP 401',
    )
  })
})
