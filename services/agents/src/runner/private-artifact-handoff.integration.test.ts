import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import type { TokenReviewIdentity } from '../linear-mcp/identity'
import { RUNNER_ARTIFACT_PARAM_KEY, RUNNER_ARTIFACT_SHA256_HEADER, runnerArtifactUploadPath } from '../runner-artifacts'
import { limitAgentRunStatusArtifacts } from '../server/agents-controller/agentrun-artifacts'
import { buildRunSpecContext, resolveRunOutputArtifacts, submitJobRun } from '../server/agents-controller/job-runtime'
import { observeJobRunner, runnerStatusOutputArtifacts } from '../server/agents-controller/runner-status'
import { RESOURCE_MAP } from '../server/kube-types'
import { createRunnerArtifactHandlers } from '../server/v1/runner-artifacts'
import { STEERING_AUDIENCE } from '../steering/schema'
import { STEERING_RUN_RESOURCE } from '../steering/store'

import { runAgyCliAdapter } from './agy-cli'
import type { AgentRunnerSpec } from './spec'

const RUN_VERSION = 'agents.proompteng.ai/v1alpha1'

const sha256Hex = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

const loadAgyUltraManifests = () => {
  const raw = readFileSync(
    new URL('../../../../argocd/applications/agents/agy-ultra-agent.yaml', import.meta.url),
    'utf8',
  )
  const docs = parseAllDocuments(raw).map((document) => document.toJS() as Record<string, unknown>)
  const provider = docs.find((doc) => doc.kind === 'AgentProvider')
  const agent = docs.find((doc) => doc.kind === 'Agent')
  if (!provider || !agent) throw new Error('agy-ultra-agent.yaml must define AgentProvider and Agent')
  return { provider, agent }
}

const readIncomingBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

type FakeRgwState = {
  objects: Map<string, Buffer>
  requests: Array<{
    method: string
    path: string
    authorization: string | undefined
    ifNoneMatch: string | undefined
    contentSha256: string | undefined
    status: number
  }>
  putStatusOverride?: number
  getStatusOverride?: number
  corruptReadback?: boolean
}

