import { z } from 'zod'

import { BodyTooLargeError, readBoundedText } from './body'
import { defineToolFor, describeTools } from './contract'

const proxy = 'http://agents-observability-query.agents.svc.cluster.local:8080'
const grafana = 'https://grafana.ide-newton.ts.net'
const deadlineMs = 12_000
const maxResponseBytes = 256 * 1024
const day = 24 * 60 * 60 * 1000

export class ObservabilityQueryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Source = 'mimir' | 'loki' | 'tempo' | 'alertmanager' | 'grafana'
type Parameters = Record<string, string | number | undefined>

export const createObservabilityClient =
  (fetchQuery: (input: URL, init: RequestInit) => Promise<Response> = fetch) =>
  async (source: Source, path: string, parameters: Parameters, grafanaUrl: string, caller: AbortSignal) => {
    const url = new URL(path, proxy)
    for (const [name, value] of Object.entries(parameters)) {
      if (value !== undefined) url.searchParams.set(name, String(value))
    }
    const deadline = AbortSignal.timeout(deadlineMs)
    const signal = AbortSignal.any([deadline, caller])
    let response: Response
    let value: unknown
    try {
      response = await fetchQuery(url, { method: 'GET', redirect: 'error', signal })
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        throw new ObservabilityQueryError(
          response.status === 404 ? 'telemetry_not_found' : 'telemetry_http_error',
          `${source} returned HTTP ${response.status}. Check the query, identifier, or time window.`,
        )
      }
      if (response.headers.get('content-type')?.split(';', 1)[0] !== 'application/json') {
        void response.body?.cancel().catch(() => undefined)
        throw new ObservabilityQueryError('telemetry_invalid_response', `${source} did not return JSON.`)
      }
      const body = await readBoundedText(response, maxResponseBytes, signal)
      try {
        value = JSON.parse(body)
      } catch {
        throw new ObservabilityQueryError('telemetry_invalid_response', `${source} returned invalid JSON.`)
      }
      if (typeof value !== 'object' || value === null || ('status' in value && value.status === 'error')) {
        throw new ObservabilityQueryError('telemetry_invalid_response', `${source} did not return a query result.`)
      }
    } catch (error) {
      if (deadline.aborted) {
        throw new ObservabilityQueryError('telemetry_timeout', `${source} timed out. Narrow the query or time window.`)
      }
      if (error instanceof ObservabilityQueryError) throw error
      if (error instanceof BodyTooLargeError) {
        throw new ObservabilityQueryError(
          'telemetry_response_too_large',
          `${source} exceeded 256 KiB. Narrow the query or open the result in Grafana.`,
        )
      }
      throw new ObservabilityQueryError('telemetry_unavailable', `Could not complete the ${source} query.`)
    }
    return { source, path, parameters, grafana_url: grafanaUrl, observed_at: new Date().toISOString(), result: value }
  }

export type ObservabilityClient = ReturnType<typeof createObservabilityClient>

const cgroupPodUid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const staticPodHash = '[0-9a-f]{32}'
export const cadvisorPodCgroup = (uid = `(${cgroupPodUid}|${staticPodHash})`) => `/kubepods/(?:[^/]+/)*pod${uid}`
export const cadvisorPodSelector = (podLabels: string, cgroup: string) =>
  `{${podLabels},job="kubelet-cadvisor",id=~"${cgroup}"}`
export const cadvisorPodMetrics = {
  cpu: 'container_cpu_usage_seconds_total',
  memory: 'container_memory_working_set_bytes',
} as const

const defineTool = defineToolFor<ObservabilityClient>()
const expression = z.string().trim().min(1).max(3500)
const value = z.string().trim().min(1).max(200)
const isoTime = z.iso
  .datetime()
  .refine((time) => Number.isFinite(Date.parse(time)))
  .describe('UTC RFC 3339 timestamp')
const bounds = { start: isoTime, end: isoTime }
const namespacesResponse = z.object({ data: z.array(z.string()) })
const traceTagsResponse = z.object({ tagValues: z.array(z.object({ value: z.string() })).optional() })
const tempoSpanCounts = z.object({
  status: z.union([z.literal('COMPLETE'), z.literal('PARTIAL'), z.literal(0), z.literal(1)]).optional(),
  metrics: z.record(z.string(), z.unknown()),
  series: z
    .array(
      z.object({
        labels: z.array(z.object({ key: z.string(), value: z.object({ stringValue: z.string().optional() }) })),
        value: z.number().nonnegative(),
      }),
    )
    .optional(),
})

