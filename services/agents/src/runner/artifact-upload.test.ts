import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { resolveArtifactUploadConfig } from '../artifact-storage'
import { uploadOutputArtifacts } from './artifact-upload'

describe('agent runner artifact upload', () => {
  it('resolves storage config from canonical and reflected secret env names', () => {
    expect(
      resolveArtifactUploadConfig({
        MINIO_ENDPOINT: 'rook-ceph-rgw-objectstore.rook-ceph.svc.cluster.local:80',
        MINIO_BUCKET: 'agents-artifacts',
        accesskey: 'minio-access',
        secretkey: 'minio-secret',
        MINIO_SECURE: 'false',
      }),
    ).toMatchObject({
      endpoint: 'http://rook-ceph-rgw-objectstore.rook-ceph.svc.cluster.local:80',
      bucket: 'agents-artifacts',
      accessKey: 'minio-access',
      secretKey: 'minio-secret',
      region: 'us-east-1',
      secure: false,
    })
  })

  it('uploads keyed outputArtifacts with S3-compatible SigV4 PUT and returns stable artifact references', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-artifacts-'))
    const artifactPath = join(dir, 'codex-artifact.json')
    await writeFile(artifactPath, '{"ok":true}\n', 'utf8')

    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init })
      return new Response('', { status: 200 })
    })

    const uploaded = await uploadOutputArtifacts(
      [
        {
          name: 'codex-artifact',
          path: artifactPath,
          key: 'codex-research/run-1/codex-artifact.json',
        },
      ],
      {
        env: {
          AGENTS_ARTIFACTS_ENDPOINT: 'http://storage.internal:9000',
          AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
          AGENTS_ARTIFACTS_ACCESS_KEY_ID: 'access',
          AGENTS_ARTIFACTS_SECRET_ACCESS_KEY: 'secret',
        },
        fetch: fetchImpl as unknown as typeof fetch,
        now: () => new Date('2026-05-19T12:00:00.000Z'),
      },
    )

    expect(uploaded).toEqual([
      {
        name: 'codex-artifact',
        path: artifactPath,
        key: 'codex-research/run-1/codex-artifact.json',
        url: 's3://agents-artifacts/codex-research/run-1/codex-artifact.json',
      },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe(
      'http://storage.internal:9000/agents-artifacts/codex-research/run-1/codex-artifact.json',
    )
    expect(requests[0]?.init?.method).toBe('PUT')
    expect(requests[0]?.init?.headers).toMatchObject({
      'x-amz-date': '20260519T120000Z',
    })
    expect(String((requests[0]?.init?.headers as Record<string, string>).Authorization)).toContain(
      'AWS4-HMAC-SHA256 Credential=access/20260519/us-east-1/s3/aws4_request',
    )
  })

  it('requires storage config when an outputArtifact declares an upload key', async () => {
    await expect(
      uploadOutputArtifacts([{ name: 'codex-artifact', path: '/tmp/missing.json', key: 'codex/research.json' }], {
        env: {},
      }),
    ).rejects.toThrow('artifact upload is required')
  })

  it('leaves unkeyed outputArtifacts as local descriptors without storage config', async () => {
    await expect(
      uploadOutputArtifacts([{ name: 'runner-log', path: '/workspace/.agent/runner.log' }], { env: {} }),
    ).resolves.toEqual([{ name: 'runner-log', path: '/workspace/.agent/runner.log' }])
  })

  it('uses controller transport when endpoint and bucket are configured without Pod S3 credentials and retries HTTP 429', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-artifacts-runner-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const artifactPath = join(dir, 'scores.json')
    const tokenPath = join(dir, 'steering-token')
    const payload = '{"ok":true}\n'
    const sha256 = createHash('sha256').update(payload).digest('hex')
    await writeFile(artifactPath, payload, 'utf8')
    await writeFile(tokenPath, 'pod-steering-token\n', 'utf8')

    let attempts = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      attempts += 1
      const requestUrl = url instanceof Request ? url.url : url.toString()
      expect(requestUrl).toBe('http://controller.local:8091/v1/agent-runs/run-1/artifacts/scores?namespace=agents')
      expect(init?.method).toBe('PUT')
      if (attempts === 1) {
        return new Response(JSON.stringify({ ok: false, error: 'busy' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          artifact: {
            name: 'scores',
            key: 'agentruns/agents/run-1/uid-1/scores.json',
            url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/scores.json',
            sha256,
            bytes: Buffer.byteLength(payload),
            verifiedReadback: true,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const uploaded = await uploadOutputArtifacts(
      [{ name: 'scores', path: artifactPath, key: 'agentruns/agents/run-1/uid-1/scores.json' }],
      {
        env: {
          // Matches codex-agentprovider.yaml / google-agentprovider.yaml envTemplate without Pod S3 keys.
          AGENTS_ARTIFACTS_ENDPOINT: 'http://rook-ceph-rgw-objectstore.rook-ceph.svc:80',
          AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
          AGENTS_STEERING_RUNNER_URL: 'http://controller.local:8091',
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
          AGENT_RUN_NAME: 'run-1',
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_UID: 'uid-1',
        },
        fetch: fetchImpl as unknown as typeof fetch,
      },
    )

    expect(attempts).toBe(2)
    expect(uploaded).toEqual([
      {
        name: 'scores',
        path: artifactPath,
        key: 'agentruns/agents/run-1/uid-1/scores.json',
        url: 's3://agents-artifacts/agentruns/agents/run-1/uid-1/scores.json',
        sha256,
        bytes: Buffer.byteLength(payload),
        verifiedReadback: true,
      },
    ])
  })
})