const startFakeRgw = async (bucket: string, accessKey: string) => {
  const state: FakeRgwState = {
    objects: new Map(),
    requests: [],
  }
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readIncomingBody(req)
    const method = req.method ?? 'GET'
    const path = req.url ?? '/'
    const authorization = req.headers.authorization
    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined
    const contentSha256 =
      typeof req.headers['x-amz-content-sha256'] === 'string' ? req.headers['x-amz-content-sha256'] : undefined
    const prefix = `/${bucket}/`
    const key = path.startsWith(prefix) ? decodeURIComponent(path.slice(prefix.length)) : ''

    const record = (status: number) => {
      state.requests.push({ method, path, authorization, ifNoneMatch, contentSha256, status })
    }

    if (!authorization?.startsWith(`AWS4-HMAC-SHA256 Credential=${accessKey}/`) || contentSha256 !== sha256Hex(body)) {
      record(403)
      res.writeHead(403).end('SignatureDoesNotMatch')
      return
    }

    if (method === 'PUT') {
      if (state.putStatusOverride !== undefined) {
        record(state.putStatusOverride)
        res.writeHead(state.putStatusOverride).end()
        return
      }
      if (ifNoneMatch === '*' && state.objects.has(key)) {
        record(412)
        res.writeHead(412).end('PreconditionFailed')
        return
      }
      state.objects.set(key, body)
      record(200)
      res.writeHead(200, { etag: `"${sha256Hex(body)}"` }).end()
      return
    }

    if (method === 'GET') {
      if (state.getStatusOverride !== undefined) {
        record(state.getStatusOverride)
        res.writeHead(state.getStatusOverride).end()
        return
      }
      const stored = state.objects.get(key)
      if (!stored) {
        record(404)
        res.writeHead(404).end('NoSuchKey')
        return
      }
      const responseBody = state.corruptReadback ? Buffer.concat([stored, Buffer.from('corrupted')]) : stored
      record(200)
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(responseBody)
      return
    }

    record(405)
    res.writeHead(405).end()
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fake RGW did not bind to TCP port')

  return {
    state,
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const createControllerFixture = async (options: {
  agentRun: Record<string, unknown>
  otherAgentRun?: Record<string, unknown>
  provider: Record<string, unknown>
  agent: Record<string, unknown>
  rgwEndpoint?: string
  bucket?: string
  includeArtifactSecret?: boolean
  podJobUid?: string
}) => {
  const namespace = 'agents'
  const runName = (options.agentRun.metadata as { name: string }).name
  const runUid = (options.agentRun.metadata as { uid: string }).uid
  const jobName = `${runName}-job`
  const jobUid = `${runName}-job-uid`
  const podName = `${runName}-pod`
  const podUid = `${runName}-pod-uid`

  const resources = new Map<string, Record<string, unknown>>()
  resources.set(`${STEERING_RUN_RESOURCE}/${namespace}/${runName}`, options.agentRun)
  resources.set(`${RESOURCE_MAP.Agent}/${namespace}/agy-ultra`, options.agent)
  resources.set(`${RESOURCE_MAP.AgentProvider}/${namespace}/agy-ultra`, options.provider)
  resources.set(`job/${namespace}/${jobName}`, {
    metadata: {
      name: jobName,
      namespace,
      uid: jobUid,
      ownerReferences: [{ apiVersion: RUN_VERSION, kind: 'AgentRun', name: runName, uid: runUid }],
    },
  })
  resources.set(`pod/${namespace}/${podName}`, {
    metadata: {
      name: podName,
      namespace,
      uid: podUid,
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: jobName, uid: options.podJobUid ?? jobUid }],
    },
    spec: { serviceAccountName: 'agy-ultra' },
    status: { phase: 'Running' },
  })

  if (options.otherAgentRun) {
    const otherName = (options.otherAgentRun.metadata as { name: string }).name
    const otherUid = (options.otherAgentRun.metadata as { uid: string }).uid
    resources.set(`${STEERING_RUN_RESOURCE}/${namespace}/${otherName}`, options.otherAgentRun)
    resources.set(`job/${namespace}/${otherName}-job`, {
      metadata: {
        name: `${otherName}-job`,
        namespace,
        uid: `${otherName}-job-uid`,
        ownerReferences: [{ apiVersion: RUN_VERSION, kind: 'AgentRun', name: otherName, uid: otherUid }],
      },
    })
  }

  if (options.includeArtifactSecret !== false) {
    resources.set(`secret/${namespace}/agents-artifacts`, {
      metadata: { name: 'agents-artifacts', namespace },
      data: {
        AWS_ACCESS_KEY_ID: Buffer.from('rgw-access-key').toString('base64'),
        AWS_SECRET_ACCESS_KEY: Buffer.from('rgw-secret-key').toString('base64'),
      },
    })
  }

  const kube = {
    get: vi.fn(async (kind: string, name: string, ns: string) =>
      structuredClone(resources.get(`${kind}/${ns}/${name}`) ?? null),
    ),
  }

  const caller: TokenReviewIdentity = {
    authenticated: true,
    error: null,
    username: 'system:serviceaccount:agents:agy-ultra',
    groups: ['system:serviceaccounts:agents'],
    audiences: [STEERING_AUDIENCE],
    extra: {
      'authentication.kubernetes.io/pod-name': [podName],
      'authentication.kubernetes.io/pod-uid': [podUid],
    },
  }

  const review = vi.fn(async (token: string, audience?: string): Promise<TokenReviewIdentity> => {
    if (token === 'valid-steering-token' && audience === STEERING_AUDIENCE) return caller
    if (token === 'colab-audience-token') {
      return { ...caller, audiences: ['agents.proompteng.ai/colab-mcp'] }
    }
    return { ...caller, authenticated: false, audiences: [] }
  })

  const handlers = createRunnerArtifactHandlers({
    kube,
    review,
    namespaces: ['agents'],
    env: {
      ...(options.rgwEndpoint ? { AGENTS_ARTIFACTS_ENDPOINT: options.rgwEndpoint } : {}),
      ...(options.bucket ? { AGENTS_ARTIFACTS_BUCKET: options.bucket } : {}),
    },
    now: () => new Date('2026-12-09T03:30:00.000Z'),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readIncomingBody(req)
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/v1\/agent-runs\/([^/]+)\/artifacts\/([^/]+)$/.exec(url.pathname)
    if (!match?.[1] || !match[2] || req.method !== 'PUT') {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
      return
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
      else if (Array.isArray(value)) headers.set(key, value.join(', '))
    }
    const webReq = new Request(url, {
      method: req.method,
      headers,
      body: new Uint8Array(body),
    })
    const webRes = await handlers.upload(webReq, match[1], match[2])
    const responseBody = Buffer.from(await webRes.arrayBuffer())
    const responseHeaders: Record<string, string> = {}
    webRes.headers.forEach((value, key) => {
      responseHeaders[key] = value
    })
    res.writeHead(webRes.status, responseHeaders).end(responseBody)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('controller runner listener did not bind to TCP port')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    kube,
    review,
    resources,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const makeFakeAgyBinary = async (
  dir: string,
  options: { stagedPath: string; payload: string; envDumpPath: string; symlinkTarget?: string },
) => {
  const binaryPath = join(dir, 'fake-agy')
  const writeStep = options.symlinkTarget
    ? `symlinkSync(${JSON.stringify(options.symlinkTarget)}, ${JSON.stringify(options.stagedPath)})`
    : `writeFileSync(${JSON.stringify(options.stagedPath)}, ${JSON.stringify(options.payload)}, 'utf8')`
  await writeFile(
    binaryPath,
    `#!/usr/bin/env bun
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
readFileSync(0, 'utf8')
writeFileSync(${JSON.stringify(options.envDumpPath)}, JSON.stringify(Object.keys(process.env).sort()))
mkdirSync(dirname(${JSON.stringify(options.stagedPath)}), { recursive: true })
${writeStep}
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-handoff' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-handoff', status: 'SUCCESS', response: 'Staged sanitized artifact.' } }))
`,
    'utf8',
  )
  await chmod(binaryPath, 0o755)
  return binaryPath
}

describe('agy-ultra private artifact handoff integration', () => {
  beforeEach(() => {
    for (const key of [
      'CODEX_SYSTEM_PROMPT_PATH',
      'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
      'CODEX_SYSTEM_PROMPT_REQUIRED',
      'AGENT_RUN_NAME',
      'AGENT_RUN_NAMESPACE',
      'AGENT_RUN_UID',
      'AGENT_RUN_POD_NAME',
      'AGENTS_STEERING_RUNNER_URL',
      'AGENTS_STEERING_TOKEN_PATH',
      'AGENTS_ARTIFACTS_ENDPOINT',
      'AGENTS_ARTIFACTS_BUCKET',
      'AGENTS_ARTIFACTS_ACCESS_KEY_ID',
      'AGENTS_ARTIFACTS_SECRET_ACCESS_KEY',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
    ]) {
      vi.stubEnv(key, '')
    }
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('retains operator-declared staged artifacts via controller transport with SHA-256 readback and zero Pod S3 credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-ok-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())

    const stagedPath = join(dir, 'staged', 'canonical-scores.json')
    const canonicalPayload = `${JSON.stringify({ schema: 'generic.scores.v1', rows: 27, checksum: 'exact' })}\n`
    const expectedSha256 = sha256Hex(canonicalPayload)
    const expectedKey = 'agentruns/agents/agy-ultra-scores/run-uid-1/canonical-scores.json'

    const parameters = {
      [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
        { name: 'canonical-scores', path: stagedPath, key: 'canonical-scores.json' },
      ]),
    }

    const agentRun = {
      metadata: { name: 'agy-ultra-scores', namespace: 'agents', uid: 'run-uid-1' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' }, parameters },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-scores-job', namespace: 'agents', uid: 'agy-ultra-scores-job-uid' },
      },
    }

    const controller = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
    })
    onTestFinished(() => controller.close())

    // 1. Exercise real submitJobRun with real agy-ultra-agent.yaml to prove Pod spec & agent-runner.json contract.
    vi.stubEnv('AGENTS_STEERING_RUNNER_URL', controller.baseUrl)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const applied: Record<string, unknown>[] = []
    const submitKube = {
      get: vi.fn(async () => null),
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        applied.push(resource)
        return { ...resource, metadata: { ...(resource.metadata as object), uid: 'agy-ultra-scores-job-uid' } }
      }),
    }
    await submitJobRun(
      submitKube as never,
      agentRun,
      agent,
      provider,
      { text: 'Stage sanitized score file outside Git.' },
      null,
      'agents',
      'registry.example/agents-codex-runner:test',
      'job',
      { parameters },
    )

    const job = applied.find((item) => item.kind === 'Job')
    const podSpec = ((job?.spec as Record<string, unknown>)?.template as Record<string, unknown>)?.spec as Record<
      string,
      unknown
    >
    const [container] = podSpec.containers as Array<Record<string, unknown>>
    const containerEnvNames = ((container?.env as Array<{ name: string }>) ?? []).map((entry) => entry.name)
    expect(podSpec.serviceAccountName).toBe('agy-ultra')
    expect(podSpec.automountServiceAccountToken).toBe(false)
    expect(container?.envFrom).toBeUndefined()
    expect(containerEnvNames.some((name) => /^(AWS_|MINIO_|AGENTS_ARTIFACTS_)/.test(name))).toBe(false)

    const specConfigMap = applied.find(
      (item) =>
        item.kind === 'ConfigMap' && typeof (item.data as Record<string, unknown>)?.['agent-runner.json'] === 'string',
    )
    const specData = specConfigMap?.data as Record<string, string>
    const generatedRunSpec = JSON.parse(specData['run.json']!) as Record<string, unknown>
    const generatedRunnerSpec = JSON.parse(specData['agent-runner.json']!) as AgentRunnerSpec
    expect(generatedRunSpec.artifacts).toContainEqual({
      name: 'canonical-scores',
      path: stagedPath,
      key: expectedKey,
    })

    // 2. Run real runAgyCliAdapter against the generated runner spec & real loopback controller + RGW.
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const tokenPath = join(dir, 'steering-token')
    const envDumpPath = join(dir, 'model-env-keys.json')
    await writeFile(runPath, specData['run.json']!, 'utf8')
    await writeFile(tokenPath, 'valid-steering-token\n', { mode: 0o600 })
    const fakeAgy = await makeFakeAgyBinary(dir, { stagedPath, payload: canonicalPayload, envDumpPath })

    const exitCode = await runAgyCliAdapter(
      {
        ...generatedRunnerSpec,
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      {
        binaryPath: fakeAgy,
        cwd: dir,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        adcAuth: false,
      },
      {
        env: {
          PATH: process.env.PATH,
          HOME: join(dir, 'home'),
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_NAME: 'agy-ultra-scores',
          AGENT_RUN_UID: 'run-uid-1',
          AGENTS_STEERING_RUNNER_URL: controller.baseUrl,
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
        },
      },
    )

    expect(exitCode).toBe(0)

    // Model subprocess must see zero S3 credentials and zero steering transport env vars.
    const modelEnvKeys = JSON.parse(await readFile(envDumpPath, 'utf8')) as string[]
    expect(modelEnvKeys).not.toContain('AGENTS_STEERING_TOKEN_PATH')
    expect(modelEnvKeys).not.toContain('AGENTS_STEERING_RUNNER_URL')
    expect(modelEnvKeys.some((name) => /^(AWS_|MINIO_|AGENTS_ARTIFACTS_)/.test(name))).toBe(false)

    // RGW received conditional SigV4 PUT (If-None-Match: *) followed by independent GET readback.
    expect(rgw.state.requests).toHaveLength(2)
    expect(rgw.state.requests[0]).toMatchObject({
      method: 'PUT',
      path: `/agents-artifacts/${expectedKey}`,
      ifNoneMatch: '*',
      contentSha256: expectedSha256,
      status: 200,
    })
    expect(rgw.state.requests[0]?.authorization).toContain(
      'SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date',
    )
    expect(rgw.state.requests[1]).toMatchObject({
      method: 'GET',
      path: `/agents-artifacts/${expectedKey}`,
      status: 200,
    })
    expect(rgw.state.objects.get(expectedKey)?.toString('utf8')).toBe(canonicalPayload)

    // Runner terminal status records verified readback SHA-256 and propagates cleanly through observeJobRunner.
    const statusRaw = await readFile(statusPath, 'utf8')
    const statusJson = JSON.parse(statusRaw) as Record<string, unknown>
    expect(statusJson).toMatchObject({
      status: 'succeeded',
      exitCode: 0,
    })
    const observed = await observeJobRunner(
      {
        list: async () => ({
          items: [
            {
              metadata: { name: 'agy-ultra-scores-pod' },
              status: {
                containerStatuses: [{ name: 'agent-runner', state: { terminated: { message: statusRaw } } }],
              },
            },
          ],
        }),
        logs: async () => '',
      },
      'agents',
      'agy-ultra-scores-job',
    )
    const runnerArtifacts = runnerStatusOutputArtifacts(observed.status!)
    expect(runnerArtifacts).toContainEqual({
      name: 'canonical-scores',
      path: stagedPath,
      key: expectedKey,
      url: `s3://agents-artifacts/${expectedKey}`,
      sha256: expectedSha256,
      bytes: Buffer.byteLength(canonicalPayload),
      verifiedReadback: true,
    })
    const limited = limitAgentRunStatusArtifacts(runnerArtifacts, { maxEntries: 50, strict: true, urlMaxLength: 2048 })
    expect(limited.strictViolation).toBe(false)
    expect(limited.artifacts).toContainEqual({
      name: 'canonical-scores',
      path: stagedPath,
      key: expectedKey,
      url: `s3://agents-artifacts/${expectedKey}`,
    })

    // Idempotent retry: re-uploading identical bytes hits RGW 412 and succeeds via independent GET readback.
    const retryResponse = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: expectedSha256,
        },
        body: canonicalPayload,
      },
    )
    expect(retryResponse.status).toBe(200)
    expect(await retryResponse.json()).toEqual({
      ok: true,
      artifact: {
        name: 'canonical-scores',
        key: expectedKey,
        url: `s3://agents-artifacts/${expectedKey}`,
        sha256: expectedSha256,
        bytes: Buffer.byteLength(canonicalPayload),
        verifiedReadback: true,
      },
    })
    expect(rgw.state.requests.slice(2)).toMatchObject([
      { method: 'PUT', status: 412 },
      { method: 'GET', status: 200 },
    ])
  })

  it('keeps standard agy-ultra runs without declared keyed artifacts free of artifact uploads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-noop-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider } = loadAgyUltraManifests()
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const stagedPath = join(dir, 'unused.json')
    const envDumpPath = join(dir, 'env.json')
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'No artifact upload' } }))
    const fakeAgy = await makeFakeAgyBinary(dir, { stagedPath, payload: '{}', envDumpPath })

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
        providerSpec: {
          outputArtifacts: (
            provider.spec as {
              outputArtifacts: AgentRunnerSpec['providerSpec'] extends infer P
                ? P extends { outputArtifacts?: infer O }
                  ? O
                  : never
                : never
            }
          ).outputArtifacts,
        },
      },
      { binaryPath: fakeAgy, cwd: dir, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
      { env: { PATH: process.env.PATH, HOME: join(dir, 'home') } },
    )
    expect(exitCode).toBe(0)
  })

  it('rejects unauthorized cross-run, wrong-audience, undeclared, terminal, conflict, symlink, and key-escape attempts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-deny-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())

    const stagedPath = join(dir, 'canonical-scores.json')
    const payload = '{"ok":true}\n'
    const payloadSha = sha256Hex(payload)
    const runKey = 'agentruns/agents/agy-ultra-scores/run-uid-1/canonical-scores.json'

    const agentRun = {
      metadata: { name: 'agy-ultra-scores', namespace: 'agents', uid: 'run-uid-1' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'canonical-scores', path: stagedPath, key: 'canonical-scores.json' },
          ]),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-scores-job', namespace: 'agents', uid: 'agy-ultra-scores-job-uid' },
      },
    }
    const otherAgentRun = {
      metadata: { name: 'agy-ultra-other', namespace: 'agents', uid: 'run-uid-2' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'canonical-scores', path: stagedPath, key: 'canonical-scores.json' },
          ]),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-other-job', namespace: 'agents', uid: 'agy-ultra-other-job-uid' },
      },
    }

    const controller = await createControllerFixture({
      agentRun,
      otherAgentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
    })
    onTestFinished(() => controller.close())

    // 1. Cross-run upload with valid steering token from run-1 targeting run-2 -> 403
    const crossRun = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-other', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-2',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(crossRun.status).toBe(403)

    // 2. Wrong audience token -> 401
    const wrongAudience = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer colab-audience-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(wrongAudience.status).toBe(401)

    // 3. Undeclared artifact name -> 403
    const undeclared = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'undeclared-file'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(undeclared.status).toBe(403)

    // 4. Digest header mismatch -> 400 (zero S3 writes)
    const badDigest = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: '0'.repeat(64),
        },
        body: payload,
      },
    )
    expect(badDigest.status).toBe(400)
    expect(rgw.state.requests).toHaveLength(0)

    // 5. Overwrite attempt with different bytes against existing object -> 409 Conflict
    rgw.state.objects.set(runKey, Buffer.from('{"existing":true}\n'))
    const conflict = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(conflict.status).toBe(409)
    expect(rgw.state.objects.get(runKey)?.toString('utf8')).toBe('{"existing":true}\n')

    // 6. Terminal AgentRun cannot accept uploads -> 403
    const storedRun = controller.resources.get(`${STEERING_RUN_RESOURCE}/agents/agy-ultra-scores`)!
    ;(storedRun.status as Record<string, unknown>).phase = 'Succeeded'
    const terminalAttempt = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(terminalAttempt.status).toBe(403)
    ;(storedRun.status as Record<string, unknown>).phase = 'Running'

    // 6b. Stale Pod from a previous Job UID cannot upload -> 403
    const staleController = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
      podJobUid: 'stale-previous-job-uid',
    })
    onTestFinished(() => staleController.close())
    const staleAttempt = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-scores', 'agents', 'canonical-scores'), staleController.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-1',
          [RUNNER_ARTIFACT_SHA256_HEADER]: payloadSha,
        },
        body: payload,
      },
    )
    expect(staleAttempt.status).toBe(403)

    // 7. Key-escape and forbidden-path declarations are rejected at controller resolution time.
    const ctx = buildRunSpecContext(agentRun, agent, {}, {}, null, null)
    for (const badParams of [
      JSON.stringify([{ name: 'escape', path: '/tmp/a.json', key: 'agentruns/agents/other/uid/a.json' }]),
      JSON.stringify([{ name: 'escape', path: '/tmp/a.json', key: '../other.json' }]),
      JSON.stringify([{ name: 'escape', path: '/tmp/a.json', key: 'runner-telemetry/a.json' }]),
      JSON.stringify([{ name: 'escape', path: '/tmp/{{ inputs.x }}.json', key: 'a.json' }]),
      JSON.stringify([{ name: 'escape', path: '/var/run/agy-ultra-session/antigravity-oauth-token', key: 'tok.json' }]),
    ]) {
      expect(() =>
        resolveRunOutputArtifacts(provider.spec as Record<string, unknown>, ctx, {
          [RUNNER_ARTIFACT_PARAM_KEY]: badParams,
        }),
      ).toThrow()
    }

    // 8. Symlink staging exfiltration attempt fails closed in runner BEFORE contacting controller.
    const secretFile = join(dir, 'sensitive-target.txt')
    const symlinkPath = join(dir, 'symlink-scores.json')
    await writeFile(secretFile, 'top-secret-token', 'utf8')
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const tokenPath = join(dir, 'token')
    const envDumpPath = join(dir, 'symlink-env.json')
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'symlink test' } }))
    await writeFile(tokenPath, 'valid-steering-token')
    const fakeAgy = await makeFakeAgyBinary(dir, {
      stagedPath: symlinkPath,
      payload: '',
      envDumpPath,
      symlinkTarget: secretFile,
    })
    controller.review.mockClear()
    await expect(
      runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
          providerSpec: {
            outputArtifacts: [{ name: 'canonical-scores', path: symlinkPath, key: runKey }],
          },
        },
        { binaryPath: fakeAgy, cwd: dir, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          env: {
            PATH: process.env.PATH,
            HOME: join(dir, 'home'),
            AGENT_RUN_NAMESPACE: 'agents',
            AGENT_RUN_NAME: 'agy-ultra-scores',
            AGENT_RUN_UID: 'run-uid-1',
            AGENTS_STEERING_RUNNER_URL: controller.baseUrl,
            AGENTS_STEERING_TOKEN_PATH: tokenPath,
          },
        },
      ),
    ).rejects.toThrow('cannot be a symlink')
    expect(controller.review).not.toHaveBeenCalled()
  })

  it('fails closed before Pod exit when storage credentials are missing, S3 is unavailable, readback is corrupted, or transport is unreachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-unavail-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const stagedPath = join(dir, 'canonical-scores.json')
    const payload = '{"scores":[1,2,3]}\n'
    const runKey = 'agentruns/agents/agy-ultra-scores/run-uid-1/canonical-scores.json'
    const runPath = join(dir, 'run.json')
    const tokenPath = join(dir, 'token')
    const envDumpPath = join(dir, 'env.json')
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'unavailable test' } }))
    await writeFile(tokenPath, 'valid-steering-token')
    const fakeAgy = await makeFakeAgyBinary(dir, { stagedPath, payload, envDumpPath })

    const agentRun = {
      metadata: { name: 'agy-ultra-scores', namespace: 'agents', uid: 'run-uid-1' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'canonical-scores', path: stagedPath, key: 'canonical-scores.json' },
          ]),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-scores-job', namespace: 'agents', uid: 'agy-ultra-scores-job-uid' },
      },
    }

    const runWithBaseUrl = async (baseUrl: string, suffix: string) => {
      const statusPath = join(dir, `status-${suffix}.json`)
      const logPath = join(dir, `runner-${suffix}.log`)
      let caught: Error | null = null
      try {
        await runAgyCliAdapter(
          {
            provider: 'agy-ultra',
            payloads: { eventFilePath: runPath },
            artifacts: { statusPath, logPath },
            providerSpec: {
              outputArtifacts: [{ name: 'canonical-scores', path: stagedPath, key: runKey }],
            },
          },
          { binaryPath: fakeAgy, cwd: dir, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
          {
            env: {
              PATH: process.env.PATH,
              HOME: join(dir, 'home'),
              AGENT_RUN_NAMESPACE: 'agents',
              AGENT_RUN_NAME: 'agy-ultra-scores',
              AGENT_RUN_UID: 'run-uid-1',
              AGENTS_STEERING_RUNNER_URL: baseUrl,
              AGENTS_STEERING_TOKEN_PATH: tokenPath,
            },
          },
        )
      } catch (error) {
        caught = error as Error
      }
      const status = JSON.parse(await readFile(statusPath, 'utf8')) as {
        status: string
        exitCode: number
        artifacts?: { outputArtifacts?: Array<{ name: string; url?: string }> }
      }
      return { caught, status }
    }

    // 1. Missing secret/agents-artifacts on controller -> HTTP 503 -> runner fails closed.
    const noSecretController = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: 'http://127.0.0.1:1',
      bucket: 'agents-artifacts',
      includeArtifactSecret: false,
    })
    onTestFinished(() => noSecretController.close())
    const missingSecret = await runWithBaseUrl(noSecretController.baseUrl, 'missing-secret')
    expect(missingSecret.caught?.message).toContain('HTTP 503')
    expect(missingSecret.status.status).toBe('failed')
    expect(missingSecret.status.exitCode).toBe(1)
    expect(
      missingSecret.status.artifacts?.outputArtifacts?.find((a) => a.name === 'canonical-scores')?.url,
    ).toBeUndefined()

    // 2. S3 storage returns 503 on PUT -> HTTP 503 -> runner fails closed.
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())
    const liveController = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
    })
    onTestFinished(() => liveController.close())

    rgw.state.putStatusOverride = 503
    const s3Down = await runWithBaseUrl(liveController.baseUrl, 's3-down')
    expect(s3Down.caught?.message).toContain('HTTP 503')
    expect(s3Down.status.status).toBe('failed')
    rgw.state.putStatusOverride = undefined

    // 3. Corrupted S3 GET readback (SHA-256 mismatch) -> HTTP 502 -> runner fails closed before Pod exit.
    rgw.state.corruptReadback = true
    const badReadback = await runWithBaseUrl(liveController.baseUrl, 'bad-readback')
    expect(badReadback.caught?.message).toContain('HTTP 502')
    expect(badReadback.status.status).toBe('failed')
    expect(
      badReadback.status.artifacts?.outputArtifacts?.find((a) => a.name === 'canonical-scores')?.url,
    ).toBeUndefined()
    rgw.state.corruptReadback = false

    // 4. Controller transport unreachable -> runner fails closed before Pod exit.
    const closedServer = createServer()
    closedServer.listen(0, '127.0.0.1')
    await once(closedServer, 'listening')
    const closedPort = (closedServer.address() as { port: number }).port
    closedServer.close()
    const unreachable = await runWithBaseUrl(`http://127.0.0.1:${closedPort}`, 'unreachable')
    expect(unreachable.caught).not.toBeNull()
    expect(unreachable.status.status).toBe('failed')
    expect(unreachable.status.exitCode).toBe(1)
  })
})
