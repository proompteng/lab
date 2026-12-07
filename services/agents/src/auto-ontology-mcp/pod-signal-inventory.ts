import { z } from 'zod'

import { defineToolFor, describeTools } from './contract'
import { FleetReadError, isRecentPodLogWindow, type Read, readPodLogCoverage, readRunningPodPage } from './fleet'
import {
  cadvisorPodCgroup,
  cadvisorPodMetrics,
  cadvisorPodSelector,
  type ObservabilityClient,
  ObservabilityQueryError,
} from './observability'

const grafana = 'https://grafana.ide-newton.ts.net/explore'
const maxRecentLogSamples = 20
const restateInstanceFilter =
  '{ resource.service.name = "Restate" && resource.service.namespace = "Restate" && resource.k8s.pod.uid = nil && span.k8s.pod.uid = nil }'
const vector = z.object({
  status: z.literal('success'),
  warnings: z.array(z.string()).max(0).optional(),
  data: z.object({
    resultType: z.literal('vector'),
    result: z.array(
      z.object({
        metric: z.record(z.string(), z.string()),
        value: z.tuple([z.number(), z.string().regex(/^\d+$/)]),
      }),
    ),
  }),
})
const traceMetrics = z.object({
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

const podKey = (namespace: string, name: string) => `${namespace}/${name}`
const cgroupKey = (name: string, cgroup: string) => `${name}/${cgroup}`
const metricPodKey = (labels: Record<string, string>) => podKey(labels.namespace ?? '', labels.pod ?? '')
const metricCgroupKey = (labels: Record<string, string>) => cgroupKey(metricPodKey(labels), labels.uid ?? '')
const vectorCounts = (result: unknown, key: (labels: Record<string, string>) => string | undefined) => {
  const parsed = vector.safeParse(result)
  return parsed.success
    ? new Map(parsed.data.data.result.map(({ metric, value }) => [key(metric), Number(value[1])]))
    : null
}

const traceCounts = (result: unknown, label: string) => {
  const parsed = traceMetrics.safeParse(result)
  if (!parsed.success) return null
  if (parsed.data.status === 'PARTIAL' || parsed.data.status === 1)
    throw new ObservabilityQueryError('telemetry_partial_response', 'Tempo returned incomplete span counts.')
  return new Map(
    (parsed.data.series ?? []).map(({ labels, value }) => [
      labels.find(({ key }) => key === label)?.value.stringValue,
      value,
    ]),
  )
}

const readCounts = async (
  pending: ReturnType<ObservabilityClient>,
  parse: (result: unknown) => ReadonlyMap<string | undefined, number> | null,
) => {
  try {
    const { source, observed_at, result } = await pending
    const counts = parse(result)
    return counts ? { source, observed_at, counts } : { source, error: 'telemetry_invalid_response' }
  } catch (error) {
    return { error: error instanceof ObservabilityQueryError ? error.code : 'telemetry_unavailable' }
  }
}

const podSignalInventory = defineToolFor<{ kube: Read; telemetry: ObservabilityClient }>()(
  'List running Galactic Pods with owner, image and identity evidence and observed LGTM signal counts. Enable sample_recent_logs to sample up to 20 current containers per page when Loki has no matching lines attributable to the current Pod. Uses a closed UTC window of up to one hour. Follow snapshot.next_cursor for remaining Pods.',
  z
    .strictObject({
      namespace: z
        .string()
        .max(63)
        .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
        .optional(),
      start: z.iso.datetime(),
      end: z.iso.datetime(),
      limit: z.int().min(1).max(50).default(25),
      cursor: z.string().min(1).max(4096).optional(),
      sample_recent_logs: z.boolean().default(false),
    })
    .refine(({ start, end }) => {
      const duration = Date.parse(end) - Date.parse(start)
      return duration > 0 && duration <= 3_600_000 && Date.parse(end) <= Date.now()
    }),
  async ({ start, end, sample_recent_logs, ...scope }, { kube, telemetry }, signal) => {
    const { pods, ...snapshot } = await readRunningPodPage(scope, kube, signal)
    const receipt = { start, end, namespace: scope.namespace, snapshot }
    if (pods.length === 0) return { ...receipt, pods, sources: {} }

    const duration = `${Date.parse(end) - Date.parse(start)}ms`
    const namespace = scope.namespace ? `namespace="${scope.namespace}"` : 'namespace!=""'
    const podLabels = `${namespace},pod!=""`
    const selector = `{${podLabels}}`
    const cgroup = cadvisorPodCgroup()
    const usageSelector = cadvisorPodSelector(podLabels, cgroup)
    const metric = (query: string, key: (labels: Record<string, string>) => string | undefined) =>
      readCounts(
        telemetry('mimir', '/prometheus/api/v1/query', { query, time: end, timeout: '10s' }, grafana, signal),
        (result) => vectorCounts(result, key),
      )
    const usage = (name: string) =>
      metric(
        `sum by(namespace,pod,uid) (label_replace(count_over_time(${name}${usageSelector}[${duration}]), "uid", "$1", "id", "${cgroup}"))`,
        metricCgroupKey,
      )
    const traces = (attributeScope: 'resource' | 'span') => {
      const label = `${attributeScope}.k8s.pod.uid`
      const namespace = scope.namespace ? `${attributeScope}.k8s.namespace.name = "${scope.namespace}" && ` : ''
      const q = `{ ${namespace}${label} != nil } | count_over_time() by(${label})`
      return readCounts(telemetry('tempo', '/api/metrics/query', { q, start, end }, grafana, signal), (result) =>
        traceCounts(result, label),
      )
    }
    const coversWindow = (identity: { valid_from: string }) => Date.parse(identity.valid_from) <= Date.parse(start)
    const restateInstances = pods.some(
      ({ restate_trace_identity }) => restate_trace_identity && coversWindow(restate_trace_identity),
    )
      ? readCounts(
          telemetry(
            'tempo',
            '/api/metrics/query',
            { q: `${restateInstanceFilter} | count_over_time() by(resource.service.instance.id)`, start, end },
            grafana,
            signal,
          ),
          (result) => traceCounts(result, 'resource.service.instance.id'),
        )
      : undefined
    const [state, cpu, memory, scrape, logs, resource, span, restate] = await Promise.all([
      metric(`sum by(uid) (count_over_time(kube_pod_info${selector}[${duration}]))`, (labels) => labels.uid),
      usage(cadvisorPodMetrics.cpu),
      usage(cadvisorPodMetrics.memory),
      metric(`sum by(namespace,pod) (count_over_time(up${selector}[${duration}]))`, metricPodKey),
      readCounts(
        telemetry(
          'loki',
          '/loki/api/v1/query',
          { query: `sum by(namespace,pod) (count_over_time(${selector}[${duration}]))`, time: end },
          grafana,
          signal,
        ),
        (result) => vectorCounts(result, metricPodKey),
      ),
      traces('resource'),
      traces('span'),
      restateInstances,
    ])
    const observations = {
      pod_state_samples: state,
      pod_cpu_samples: cpu,
      pod_memory_samples: memory,
      scrape_target_samples_by_name: scrape,
      log_lines_by_name: logs,
      resource_tagged_spans: resource,
      span_tagged_spans: span,
      ...(restate && { restate_instance_spans: restate }),
    }
    const sources = Object.fromEntries(
      Object.entries(observations).map(([key, { counts: _counts, ...source }]) => [key, source]),
    )
    const count = (source: Awaited<ReturnType<typeof readCounts>>, key: string) =>
      source.counts ? (source.counts.get(key) ?? 0) : null
    const result = {
      ...receipt,
      sources,
      pods: pods.map((pod) => {
        const name = podKey(String(pod.identity.namespace), String(pod.identity.name))
        const uid = String(pod.identity.uid)
        const usageKey = cgroupKey(name, pod.static_pod_config_hash ?? uid)
        const native = pod.restate_trace_identity
        return {
          ...pod,
          pod_existed_for_window: Date.parse(String(pod.identity.creationTimestamp)) <= Date.parse(start),
          signals: {
            pod_state_samples: count(state, uid),
            pod_cpu_samples: count(cpu, usageKey),
            pod_memory_samples: count(memory, usageKey),
            scrape_target_samples_by_name: count(scrape, name),
            log_lines_by_name: count(logs, name),
            resource_tagged_spans: count(resource, uid),
            span_tagged_spans: count(span, uid),
            ...(native && {
              restate_instance_spans:
                restate && coversWindow(native) ? count(restate, native.service_instance_id) : null,
            }),
          },
        }
      }),
    }
    if (!sample_recent_logs) return result

    const source = { source: 'kubernetes_pod_log', max_samples: maxRecentLogSamples }
    if (!isRecentPodLogWindow({ start, end })) {
      return { ...result, sources: { ...sources, recent_logs: { ...source, issue: 'outside_recent_window' } } }
    }

    let remaining = maxRecentLogSamples
    const withRecentLogs = await Promise.all(
      result.pods.map(async (pod) => {
        if (pod.pod_existed_for_window && (pod.signals.log_lines_by_name ?? 0) > 0) return pod
        const { namespace, name, uid } = pod.inspect_workload
        const containers = pod.containers.flatMap(({ name }) => (typeof name === 'string' ? [name] : []))
        const selected = containers.slice(0, remaining)
        // Reserve the page budget before starting any asynchronous reads.
        remaining -= selected.length
        const samples = await Promise.all(
          selected.map(async (container) => {
            try {
              const { sample } = await readPodLogCoverage(
                { namespace, pod: name, pod_uid: uid, container, start, end },
                kube,
                signal,
              )
              return { container, sample }
            } catch (error) {
              if (error instanceof FleetReadError) return { container, issue: error.code }
              if (error instanceof z.ZodError && !isRecentPodLogWindow({ start, end })) {
                return { container, issue: 'outside_recent_window' }
              }
              throw error
            }
          }),
        )
        return { ...pod, recent_logs: { samples, unsampled_containers: containers.slice(selected.length) } }
      }),
    )
    return { ...result, sources: { ...sources, recent_logs: source }, pods: withRecentLogs }
  },
)

export const podSignalInventoryName = 'list_pod_signal_coverage'
export const podSignalInventoryDefinition = describeTools({ [podSignalInventoryName]: podSignalInventory })[0]!
export const readPodSignalInventory = podSignalInventory.call
