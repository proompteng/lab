import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { KubernetesClient } from '../kube-types'

import { getAgentRunLogsHandler } from './agent-run-logs'

const requests: Array<{ path: string | undefined; authorization: string | undefined; range: string | undefined }> = []
let oversized = false
let longLine = false
const server = createServer((request, response) => {
  requests.push({ path: request.url, authorization: request.headers.authorization, range: request.headers.range })
  const date = String(request.headers['x-amz-date'])
  const payloadHash = String(request.headers['x-amz-content-sha256'])
  const scope = `${date.slice(0, 8)}/us-east-1/s3/aws4_request`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonical = [
    request.method,
    request.url,
    '',
    `host:${request.headers.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${date}\n`,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest()
  const signingKey = hmac(hmac(hmac(hmac('AWS4test-secret', date.slice(0, 8)), 'us-east-1'), 's3'), 'aws4_request')
  const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n')
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex')
  if (
    request.headers.authorization !==
    `AWS4-HMAC-SHA256 Credential=test-access/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  ) {
    response.writeHead(403)
    response.end('SignatureDoesNotMatch')
    return
  }
  if (oversized) {
    response.writeHead(200)
    response.end('x'.repeat(524289))
    return
  }
  if (longLine) {
    const content = Buffer.from('x'.repeat(300_000) + '\ncompleted\n')
    const bytes = Number(request.headers.range?.match(/bytes=-(\d+)/)?.[1])
    const start = Math.max(0, content.length - bytes)
    response.writeHead(206, { 'content-range': `bytes ${start}-${content.length - 1}/${content.length}` })
    response.end(content.subarray(start))
    return
  }
  if (!request.headers.range) {
    const full = '{"event":"first"}\n{"event":"last"}\n'
    response.writeHead(200, { 'content-length': String(Buffer.byteLength(full)) })
    response.end(full)
    return
  }
  response.writeHead(206, { 'content-range': 'bytes 100-199/200' })
  response.end('partial-record\n{"event":"first"}\n{"event":"last"}\n')
})
let endpoint = ''
beforeAll(async () => {
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test address')
  endpoint = `http://127.0.0.1:${address.port}`
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
})

const fixture = () => {
  oversized = false
  longLine = false
  requests.length = 0
  const kube: KubernetesClient = {
    apply: vi.fn(async () => ({})),
    applyManifest: vi.fn(async () => ({})),
    applyStatus: vi.fn(async () => ({})),
    createManifest: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    get: vi.fn(async () => ({
      data: {
        AWS_ACCESS_KEY_ID: Buffer.from('test-access').toString('base64'),
        AWS_SECRET_ACCESS_KEY: Buffer.from('test-secret').toString('base64'),
      },
    })),
    list: vi.fn(async () => ({ items: [] })),
    listEvents: vi.fn(async () => ({ items: [] })),
    logs: vi.fn(async () => ''),
  }
  const close = vi.fn(async () => {})
  const deps = {
    kubeClient: kube,
    env: { AGENTS_ARTIFACTS_ENDPOINT: endpoint, AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts' },
    storeFactory: () => ({
      ready: Promise.resolve(),
      close,
      getAgentRunByExternalRunId: async () => ({
        id: 'record',
        agentName: 'agent',
        deliveryId: 'delivery',
        provider: 'job',
        status: 'Succeeded',
        externalRunId: 'run-1',
        payload: {
          request: { namespace: 'agents', secrets: ['agents-artifacts'] },
          resource: {
            metadata: { namespace: 'agents' },
            status: {
              artifacts: [{ name: 'runner-log', url: 's3://agents-artifacts/runs/run-1.events.jsonl' }],
              runner: { telemetry: { podName: 'run-1-job-pod' } },
            },
          },
        },
      }),
    }),
  }
  return { kube, close, deps }
}

describe('retained runner log transport', () => {
  it('preserves the connector byte budget for retained logs with an oversized line', async () => {
    const f = fixture()
    longLine = true
    const response = await getAgentRunLogsHandler(
      new Request('http://test/logs?name=run-1&namespace=agents&tailLines=100'),
      { ...f.deps, maxBytes: 131072 },
    )
    expect(response.status).toBe(200)
    const value = await response.json()
    expect(Buffer.byteLength(value.logs)).toBeLessThanOrEqual(131072)
    expect(value.logs).toContain('completed\n')
    expect(value.truncated).toBe(true)
    expect(requests[0]?.range).toBe('bytes=-131071')
  })
  it('retrieves a bounded authenticated S3 tail after the Pod is gone', async () => {
    const f = fixture()
    const response = await getAgentRunLogsHandler(
      new Request('http://test/logs?name=run-1&namespace=agents&tailLines=1'),
      f.deps,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      source: 'artifact',
      logs: '{"event":"last"}\n',
      truncated: true,
      pod: 'run-1-job-pod',
    })
    expect(requests).toEqual([
      {
        path: '/agents-artifacts/runs/run-1.events.jsonl',
        authorization: expect.stringContaining('AWS4-HMAC-SHA256 Credential=test-access/'),
        range: 'bytes=-524288',
      },
    ])
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.kube.logs).not.toHaveBeenCalled()
  })

  it('rejects another namespace before reading storage credentials', async () => {
    const f = fixture()
    const response = await getAgentRunLogsHandler(new Request('http://test/logs?name=run-1&namespace=other'), f.deps)
    expect(response.status).toBe(404)
    expect(f.kube.get).not.toHaveBeenCalled()
    expect(requests).toEqual([])
  })

  it('rejects an explicit Pod that does not belong to the retained snapshot', async () => {
    const f = fixture()
    const response = await getAgentRunLogsHandler(
      new Request('http://test/logs?name=run-1&namespace=agents&pod=other'),
      f.deps,
    )
    expect(response.status).toBe(404)
    expect(requests).toEqual([])
  })

  it('fails instead of accepting an upstream body that ignores the byte bound', async () => {
    const f = fixture()
    oversized = true
    const response = await getAgentRunLogsHandler(new Request('http://test/logs?name=run-1&namespace=agents'), f.deps)
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: 'retained log response exceeds its byte budget' })
  })

  it('reads a verified controller-retained scoped runner-log for a credential-free run after Pod deletion', async () => {
    const f = fixture()
    const key = 'agentruns/agents/run-1/uid-1/logs/runner.log'
    const url = `s3://agents-artifacts/${key}`
    const fullLog = '{"event":"first"}\n{"event":"last"}\n'
    const sha256 = createHash('sha256').update(fullLog).digest('hex')
    const deps = {
      ...f.deps,
      storeFactory: () => ({
        ready: Promise.resolve(),
        close: f.close,
        getAgentRunByExternalRunId: async () => ({
          id: 'record-cred-free',
          agentName: 'agy-ultra',
          deliveryId: 'delivery-cred-free',
          provider: 'job',
          status: 'Succeeded',
          externalRunId: 'run-1',
          payload: {
            request: { namespace: 'agents' },
            resource: {
              metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
              spec: {
                parameters: {
                  outputArtifacts: JSON.stringify([
                    { name: 'runner-log', path: '/workspace/.agent/runner.log', key: 'logs/runner.log' },
                  ]),
                },
              },
              status: {
                artifacts: [
                  { name: 'runner-log', path: '/workspace/.agent/runner.log', key },
                  { name: 'runner-log', path: '/workspace/.agent/runner.log', key, url },
                ],
                runner: {
                  status: 'succeeded',
                  telemetry: { podName: 'run-1-job-pod' },
                  artifacts: {
                    outputArtifacts: [
                      {
                        name: 'runner-log',
                        path: '/workspace/.agent/runner.log',
                        key,
                        url,
                        sha256,
                        bytes: Buffer.byteLength(fullLog),
                        verifiedReadback: true,
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      }),
    }

    const response = await getAgentRunLogsHandler(
      new Request('http://test/v1/control-plane/logs?name=run-1&namespace=agents&tailLines=1'),
      deps,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      source: 'artifact',
      logs: '{"event":"last"}\n',
      truncated: true,
      pod: 'run-1-job-pod',
      artifact: { name: 'runner-log', key, url, sha256 },
    })
    expect(f.kube.get).toHaveBeenCalledWith('secret', 'agents-artifacts', 'agents')
    expect(requests).toEqual([
      {
        path: `/agents-artifacts/${key}`,
        authorization: expect.stringContaining('AWS4-HMAC-SHA256 Credential=test-access/'),
        range: undefined,
      },
    ])
    expect(f.kube.logs).not.toHaveBeenCalled()
  })

  it('fails closed when retained runner-log bytes do not match verified receipt sha256', async () => {
    const f = fixture()
    const key = 'agentruns/agents/run-1/uid-1/logs/runner.log'
    const url = `s3://agents-artifacts/${key}`
    const wrongSha256 = createHash('sha256').update('different-content').digest('hex')
    const deps = {
      ...f.deps,
      storeFactory: () => ({
        ready: Promise.resolve(),
        close: f.close,
        getAgentRunByExternalRunId: async () => ({
          id: 'record-cred-free-corrupt',
          agentName: 'agy-ultra',
          deliveryId: 'delivery-cred-free-corrupt',
          provider: 'job',
          status: 'Succeeded',
          externalRunId: 'run-1',
          payload: {
            request: { namespace: 'agents' },
            resource: {
              metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
              status: {
                artifacts: [{ name: 'runner-log', key, url }],
                runner: {
                  status: 'succeeded',
                  telemetry: { podName: 'run-1-job-pod' },
                  artifacts: {
                    outputArtifacts: [
                      {
                        name: 'runner-log',
                        key,
                        url,
                        sha256: wrongSha256,
                        bytes: 17,
                        verifiedReadback: true,
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      }),
    }

    const response = await getAgentRunLogsHandler(
      new Request('http://test/v1/control-plane/logs?name=run-1&namespace=agents&tailLines=1'),
      deps,
    )
    expect(response.status).toBe(502)
  })

  it('rejects unverified declared keys, unknown/mismatched keys, cross-run keys, and out-of-scope namespaces for credential-free runs without reading credentials or S3', async () => {
    const sha256 = createHash('sha256').update('log').digest('hex')
    const validKey = 'agentruns/agents/run-1/uid-1/logs/runner.log'
    const cases: Array<{
      label: string
      expectedStatus: number
      namespace?: string
      env?: NodeJS.ProcessEnv
      resource: Record<string, unknown>
    }> = [
      {
        label: 'declared runner-result key only (unverified)',
        expectedStatus: 404,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {
            parameters: {
              outputArtifacts: JSON.stringify([
                { name: 'runner-result', path: '/workspace/.agent/result.json', key: 'result.json' },
              ]),
            },
          },
          status: {
            artifacts: [
              {
                name: 'runner-result',
                path: '/workspace/.agent/result.json',
                key: 'agentruns/agents/run-1/uid-1/result.json',
              },
            ],
            runner: { telemetry: { podName: 'run-1-job-pod' } },
          },
        },
      },
      {
        label: 'declared runner-log key without url or verified receipt',
        expectedStatus: 404,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {
            parameters: {
              outputArtifacts: JSON.stringify([
                { name: 'runner-log', path: '/workspace/.agent/runner.log', key: 'logs/runner.log' },
              ]),
            },
          },
          status: {
            artifacts: [{ name: 'runner-log', path: '/workspace/.agent/runner.log', key: validKey }],
            runner: { telemetry: { podName: 'run-1-job-pod' } },
          },
        },
      },
      {
        label: 'observed runner-log url without verifiedReadback receipt',
        expectedStatus: 502,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {},
          status: {
            artifacts: [{ name: 'runner-log', key: validKey, url: `s3://agents-artifacts/${validKey}` }],
            runner: {
              telemetry: { podName: 'run-1-job-pod' },
              artifacts: {
                outputArtifacts: [{ name: 'runner-log', key: validKey, url: `s3://agents-artifacts/${validKey}` }],
              },
            },
          },
        },
      },
      {
        label: 'unknown key differing from declared runner-log parameter',
        expectedStatus: 502,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {
            parameters: {
              outputArtifacts: JSON.stringify([
                { name: 'runner-log', path: '/workspace/.agent/runner.log', key: 'logs/expected.log' },
              ]),
            },
          },
          status: {
            artifacts: [
              {
                name: 'runner-log',
                key: 'agentruns/agents/run-1/uid-1/logs/unknown.log',
                url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/logs/unknown.log',
              },
            ],
            runner: {
              telemetry: { podName: 'run-1-job-pod' },
              artifacts: {
                outputArtifacts: [
                  {
                    name: 'runner-log',
                    key: 'agentruns/agents/run-1/uid-1/logs/unknown.log',
                    url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/logs/unknown.log',
                    sha256,
                    bytes: 3,
                    verifiedReadback: true,
                  },
                ],
              },
            },
          },
        },
      },
      {
        label: 'cross-artifact key pointing at another declared artifact',
        expectedStatus: 502,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {
            parameters: {
              outputArtifacts: JSON.stringify([
                { name: 'canonical-scores', path: '/tmp/scores.json', key: 'scores.json' },
              ]),
            },
          },
          status: {
            artifacts: [
              { name: 'canonical-scores', key: 'agentruns/agents/run-1/uid-1/scores.json' },
              {
                name: 'runner-log',
                key: 'agentruns/agents/run-1/uid-1/scores.json',
                url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/scores.json',
              },
            ],
            runner: {
              telemetry: { podName: 'run-1-job-pod' },
              artifacts: {
                outputArtifacts: [
                  {
                    name: 'runner-log',
                    key: 'agentruns/agents/run-1/uid-1/scores.json',
                    url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/scores.json',
                    sha256,
                    bytes: 3,
                    verifiedReadback: true,
                  },
                ],
              },
            },
          },
        },
      },
      {
        label: 'cross-run scoped key belonging to another run UID',
        expectedStatus: 502,
        resource: {
          metadata: { name: 'run-1', namespace: 'agents', uid: 'uid-1' },
          spec: {},
          status: {
            artifacts: [
              {
                name: 'runner-log',
                key: 'agentruns/agents/run-1/other-uid/logs/runner.log',
                url: 's3://agents-artifacts/agentruns/agents/run-1/other-uid/logs/runner.log',
              },
            ],
            runner: {
              telemetry: { podName: 'run-1-job-pod' },
              artifacts: {
                outputArtifacts: [
                  {
                    name: 'runner-log',
                    key: 'agentruns/agents/run-1/other-uid/logs/runner.log',
                    url: 's3://agents-artifacts/agentruns/agents/run-1/other-uid/logs/runner.log',
                    sha256,
                    bytes: 3,
                    verifiedReadback: true,
                  },
                ],
              },
            },
          },
        },
      },
      {
        label: 'namespace outside AGENTS_CONTROLLER_NAMESPACES policy',
        expectedStatus: 502,
        namespace: 'other-ns',
        env: {
          AGENTS_ARTIFACTS_ENDPOINT: endpoint,
          AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
          AGENTS_CONTROLLER_NAMESPACES: 'agents',
        },
        resource: {
          metadata: { name: 'run-1', namespace: 'other-ns', uid: 'uid-1' },
          spec: {},
          status: {
            artifacts: [
              {
                name: 'runner-log',
                key: 'agentruns/other-ns/run-1/uid-1/logs/runner.log',
                url: 's3://agents-artifacts/agentruns/other-ns/run-1/uid-1/logs/runner.log',
              },
            ],
            runner: {
              telemetry: { podName: 'run-1-job-pod' },
              artifacts: {
                outputArtifacts: [
                  {
                    name: 'runner-log',
                    key: 'agentruns/other-ns/run-1/uid-1/logs/runner.log',
                    url: 's3://agents-artifacts/agentruns/other-ns/run-1/uid-1/logs/runner.log',
                    sha256,
                    bytes: 3,
                    verifiedReadback: true,
                  },
                ],
              },
            },
          },
        },
      },
    ]

    for (const testCase of cases) {
      const f = fixture()
      const targetNamespace = testCase.namespace ?? 'agents'
      const response = await getAgentRunLogsHandler(
        new Request(`http://test/v1/control-plane/logs?name=run-1&namespace=${targetNamespace}`),
        {
          ...f.deps,
          ...(testCase.env ? { env: testCase.env } : {}),
          storeFactory: () => ({
            ready: Promise.resolve(),
            close: f.close,
            getAgentRunByExternalRunId: async () => ({
              id: 'record-denied',
              agentName: 'agy-ultra',
              deliveryId: 'delivery-denied',
              provider: 'job',
              status: 'Succeeded',
              externalRunId: 'run-1',
              payload: {
                request: { namespace: targetNamespace },
                resource: testCase.resource,
              },
            }),
          }),
        },
      )
      expect(response.status, testCase.label).toBe(testCase.expectedStatus)
      expect(f.kube.get, testCase.label).not.toHaveBeenCalled()
      expect(requests, testCase.label).toEqual([])
    }
  })
})
