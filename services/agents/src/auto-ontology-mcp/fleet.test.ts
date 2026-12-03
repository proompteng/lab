import { expect, it, vi } from 'vitest'

import { createTemporalReader, readFleetEvidence, readTemporalEvidence } from './fleet'

it('paginates Kubernetes API metadata without returning workload variables, arguments or arbitrary annotations', async () => {
  const read = vi.fn(async () => ({
    metadata: { continue: 'next-page', resourceVersion: '12' },
    items: [
      {
        metadata: {
          namespace: 'torghut',
          name: 'torghut-ta-0',
          uid: 'pod-uid',
          annotations: { 'argocd.argoproj.io/tracking-id': 'torghut:/Pod:torghut/torghut-ta-0', internal: 'hidden' },
          ownerReferences: [{ kind: 'StatefulSet', name: 'torghut-ta', uid: 'parent-uid', controller: true }],
        },
        spec: {
          nodeName: 'turin',
          containers: [{ env: [{ name: 'HIDDEN', value: 'unprojected' }], args: ['private'] }],
        },
        status: {
          phase: 'Running',
          containerStatuses: [{ name: 'ta', imageID: 'docker-pullable://ta@sha256:digest', ready: true }],
        },
      },
    ],
  }))
  const result = await readFleetEvidence(
    { resource: 'pods', namespace: 'torghut', limit: 4, cursor: 'opaque/=token' },
    read,
    new AbortController().signal,
  )
  expect(read).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/namespaces/torghut/pods?limit=4&continue=opaque%2F%3Dtoken',
    expect.any(AbortSignal),
  )
  expect(result).toMatchObject({
    source: 'kubernetes',
    resource_version: '12',
    next_cursor: 'next-page',
    result: [
      {
        identity: { name: 'torghut-ta-0', uid: 'pod-uid' },
        tracking: { 'argocd.argoproj.io/tracking-id': 'torghut:/Pod:torghut/torghut-ta-0' },
        owners: [{ uid: 'parent-uid' }],
        placement: { nodeName: 'turin' },
        containers: [{ imageID: 'docker-pullable://ta@sha256:digest' }],
      },
    ],
  })
  expect(JSON.stringify(result)).not.toMatch(/unprojected|hidden|private/)
})

it('reads exact release evidence via the fixed Kargo API and rejects paths, secrets and mixed exact/list parameters', async () => {
  const read = vi.fn(async () => ({
    metadata: { namespace: 'agents-release', name: 'freight-a' },
    images: [
      {
        digest: 'sha256:digest',
        annotations: { 'ai.proompteng.github-actions-run-id': '12345', hidden: 'not-exposed' },
      },
    ],
  }))
  const signal = new AbortController().signal
  await expect(
    readFleetEvidence({ resource: 'freights', namespace: 'agents-release', name: 'freight-a' }, read, signal),
  ).resolves.toMatchObject({
    result: { images: [{ digest: 'sha256:digest', 'ai.proompteng.github-actions-run-id': '12345' }] },
  })
  expect(read).toHaveBeenCalledExactlyOnceWith(
    '/apis/kargo.akuity.io/v1alpha1/namespaces/agents-release/freights/freight-a',
    signal,
  )
  for (const args of [
    { resource: 'secrets', namespace: 'agents' },
    { resource: 'freights', namespace: 'agents-release', name: '%2f..' },
    { resource: 'freights', name: 'freight-a' },
    { resource: 'namespaces', namespace: 'agents' },
    { resource: 'pods', namespace: 'agents', name: 'pod-a', cursor: 'cursor' },
  ]) {
    expect(() => readFleetEvidence(args, read, signal)).toThrow()
  }
  expect(read).toHaveBeenCalledTimes(1)
})

it('uses the fixed Temporal Visibility read and returns execution metadata without private attributes', async () => {
  const fetchResource = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({
      nextPageToken: 'cursor+/',
      executions: [
        {
          execution: { workflowId: 'atlas-index', runId: 'run-identifier' },
          type: { name: 'reconcileAtlasRepository' },
          status: 'WORKFLOW_EXECUTION_STATUS_FAILED',
          taskQueue: 'bumba',
          memo: { secret: 'hidden' },
          searchAttributes: { private: 'unprojected' },
        },
      ],
    }),
  )
  const result = await readTemporalEvidence(
    { namespace: 'default', status: 'Failed', limit: 2 },
    createTemporalReader(fetchResource),
    new AbortController().signal,
  )
  const [url, init] = fetchResource.mock.calls[0]!
  expect(url.origin).toBe('http://temporal-frontend.temporal.svc.cluster.local:7243')
  expect(url.pathname).toBe('/api/v1/namespaces/default/workflows')
  expect(url.searchParams.get('query')).toBe('ExecutionStatus = "Failed"')
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { accept: 'application/json' } })
  expect(result).toMatchObject({
    source: 'temporal_visibility',
    next_cursor: 'cursor+/',
    result: [{ execution: { workflowId: 'atlas-index' }, taskQueue: 'bumba' }],
  })
  expect(JSON.stringify(result)).not.toMatch(/hidden|unprojected/)
})