export const parseTempoSpanCounts = (result: unknown) => {
  const parsed = tempoSpanCounts.safeParse(result)
  if (!parsed.success) return null
  if (parsed.data.status === 'PARTIAL' || parsed.data.status === 1)
    throw new ObservabilityQueryError('telemetry_partial_response', 'Tempo returned incomplete span counts.')
  return parsed.data.series ?? []
}

const maxWindow = (start: string, end: string, days: number) => {
  const duration = Date.parse(end) - Date.parse(start)
  return duration > 0 && duration <= day * days
}
const startSeconds = (time: string) => Math.floor(Date.parse(time) / 1000)
const endSeconds = (time: string) => Math.ceil(Date.parse(time) / 1000)
const labelName = z
  .string()
  .max(100)
  .regex(/^[A-Za-z_][A-Za-z_0-9]*$/)
const tempoTag = z
  .string()
  .max(100)
  .regex(/^\.?[A-Za-z_][A-Za-z_0-9.-]*$/)
const dashboardUid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/)
const traceId = z
  .string()
  .regex(/^[a-fA-F0-9]{32}$/)
  .transform((id) => id.toLowerCase())
const tempoSearchTraceId = z
  .string()
  .regex(/^[a-fA-F0-9]{1,32}$/)
  .transform((id) => id.toLowerCase().padStart(32, '0'))
