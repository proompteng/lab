import { expect, it, vi } from 'vitest'

import { createObservabilityClient } from './observability'
import { readPodSignalInventory } from './pod-signal-inventory'

it('joins LGTM observations to the running Pod page with UID, name, and source availability kept distinct', async () => {
  const uid = 'ee2e5b3e-5e0f-46a3-ab52-9783593fc8bb'
  const staticHash = 'c8810b33353a8f7a029da17a74cf5643'
  const start = '2026-01-01T00:00:00Z'
  const end = '2026-01-01T00:15:00Z'
  const pod = {
    metadata: {
      name: 'frontend',
      namespace: 'example',
      uid,
      creationTimestamp: '2026-01-01T00:01:00Z',
      labels: { 'pod-template-hash': '6f57372', 'app.kubernetes.io/version': 'mutable-application-label' },
      ownerReferences: [{ kind: 'ReplicaSet', name: 'frontend-replicas', uid: 'replica-uid' }],
    },
    spec: { serviceAccountName: 'frontend', volumes: [{ persistentVolumeClaim: { claimName: 'frontend-state' } }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'web', imageID: 'registry.test/web@sha256:image' }] },
  }
  const kube = vi.fn(
    async (): Promise<unknown> => ({
      metadata: { resourceVersion: '8293', continue: 'next-pod-page' },
      items: [
        pod,
        { ...pod, metadata: { ...pod.metadata, name: 'terminating', deletionTimestamp: end } },
        { ...pod, metadata: { ...pod.metadata, name: 'finished' }, status: { phase: 'Succeeded' } },
      ],
    }),
  )
  const series = (rows: Array<[Record<string, string>, string]>) =>
    Response.json({
      status: 'success',
      data: { resultType: 'vector', result: rows.map(([metric, count]) => ({ metric, value: [0, count] })) },
    })
  let tempoStatus: 'PARTIAL' | undefined
  const fetchQuery = vi.fn(async (url: URL) => {
    const query = url.searchParams.get('query') ?? ''
    if (url.pathname === '/loki/api/v1/query') return new Response('unavailable', { status: 503 })
    if (query.includes('kube_pod_info'))
      return series([
        [{ pod: 'frontend', uid: 'previous-uid' }, '42'],
        [{ pod: 'frontend', uid }, '19'],
      ])
    if (query.includes('container_cpu_usage_seconds_total'))
      return series([
        [{ namespace: 'example', pod: 'frontend', uid: 'previous-uid' }, '120'],
        [{ namespace: 'example', pod: 'frontend', uid }, '23'],
        [{ namespace: 'other', pod: 'frontend', uid: staticHash }, '21'],
      ])
    if (query.includes('container_memory_working_set_bytes'))
      return series([
        [{ namespace: 'example', pod: 'frontend', uid }, '24'],
        [{ namespace: 'wrong-namespace', pod: 'frontend', uid: staticHash }, '22'],
      ])
    if (query.includes('count_over_time(up'))
      return series([
        [{ namespace: 'example', pod: 'frontend' }, '14'],
        [{ namespace: 'other', pod: 'frontend' }, '2'],
      ])
    if (url.pathname === '/api/metrics/query' && url.searchParams.get('q')?.includes('resource.k8s.pod.uid')) {
      return Response.json({
        status: tempoStatus,
        metrics: {},
        series: [{ labels: [{ key: 'resource.k8s.pod.uid', value: { stringValue: uid } }], value: 3 }],
      })
    }
    return Response.json({ metrics: {} })
  })
  const signal = new AbortController().signal
  const result = await readPodSignalInventory(
    { namespace: 'example', start, end, limit: 3, cursor: 'prior-pod-page' },
    { kube, telemetry: createObservabilityClient(fetchQuery) },
    signal,
  )
  expect(kube).toHaveBeenCalledTimes(1)
  expect(kube).toHaveBeenCalledWith(
    '/api/v1/namespaces/example/pods?limit=3&fieldSelector=status.phase%3DRunning&continue=prior-pod-page',
    signal,
  )
  expect(fetchQuery).toHaveBeenCalledTimes(7)
  const cpuQuery = fetchQuery.mock.calls
    .map(([url]) => url.searchParams.get('query'))
    .find((query) => query?.includes('container_cpu_usage_seconds_total'))
  expect(cpuQuery).toContain('sum by(namespace,pod,uid) (label_replace(count_over_time(')
  expect(cpuQuery).toContain('namespace="example",pod!="",job="kubelet-cadvisor",id=~"/kubepods/')
  expect(cpuQuery).toContain('"uid", "$1", "id", "/kubepods/')
  expect(result).toMatchObject({
    snapshot: { resource_version: '8293', next_cursor: 'next-pod-page' },
    sources: { log_lines_by_name: { error: 'telemetry_http_error' }, resource_tagged_spans: { source: 'tempo' } },
    pods: [
      {
        identity: { name: 'frontend', uid },
        owners: [{ uid: 'replica-uid' }],
        revision_labels: { 'pod-template-hash': '6f57372' },
        containers: [{ imageID: 'registry.test/web@sha256:image' }],
        claims: ['frontend-state'],
        workload_identity: { service_account_name: 'frontend' },
        inspect_workload: { resource: 'pods', namespace: 'example', name: 'frontend', uid },
        pod_existed_for_window: false,
        signals: {
          pod_state_samples: 19,
          pod_cpu_samples: 23,
          pod_memory_samples: 24,
          scrape_target_samples_by_name: 14,
          log_lines_by_name: null,
          resource_tagged_spans: 3,
          span_tagged_spans: 0,
        },
      },
    ],
  })
  kube.mockResolvedValueOnce({
    metadata: { resourceVersion: '10000', continue: '' },
    items: [
      pod,
      {
        ...pod,
        metadata: {
          ...pod.metadata,
          namespace: 'other',
          uid: '3515fdef-ca90-47dc-8b92-9122891ed4e0',
          annotations: { 'kubernetes.io/config.mirror': staticHash, 'kubernetes.io/config.hash': staticHash },
          ownerReferences: [{ apiVersion: 'v1', kind: 'Node', name: 'turin', uid, controller: true }],
        },
        spec: { nodeName: 'turin' },
      },
    ],
  })
  await expect(
    readPodSignalInventory({ start, end }, { kube, telemetry: createObservabilityClient(fetchQuery) }, signal),
  ).resolves.toMatchObject({
    pods: [
      { identity: { namespace: 'example' }, signals: { pod_state_samples: 19, scrape_target_samples_by_name: 14 } },
      {
        identity: { namespace: 'other' },
        static_pod_config_hash: staticHash,
        signals: {
          pod_state_samples: 0,
          pod_cpu_samples: 21,
          pod_memory_samples: 0,
          scrape_target_samples_by_name: 2,
        },
      },
    ],
  })
  expect(kube).toHaveBeenLastCalledWith('/api/v1/pods?limit=25&fieldSelector=status.phase%3DRunning', signal)

  tempoStatus = 'PARTIAL'
  await expect(
    readPodSignalInventory(
      { namespace: 'example', start, end },
      { kube, telemetry: createObservabilityClient(fetchQuery) },
      signal,
    ),
  ).resolves.toMatchObject({
    sources: { resource_tagged_spans: { error: 'telemetry_partial_response' } },
    pods: [{ identity: { uid }, signals: { resource_tagged_spans: null, span_tagged_spans: 0 } }],
  })
})

