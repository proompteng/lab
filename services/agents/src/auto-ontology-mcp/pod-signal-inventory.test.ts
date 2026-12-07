import { expect, it, vi } from 'vitest'

import { createObservabilityClient } from './observability'
import { readPodSignalInventory } from './pod-signal-inventory'

it('joins LGTM observations to the running Pod page with UID, name, and source availability kept distinct', async () => {
  const uid = 'ee2e5b3e-5e0f-46a3-ab52-9783593fc8bb'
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
    spec: { volumes: [{ persistentVolumeClaim: { claimName: 'frontend-state' } }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'web', imageID: 'registry.test/web@sha256:image' }] },
  }
  const kube = vi.fn(async () => ({
    metadata: { resourceVersion: '8293', continue: 'next-pod-page' },
    items: [
      pod,
      { ...pod, metadata: { ...pod.metadata, name: 'terminating', deletionTimestamp: end } },
      { ...pod, metadata: { ...pod.metadata, name: 'finished' }, status: { phase: 'Succeeded' } },
    ],
  }))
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
  expect(kube).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/namespaces/example/pods?limit=3&fieldSelector=status.phase%3DRunning&continue=prior-pod-page',
    signal,
  )
  expect(fetchQuery).toHaveBeenCalledTimes(5)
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
        inspect_workload: { resource: 'pods', namespace: 'example', name: 'frontend', uid },
        pod_existed_for_window: false,
        signals: {
          pod_state_samples: 19,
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
      { ...pod, metadata: { ...pod.metadata, namespace: 'other', uid: '3515fdef-ca90-47dc-8b92-9122891ed4e0' } },
    ],
  })
  await expect(
    readPodSignalInventory({ start, end }, { kube, telemetry: createObservabilityClient(fetchQuery) }, signal),
  ).resolves.toMatchObject({
    pods: [
      { identity: { namespace: 'example' }, signals: { pod_state_samples: 19, scrape_target_samples_by_name: 14 } },
      { identity: { namespace: 'other' }, signals: { pod_state_samples: 0, scrape_target_samples_by_name: 2 } },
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