const podName = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)
const namespaceName = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
const vectorSamples = z.object({
  status: z.literal('success'),
  warnings: z.array(z.string()).max(0).optional(),
  data: z.object({
    resultType: z.literal('vector'),
    result: z.array(z.object({ value: z.tuple([z.number(), z.string().regex(/^\d+$/)]) })),
  }),
})
const traceMatches = z
  .looseObject({
    traces: z.array(z.looseObject({ traceID: tempoSearchTraceId })).optional(),
    metrics: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(({ traces, metrics }) => traces !== undefined || metrics !== undefined)
const traceSpan = z.object({ spanId: z.string(), parentSpanId: z.string().optional() })
const traceResources = z.object({
  trace: z.object({
    resourceSpans: z.array(
      z.object({
        resource: z
          .object({
            attributes: z
              .array(z.object({ key: z.string(), value: z.object({ stringValue: z.string().optional() }) }))
              .optional(),
          })
          .optional(),
        scopeSpans: z.array(z.object({ spans: z.array(traceSpan).optional() })).optional(),
      }),
    ),
  }),
})

const observedServiceLinks = (trace: unknown) => {
  const parsed = traceResources.safeParse(trace)
  if (!parsed.success) return null

  type Service = { name: string; namespace: string | null }
  const spans = new Map<string, { service: Service; parent?: string } | null>()
  for (const entry of parsed.data.trace.resourceSpans) {
    const attributes = entry.resource?.attributes ?? []
    const serviceName = attributes.find(({ key }) => key === 'service.name')?.value.stringValue
    if (!serviceName || serviceName.length > 200) continue
    const namespace = namespaceName.safeParse(
      attributes.find(({ key }) => key === 'k8s.namespace.name')?.value.stringValue,
    )
    const service = { name: serviceName, namespace: namespace.success ? namespace.data : null }
    for (const scope of entry.scopeSpans ?? []) {
      for (const span of scope.spans ?? []) {
        if (!span.spanId) continue
        const existing = spans.get(span.spanId)
        if (existing === undefined) {
          spans.set(span.spanId, { service, parent: span.parentSpanId })
        } else if (
          existing &&
          (existing.service.name !== service.name ||
            existing.service.namespace !== service.namespace ||
            existing.parent !== span.parentSpanId)
        ) {
          // A conflicting ID cannot identify either end of a dependency.
          spans.set(span.spanId, null)
        }
      }
    }
  }

  const links = new Map<string, { source: Service; target: Service; linked_spans: number }>()
  for (const span of spans.values()) {
    if (!span?.parent) continue
    const source = spans.get(span.parent)?.service
    const target = span.service
    if (
      !source ||
      (source.name === target.name && (!source.namespace || !target.namespace || source.namespace === target.namespace))
    )
      continue
    const key = JSON.stringify([source, target])
    const link = links.get(key)
    if (link) link.linked_spans++
    else links.set(key, { source, target, linked_spans: 1 })
  }
  return { links: [...links.values()].slice(0, 32), truncated: links.size > 32 }
}

const explore = (
  uid: 'prom' | 'loki' | 'tempo',
  type: 'prometheus' | 'loki' | 'tempo',
  query: Record<string, unknown>,
  start: string,
  end: string,
) => {
  const url = new URL('/explore', grafana)
  url.search = new URLSearchParams({
    schemaVersion: '1',
    orgId: '1',
    panes: JSON.stringify({
      evidence: {
        datasource: uid,
        queries: [{ ...query, refId: 'A', datasource: { uid, type } }],
        range: { from: String(Date.parse(start)), to: String(Date.parse(end)) },
      },
    }),
  }).toString()
  return url.href
}

const readServiceTraceIdentity = async (
  { start, end }: { start: string; end: string },
  read: ObservabilityClient,
  signal: AbortSignal,
) => {
  const groups = {
    with_pod_uid: '(resource.k8s.pod.uid != nil || span.k8s.pod.uid != nil)',
    without_pod_uid: 'resource.k8s.pod.uid = nil && span.k8s.pod.uid = nil',
  }
  const dimensions = ['resource.service.name', 'resource.service.namespace', 'resource.service.version'] as const
  const results = await Promise.all(
    Object.entries(groups).map(async ([group, selector]) => {
      const q = `{ resource.service.name != nil && ${selector} } | count_over_time() by(${dimensions.join(',')})`
      try {
        const { source, result, observed_at, grafana_url } = await read(
          'tempo',
          '/api/metrics/query',
          { q, start, end },
          explore('tempo', 'tempo', { query: q, queryType: 'traceql' }, start, end),
          signal,
        )
        const series = parseTempoSpanCounts(result)
        if (!series) return [group, { source, error: 'telemetry_invalid_response' }] as const
        const services = series
          .map(({ labels, value }) => {
            const attributes = new Map(labels.map(({ key, value }) => [key, value.stringValue]))
            const service = attributes.get(dimensions[0])
            if (!service)
              throw new ObservabilityQueryError(
                'telemetry_invalid_response',
                'Tempo omitted a service name from span counts.',
              )
            return {
              service,
              service_namespace: attributes.get(dimensions[1]) ?? null,
              service_version: attributes.get(dimensions[2]) ?? null,
              spans: value,
            }
          })
          .sort((a, b) => b.spans - a.spans || a.service.localeCompare(b.service))
        return [group, { source, observed_at, grafana_url, services }] as const
      } catch (error) {
        return [
          group,
          { source: 'tempo', error: error instanceof ObservabilityQueryError ? error.code : 'telemetry_unavailable' },
        ] as const
      }
    }),
  )
  return Object.fromEntries(results)
}

const tools = {
  fleet_signal_coverage: defineTool(
    'Find namespaces with observed pod metrics, scrape targets, logs, and Tempo namespace tags over a closed UTC window of up to 24 hours. For windows up to one hour also report each Tempo service’s span counts with and without Pod UID tags.',
    z.strictObject(bounds).refine(({ start, end }) => maxWindow(start, end, 1)),
    async ({ start, end }, read, signal) => {
      const exploreUrl = `${grafana}/explore`
      const range = { start, end }
      const traceRange = { start: startSeconds(start), end: endSeconds(end), limit: 120 }
      const traceIdentity = maxWindow(start, end, 1 / 24) ? readServiceTraceIdentity(range, read, signal) : undefined
      const responses = await Promise.allSettled([
        read(
          'mimir',
          '/prometheus/api/v1/label/namespace/values',
          { ...range, 'match[]': 'kube_pod_info' },
          exploreUrl,
          signal,
        ),
        read('mimir', '/prometheus/api/v1/label/namespace/values', { ...range, 'match[]': 'up' }, exploreUrl, signal),
        read('loki', '/loki/api/v1/label/namespace/values', range, exploreUrl, signal),
        read('tempo', '/api/v2/search/tag/resource.k8s.namespace.name/values', traceRange, exploreUrl, signal),
        read('tempo', '/api/v2/search/tag/span.k8s.namespace.name/values', traceRange, exploreUrl, signal),
        read('tempo', '/api/v2/search/tag/resource.service.name/values', traceRange, exploreUrl, signal),
      ])
      const labels = [
        'pod_metrics',
        'scrape_targets',
        'log_namespaces',
        'trace_namespaces',
        'trace_span_namespaces',
        'trace_services',
      ] as const
      const parsed = responses.map((response, index) => {
        if (response.status === 'rejected') {
          return {
            error: response.reason instanceof ObservabilityQueryError ? response.reason.code : 'telemetry_unavailable',
          }
        }
        const { result, source, observed_at, grafana_url } = response.value
        const values =
          index < 3
            ? namespacesResponse.safeParse(result)
            : traceTagsResponse
                .transform(({ tagValues }) => ({ data: (tagValues ?? []).map(({ value }) => value) }))
                .safeParse(result)
        return values.success
          ? {
              source,
              observed_at,
              grafana_url,
              values: [...new Set(values.data.data)].sort(),
              limit_reached: index >= 3 && values.data.data.length >= traceRange.limit,
            }
          : { source, error: 'telemetry_invalid_response' }
      })
      return {
        ...range,
        observations: Object.fromEntries(labels.map((label, index) => [label, parsed[index]])),
        ...(traceIdentity && { trace_identity: await traceIdentity }),
      }
    },
  ),
  pod_signal_coverage: defineTool(
    'Check Pod state, Pod CPU and memory samples, scrape samples, logs and tagged traces for a Kubernetes namespace and Pod name in a closed UTC window up to 24 hours. Supply pod_uid for exact traces and cAdvisor samples, and pass static_pod_config_hash from workload inspection for a static Pod.',
    z
      .strictObject({
        ...bounds,
        namespace: namespaceName,
        pod: podName,
        pod_uid: z.uuid().toLowerCase().optional(),
        static_pod_config_hash: z
          .string()
          .regex(new RegExp(`^${staticPodHash}$`))
          .optional(),
      })
      .refine(
        ({ start, end, pod_uid, static_pod_config_hash }) =>
          maxWindow(start, end, 1) && (!static_pod_config_hash || Boolean(pod_uid)),
      ),
    async ({ start, end, namespace, pod, pod_uid, static_pod_config_hash }, read, signal) => {
      const duration = `${Date.parse(end) - Date.parse(start)}ms`
      const podLabels = `namespace="${namespace}",pod="${pod}"`
      const selector = `{${podLabels}}`
      const usageSelector = cadvisorPodSelector(podLabels, cadvisorPodCgroup(static_pod_config_hash ?? pod_uid))
      const matchedPod = (scope: 'resource' | 'span') =>
        `(${scope}.k8s.namespace.name = "${namespace}" && ${scope}.k8s.pod.name = "${pod}"${pod_uid ? ` && ${scope}.k8s.pod.uid = "${pod_uid}"` : ''})`
      const traces = `{ ${matchedPod('resource')} || ${matchedPod('span')} }`
      const metrics = (series: string) => {
        const query = `sum(count_over_time(${series}[${duration}]))`
        return read(
          'mimir',
          '/prometheus/api/v1/query',
          { query, time: end, timeout: '10s' },
          explore('prom', 'prometheus', { expr: query, instant: true, range: false }, start, end),
          signal,
        )
      }
      const query = `sum(count_over_time(${selector}[${duration}]))`
      const responses = await Promise.allSettled([
        metrics(`kube_pod_info${selector}`),
        metrics(`up${selector}`),
        read(
          'loki',
          '/loki/api/v1/query',
          { query, time: end },
          explore('loki', 'loki', { expr: query }, start, end),
          signal,
        ),
        read(
          'tempo',
          '/api/search',
          { start: startSeconds(start), end: endSeconds(end), q: traces, limit: 3 },
          explore('tempo', 'tempo', { query: traces, queryType: 'traceql' }, start, end),
          signal,
        ),
        metrics(`${cadvisorPodMetrics.cpu}${usageSelector}`),
        metrics(`${cadvisorPodMetrics.memory}${usageSelector}`),
      ])
      const observations = responses.map((response) => {
        if (response.status === 'rejected') {
          return {
            state: 'unavailable',
            error: response.reason instanceof ObservabilityQueryError ? response.reason.code : 'telemetry_unavailable',
          }
        }
        const { source, result, grafana_url, observed_at } = response.value
        const receipt = { source, grafana_url, observed_at }
        if (source === 'tempo') {
          const parsed = traceMatches.safeParse(result)
          if (!parsed.success) return { ...receipt, state: 'unavailable', error: 'telemetry_invalid_response' }
          const trace_ids = (parsed.data.traces ?? []).map(({ traceID }) => traceID)
          return { ...receipt, state: trace_ids.length ? 'observed' : 'empty', trace_ids }
        }
        const parsed = vectorSamples.safeParse(result)
        if (!parsed.success) return { ...receipt, state: 'unavailable', error: 'telemetry_invalid_response' }
        const count = parsed.data.data.result.reduce((total, { value: [, sample] }) => total + Number(sample), 0)
        return { ...receipt, state: count > 0 ? 'observed' : 'empty', count }
      })
      return {
        start,
        end,
        namespace,
        pod,
        ...(pod_uid ? { pod_uid } : {}),
        ...(static_pod_config_hash ? { static_pod_config_hash } : {}),
        observations: Object.fromEntries(
          [
            'pod_state_samples',
            'scrape_target_samples',
            'log_lines',
            'pod_tagged_traces',
            'pod_cpu_samples',
            'pod_memory_samples',
          ].map((label, index) => [label, observations[index]]),
        ),
      }
    },
  ),
  query_metrics: defineTool(
    'Run PromQL against Mimir at a UTC instant (at), or provide start, end and step_seconds for at most 600 points per series over up to 7 days.',
    z
      .strictObject({
        query: expression,
        at: isoTime.optional(),
        start: isoTime.optional(),
        end: isoTime.optional(),
        step_seconds: z.int().min(1).max(86_400).optional(),
      })
      .refine(({ at, start, end, step_seconds }) =>
        at
          ? !start && !end && !step_seconds
          : !!start &&
            !!end &&
            !!step_seconds &&
            maxWindow(start, end, 7) &&
            Date.parse(end) - Date.parse(start) < 600_000 * step_seconds,
      ),
    ({ query, at, start, end, step_seconds }, read, signal) =>
      read(
        'mimir',
        at ? '/prometheus/api/v1/query' : '/prometheus/api/v1/query_range',
        { query, time: at, start, end, step: step_seconds, timeout: '10s' },
        explore('prom', 'prometheus', { expr: query, instant: !!at, range: !at }, start ?? at!, end ?? at!),
        signal,
      ),
  ),
  query_logs: defineTool(
    'Run a scoped LogQL query against Loki over at most 24 hours. Limit applies to log lines. Use label discovery to find actual stream labels.',
    z
      .strictObject({
        ...bounds,
        query: expression,
        limit: z.int().min(1).max(100).default(25),
      })
      .refine(({ start, end }) => maxWindow(start, end, 1)),
    ({ start, end, query, limit }, read, signal) =>
      read(
        'loki',
        '/loki/api/v1/query_range',
        { start, end, query, limit, direction: 'backward' },
        explore('loki', 'loki', { expr: query, maxLines: limit }, start, end),
        signal,
      ),
  ),
  search_traces: defineTool(
    'Find trace IDs and span matches with TraceQL against Tempo over at most 24 hours. Use exact resource.service.name when known.',
    z
      .strictObject({
        ...bounds,
        query: expression,
        limit: z.int().min(1).max(30).default(10),
      })
      .refine(({ start, end }) => maxWindow(start, end, 1)),
    async ({ start, end, query, limit }, read, signal) => {
      const response = await read(
        'tempo',
        '/api/search',
        { start: startSeconds(start), end: endSeconds(end), q: query, limit },
        explore('tempo', 'tempo', { query, queryType: 'traceql' }, start, end),
        signal,
      )
      const result = traceMatches.safeParse(response.result)
      if (!result.success)
        throw new ObservabilityQueryError('telemetry_invalid_response', 'Tempo returned invalid trace search results.')
      return { ...response, result: result.data }
    },
  ),
  get_trace: defineTool(
    'Read a Tempo trace and its observed cross-service parent-child links by the full 32-hex-character trace ID. Pass the containing time window to bound lookup.',
    z.strictObject({ ...bounds, trace_id: traceId }).refine(({ start, end }) => maxWindow(start, end, 1)),
    async ({ trace_id, start, end }, read, signal) => {
      const response = await read(
        'tempo',
        `/api/v2/traces/${trace_id}`,
        { start: startSeconds(start), end: endSeconds(end) },
        explore('tempo', 'tempo', { query: trace_id, queryType: 'traceId' }, start, end),
        signal,
      )
      return { ...response, observed_service_dependencies: observedServiceLinks(response.result) }
    },
  ),
  query_trace_metrics: defineTool(
    'Run a TraceQL metrics range query grouped by span attributes over at most 1 hour and 300 points per series.',
    z
      .strictObject({ ...bounds, query: expression, step_seconds: z.int().min(1).max(3600) })
      .refine(({ start, end, step_seconds }) => {
        const duration = endSeconds(end) - startSeconds(start)
        return maxWindow(start, end, 1 / 24) && duration < 300 * step_seconds
      }),
    ({ start, end, query, step_seconds }, read, signal) =>
      read(
        'tempo',
        '/api/metrics/query_range',
        { start: startSeconds(start), end: endSeconds(end), q: query, step: `${step_seconds}s` },
        explore('tempo', 'tempo', { query, queryType: 'traceql', step: `${step_seconds}s` }, start, end),
        signal,
      ),
  ),
  discover_telemetry: defineTool(
    'Discover Mimir/Loki labels or values, or Tempo TraceQL attributes or values, over up to 24 hours. Use label such as namespace, __name__, or resource.service.name. Optional selector scopes the discovery query.',
    z
      .strictObject({
        ...bounds,
        source: z.enum(['mimir', 'loki', 'tempo']),
        label: z.string().max(100).optional(),
        selector: expression.optional(),
      })
      .refine(
        ({ source, label, start, end }) =>
          maxWindow(start, end, 1) && (!label || (source === 'tempo' ? tempoTag : labelName).safeParse(label).success),
      ),
    ({ source, label, selector, start, end }, read, signal) => {
      if (source === 'tempo') {
        return read(
          source,
          label ? `/api/v2/search/tag/${label}/values` : '/api/v2/search/tags',
          { start: startSeconds(start), end: endSeconds(end), q: selector },
          `${grafana}/explore`,
          signal,
        )
      }
      const prefix = source === 'mimir' ? '/prometheus' : '/loki'
      return read(
        source,
        label ? `${prefix}/api/v1/label/${label}/values` : `${prefix}/api/v1/labels`,
        { start, end, [source === 'mimir' ? 'match[]' : 'query']: selector },
        `${grafana}/explore`,
        signal,
      )
    },
  ),
  inspect_alerting: defineTool(
    'Read current Alertmanager alerts, groups or silences (optional exact label and value), or evaluated Mimir rules by exact rule name or rule group. Use the ALERTS metric for historical firing state.',
    z
      .strictObject({
        view: z.enum(['alerts', 'groups', 'silences', 'rules']),
        label: labelName.optional(),
        value: value.optional(),
        rule_name: value.optional(),
        rule_group: value.optional(),
      })
      .refine(({ view, label, value, rule_name, rule_group }) =>
        view === 'rules'
          ? !label && !value && !!(rule_name || rule_group)
          : !rule_name && !rule_group && !!label === !!value,
      ),
    ({ view, label, value, rule_name, rule_group }, read, signal) => {
      if (view === 'rules') {
        return read(
          'mimir',
          '/prometheus/api/v1/rules',
          { 'rule_name[]': rule_name, 'rule_group[]': rule_group },
          `${grafana}/alerting/list`,
          signal,
        )
      }
      const path = view === 'groups' ? 'alerts/groups' : view
      return read(
        'alertmanager',
        `/alertmanager/api/v2/${path}`,
        { filter: label && value ? `${label}=${JSON.stringify(value)}` : undefined },
        `${grafana}/alerting/${view === 'silences' ? 'silences' : 'groups'}`,
        signal,
      )
    },
  ),
  find_dashboards: defineTool(
    'Search Grafana dashboards by title or tag, or retrieve a dashboard definition by its exact UID.',
    z
      .strictObject({
        uid: dashboardUid.optional(),
        title: value.optional(),
        tag: value.optional(),
        limit: z.int().min(1).max(30).optional(),
      })
      .refine(({ uid, title, tag, limit }) => !uid || (!title && !tag && !limit)),
    ({ uid, title, tag, limit }, read, signal) =>
      uid
        ? read('grafana', `/api/dashboards/uid/${uid}`, {}, `${grafana}/d/${uid}`, signal)
        : read(
            'grafana',
            '/grafana/api/search',
            { type: 'dash-db', query: title, tag, limit: limit ?? 20 },
            `${grafana}/dashboards`,
            signal,
          ),
  ),
}

export const OBSERVABILITY_TOOLS = describeTools(tools)

export const getObservabilityTool = (name: string) =>
  Object.hasOwn(tools, name) ? tools[name as keyof typeof tools] : undefined