it('counts Restate node spans within the live Pod lifetime', async () => {
  const start = '2026-01-01T00:00:00Z'
  const end = '2026-01-01T00:15:00Z'
  const old = '2025-12-31T23:00:00Z'
  const pod = (name: string, uid: string, creationTimestamp: string, nodeName: string) => ({
    metadata: {
      namespace: 'restate',
      name,
      uid,
      creationTimestamp,
      ownerReferences: [
        {
          controller: true,
          apiVersion: 'apps/v1',
          kind: 'StatefulSet',
          name: 'restate',
          uid: 'f4de2453-24d6-4225-93a7-1b908e7f87a3',
        },
      ],
    },
    spec: {
      containers: [
        {
          name: 'restate',
          env: [
            { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
            { name: 'RESTATE_NODE_NAME', value: nodeName },
            { name: 'RESTATE_CLUSTER_NAME', value: 'galactic-restate' },
          ],
        },
      ],
    },
    status: { phase: 'Running' },
  })
  const kube = vi.fn(async () => ({
    metadata: { resourceVersion: '8293' },
    items: [
      pod('restate-0', 'c6869cb6-4267-4fbf-adf7-836a1a52253e', old, '$(POD_NAME)'),
      pod('restate-1', 'bc01d335-4829-4566-b3ed-f498921dcc6b', '2026-01-01T00:01:00Z', '$(POD_NAME)'),
      pod('restate-2', '47e15385-5de9-44f9-84b6-4777e63b6fd1', old, 'some-other-node'),
    ],
  }))
  const fetchQuery = vi.fn(async (url: URL) => {
    const query = url.searchParams.get('q') ?? ''
    if (query.includes('by(resource.service.instance.id)')) {
      return Response.json({
        metrics: {},
        series: [7, 12, 20].map((value, index) => ({
          labels: [
            { key: 'resource.service.instance.id', value: { stringValue: `galactic-restate/restate-${index}` } },
          ],
          value,
        })),
      })
    }
    if (url.pathname === '/api/metrics/query') return Response.json({ metrics: {} })
    return Response.json({ status: 'success', data: { resultType: 'vector', result: [] } })
  })
  const result = await readPodSignalInventory(
    { namespace: 'restate', start, end },
    { kube, telemetry: createObservabilityClient(fetchQuery) },
    new AbortController().signal,
  )
  expect(result.pods).toMatchObject([
    {
      restate_trace_identity: { service_instance_id: 'galactic-restate/restate-0', valid_from: old },
      signals: { resource_tagged_spans: 0, restate_instance_spans: 7 },
    },
    { signals: { resource_tagged_spans: 0, restate_instance_spans: null } },
    { signals: { resource_tagged_spans: 0 } },
  ])
  expect(result).not.toHaveProperty('pods.2.restate_trace_identity')
  expect(result).not.toHaveProperty('pods.2.signals.restate_instance_spans')
  expect(result.sources).toMatchObject({ restate_instance_spans: { source: 'tempo' } })
  const traceQuery = fetchQuery.mock.calls
    .map(([url]) => url.searchParams.get('q'))
    .find((query) => query?.includes('by(resource.service.instance.id)'))
  expect(traceQuery).toContain('resource.service.name = "Restate" && resource.service.namespace = "Restate"')
  expect(traceQuery).toContain('resource.k8s.pod.uid = nil && span.k8s.pod.uid = nil')
})

it('samples only recent Pods without attributable retained logs and reports the sampling limit', async () => {
  const now = Date.now()
  const time = (ago: number) => new Date(now - ago * 1000).toISOString()
  const start = time(60)
  const end = time(15)
  const namespace = 'example'
  const pod = (name: string, id: number, created: string, containers = ['app']) => ({
    metadata: {
      namespace,
      name,
      uid: `ee2e5b3e-5e0f-46a3-ab52-${String(id).padStart(12, '0')}`,
      creationTimestamp: created,
    },
    status: {
      phase: 'Running',
      containerStatuses: containers.map((name) => ({ name, containerID: `containerd://${name}` })),
    },
  })
  const retained = pod('retained', 1, time(120))
  const noLogs = pod('missing', 2, time(120))
  const newPod = pod('recreated', 3, time(30))
  const replaced = pod('replaced', 4, time(120))
  const crowded = pod(
    'crowded',
    5,
    time(120),
    Array.from({ length: 20 }, (_, i) => `worker-${i}`),
  )
  const pods = [retained, noLogs, newPod, replaced, crowded]
  const kube = vi.fn(async (path: string, _signal: AbortSignal, format?: 'text') => {
    const url = new URL(path, 'https://kubernetes.default.svc')
    if (url.pathname.endsWith('/pods')) return { metadata: { resourceVersion: '8' }, items: pods }
    const expected = pods.find((item) => url.pathname.includes(`/pods/${item.metadata.name}`))!
    if (expected === replaced) return { ...expected, metadata: { ...expected.metadata, uid: newPod.metadata.uid } }
    if (format === 'text') return `${time(21)} private payload\n${time(3)} newer payload\n`
    return expected
  })
  let lokiStatus = 200
  const telemetry = createObservabilityClient(async (url) => {
    if (url.pathname === '/api/metrics/query') return Response.json({ metrics: {} })
    const loki = url.pathname === '/loki/api/v1/query'
    if (loki && lokiStatus !== 200) return new Response(null, { status: lokiStatus })
    return Response.json({
      status: 'success',
      data: {
        resultType: 'vector',
        result: loki
          ? [retained, newPod].map(({ metadata }) => ({ metric: { namespace, pod: metadata.name }, value: [0, '7'] }))
          : [],
      },
    })
  })
  const signal = new AbortController().signal
  const read = (args: Record<string, unknown>) =>
    readPodSignalInventory({ namespace, start, end, sample_recent_logs: true, ...args }, { kube, telemetry }, signal)
  const result = await read({})
  expect(result).toMatchObject({
    sources: { recent_logs: { source: 'kubernetes_pod_log', max_samples: 20 } },
    pods: [
      { signals: { log_lines_by_name: 7 } },
      {
        signals: { log_lines_by_name: 0 },
        recent_logs: { samples: [{ container: 'app', sample: { observed_lines: 1, after_window_lines: 1 } }] },
      },
      {
        pod_existed_for_window: false,
        recent_logs: { samples: [{ container: 'app', sample: { observed_lines: 1 } }] },
      },
      { recent_logs: { samples: [{ container: 'app', issue: 'pod_uid_mismatch' }] } },
      { recent_logs: { unsampled_containers: ['worker-17', 'worker-18', 'worker-19'] } },
    ],
  })
  expect(result).not.toHaveProperty('pods.0.recent_logs')
  expect(kube.mock.calls.filter(([, , format]) => format === 'text')).toHaveLength(19)
  expect(JSON.stringify(result)).not.toContain('payload')

  kube.mockClear()
  await expect(read({ start: time(3900), end: time(3700) })).resolves.toMatchObject({
    sources: { recent_logs: { issue: 'outside_recent_window' } },
  })
  expect(kube).toHaveBeenCalledTimes(1)

  lokiStatus = 503
  const missingLoki = await read({})
  expect(missingLoki).toMatchObject({ sources: { log_lines_by_name: { error: 'telemetry_http_error' } } })
  expect(missingLoki).toHaveProperty('pods.0.recent_logs.samples.0.sample.observed_lines', 1)
})
