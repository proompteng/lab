import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseAllDocuments } from 'yaml'

import type { TokenReviewIdentity } from '../linear-mcp/identity'
import { RUNNER_ARTIFACT_PARAM_KEY, RUNNER_ARTIFACT_SHA256_HEADER, runnerArtifactUploadPath } from '../runner-artifacts'
import { limitAgentRunStatusArtifacts } from '../server/agents-controller/agentrun-artifacts'
import { buildRunSpecContext, resolveRunOutputArtifacts, submitJobRun } from '../server/agents-controller/job-runtime'
import {
  mergeAgentRunArtifacts,
  observeJobRunner,
  runnerStatusForAgentRunStatus,
  runnerStatusOutputArtifacts,
} from '../server/agents-controller/runner-status'
import { RESOURCE_MAP } from '../server/kube-types'
import { setProviderAuthorizerForTest } from '../server/provider-auth/ofz-client'
import { getAgentRunLogsHandler } from '../server/v1/agent-run-logs'
import { createRunnerArtifactHandlers } from '../server/v1/runner-artifacts'
import {
  createRunnerListenerHandler,
  createSteeringHandlers,
  RUNNER_STEERING_MAX_BODY_BYTES,
} from '../server/v1/steering'
import { STEERING_AUDIENCE } from '../steering/schema'
import { STEERING_RUN_RESOURCE } from '../steering/store'

import { runAgyCliAdapter } from './agy-cli'
import { uploadOutputArtifacts } from './artifact-upload'
import type { AgentRunnerSpec } from './spec'

const AGENT_RUNNER_ENTRYPOINT = fileURLToPath(new URL('../../scripts/codex/agent-runner.ts', import.meta.url))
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

const toWebRequestStream = (req: IncomingMessage) => {
  let closed = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  const onData = (chunk: Buffer) => {
    if (closed) return
    streamController?.enqueue(new Uint8Array(chunk))
  }
  const onEnd = () => {
    if (closed) return
    closed = true
    streamController?.close()
  }
  const onError = (error: Error) => {
    if (closed) return
    closed = true
    streamController?.error(error)
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onError)
    },
    cancel() {
      closed = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.resume()
    },
  })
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
  putDelayMs?: number
  activePuts: number
  maxConcurrentPuts: number
}

const startFakeRgw = async (bucket: string, accessKey: string) => {
  const state: FakeRgwState = {
    objects: new Map(),
    requests: [],
    activePuts: 0,
    maxConcurrentPuts: 0,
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
      state.activePuts += 1
      state.maxConcurrentPuts = Math.max(state.maxConcurrentPuts, state.activePuts)
      try {
        if (state.putDelayMs) {
          await sleep(state.putDelayMs)
        }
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
      } finally {
        state.activePuts -= 1
      }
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
      // RFC 9110 / S3 GetObject: If-None-Match: * on an existing object returns 304 Not Modified.
      if (ifNoneMatch === '*') {
        record(304)
        res.writeHead(304).end()
        return
      }
      const responseBody = state.corruptReadback ? Buffer.concat([stored, Buffer.from('corrupted')]) : stored
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
      const suffixMatch = rangeHeader?.match(/^bytes=-(\d+)$/)
      if (suffixMatch) {
        const suffixBytes = Number(suffixMatch[1])
        const start = Math.max(0, responseBody.byteLength - suffixBytes)
        const slice = responseBody.subarray(start)
        record(206)
        res
          .writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': String(slice.byteLength),
            'content-range': `bytes ${start}-${Math.max(start, responseBody.byteLength - 1)}/${responseBody.byteLength}`,
          })
          .end(slice)
        return
      }
      record(200)
      res
        .writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(responseBody.byteLength),
        })
        .end(responseBody)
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
  namespaces?: readonly string[]
  env?: NodeJS.ProcessEnv
  maxBytes?: number
  maxConcurrentUploads?: number
  maxInFlightBytes?: number
}) => {
  const namespace = 'agents'
  const runName = (options.agentRun.metadata as { name: string }).name
  const runUid = (options.agentRun.metadata as { uid: string }).uid
  const jobName = `${runName}-job`
  const jobUid = `${runName}-job-uid`
  const podName = `${runName}-pod`
  const podUid = `${runName}-pod-uid`

  const agentName = (options.agent.metadata as { name: string }).name
  const providerName = (options.provider.metadata as { name: string }).name
  const resources = new Map<string, Record<string, unknown>>()
  resources.set(`${STEERING_RUN_RESOURCE}/${namespace}/${runName}`, options.agentRun)
  resources.set(`${RESOURCE_MAP.Agent}/${namespace}/${agentName}`, options.agent)
  resources.set(`${RESOURCE_MAP.AgentProvider}/${namespace}/${providerName}`, options.provider)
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
    list: vi.fn(async () => ({ items: [] })),
    logs: vi.fn(async () => ''),
    createManifest: vi.fn(async (manifest: string, ns?: string | null) => {
      const object = JSON.parse(manifest) as Record<string, unknown>
      const metadata = (object.metadata as Record<string, unknown>) ?? {}
      metadata.resourceVersion = '1'
      object.metadata = metadata
      resources.set(`configmap/${ns ?? namespace}/${String(metadata.name)}`, object)
      return object
    }),
    patch: vi.fn(async (_resource: string, name: string, ns: string, patch: Record<string, unknown>) => {
      const existing = resources.get(`configmap/${ns}/${name}`) ?? {}
      const updated = { ...existing, data: patch.data }
      resources.set(`configmap/${ns}/${name}`, updated)
      return updated
    }),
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

  const artifactHandlers = createRunnerArtifactHandlers({
    kube,
    review,
    namespaces: options.namespaces,
    env: {
      ...(options.rgwEndpoint ? { AGENTS_ARTIFACTS_ENDPOINT: options.rgwEndpoint } : {}),
      ...(options.bucket ? { AGENTS_ARTIFACTS_BUCKET: options.bucket } : {}),
      ...options.env,
    },
    maxBytes: options.maxBytes,
    maxConcurrentUploads: options.maxConcurrentUploads,
    maxInFlightBytes: options.maxInFlightBytes,
    now: () => new Date('2026-12-09T03:30:00.000Z'),
  })
  const steeringHandlers = createSteeringHandlers({
    kube,
    review,
    checkAccess: vi.fn(async () => false),
  })
  const artifactUploadCalls = vi.fn()
  const listener = createRunnerListenerHandler({
    steering: () => steeringHandlers,
    artifacts: () => ({
      upload: (request, rawRunName, rawArtifactName) => {
        artifactUploadCalls(rawRunName, rawArtifactName)
        return artifactHandlers.upload(request, rawRunName, rawArtifactName)
      },
    }),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
      else if (Array.isArray(value)) headers.set(key, value.join(', '))
    }
    const method = req.method ?? 'GET'
    const canCarryBody = method !== 'GET' && method !== 'HEAD'
    const webReq = new Request(url, {
      method,
      headers,
      ...(canCarryBody
        ? ({
            body: toWebRequestStream(req),
            duplex: 'half',
          } as RequestInit)
        : {}),
    })
    const webRes = await listener(webReq)
    const responseBody = Buffer.from(await webRes.arrayBuffer())
    const responseHeaders: Record<string, string> = {}
    webRes.headers.forEach((value, key) => {
      responseHeaders[key] = value
    })
    if (!req.complete) {
      responseHeaders.connection = 'close'
    }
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
    artifactUploadCalls,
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
    setProviderAuthorizerForTest({
      authorize: vi.fn(async () => ({
        allowed: true,
        auditReceiptId: 'audit-handoff-launch',
        revision: '1',
        recoveryGeneration: 1,
        grantId: 'grant-handoff-1',
        leaseId: 'receipt-handoff-1',
        issuerHumanId: 'human-owner',
        expiresAtUnixMs: Date.now() + 120_000,
        reason: '',
      })),
      revoke: vi.fn(),
    })
  })

  afterEach(() => {
    setProviderAuthorizerForTest(null)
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
      ifNoneMatch: undefined,
      status: 200,
    })
    expect(rgw.state.requests[1]?.authorization).not.toContain('if-none-match')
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
      'Complete',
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
      sha256: expectedSha256,
      bytes: Buffer.byteLength(canonicalPayload),
      verifiedReadback: true,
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
    controller.artifactUploadCalls.mockClear()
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
    expect(controller.artifactUploadCalls).not.toHaveBeenCalled()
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

  it('enforces the 4 KiB bound on steering and unmatched routes on the shared 16 MiB runner listener', async () => {
    const { provider, agent } = loadAgyUltraManifests()
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())

    const agentRun = {
      metadata: { name: 'agy-ultra-bounds', namespace: 'agents', uid: 'run-uid-bounds' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'payload', path: '/tmp/payload.bin', key: 'payload.bin' },
          ]),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-bounds-job', namespace: 'agents', uid: 'agy-ultra-bounds-job-uid' },
      },
    }
    const controller = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
      maxBytes: 128 * 1024,
    })
    onTestFinished(() => controller.close())

    // 1. Valid steering poll works with no body.
    const pollOk = await fetch(
      new URL('/v1/agent-runs/agy-ultra-bounds/steering?namespace=agents&runner=true', controller.baseUrl),
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-bounds',
        },
      },
    )
    expect(pollOk.status).toBe(200)

    // 2. Steering ack > 4 KiB fails with 413 before reaching Kubernetes auth/store.
    controller.review.mockClear()
    const oversizedAck = await fetch(
      new URL(
        '/v1/agent-runs/agy-ultra-bounds/steering/00000000-0000-4000-8000-000000000001/ack?namespace=agents',
        controller.baseUrl,
      ),
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-bounds',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'applied', note: 'x'.repeat(RUNNER_STEERING_MAX_BODY_BYTES + 1) }),
      },
    )
    expect(oversizedAck.status).toBe(413)
    expect(controller.review).not.toHaveBeenCalled()

    // 3. Unmatched route (e.g. operator /steer) with body > 4 KiB fails with 413.
    const oversizedOther = await fetch(
      new URL('/v1/agent-runs/agy-ultra-bounds/steer?namespace=agents', controller.baseUrl),
      {
        method: 'POST',
        body: 'x'.repeat(RUNNER_STEERING_MAX_BODY_BYTES + 1),
      },
    )
    expect(oversizedOther.status).toBe(413)

    // 4. Artifact upload > 4 KiB succeeds while > maxBytes returns 413.
    const validUploadBody = Buffer.alloc(64 * 1024, 0x42)
    const uploadOk = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-bounds', 'agents', 'payload'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-bounds',
          [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex(validUploadBody),
        },
        body: validUploadBody,
      },
    )
    expect(uploadOk.status).toBe(200)

    const oversizedUploadBody = Buffer.alloc(128 * 1024 + 1, 0x43)
    const oversizedUpload = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-bounds', 'agents', 'payload'), controller.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-bounds',
          [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex(oversizedUploadBody),
        },
        body: oversizedUploadBody,
      },
    )
    expect(oversizedUpload.status).toBe(413)
  })

  it('bounds concurrency and in-flight memory under 20-way upload contention while completing all 20 verified uploads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-20way-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    rgw.state.putDelayMs = 20
    onTestFinished(() => rgw.close())

    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'valid-steering-token\n', { mode: 0o600 })

    const artifactSpecs = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const name = `shard-${index}`
        const path = join(dir, `${name}.bin`)
        const payload = Buffer.alloc(256 * 1024, index + 1)
        await writeFile(path, payload)
        return {
          name,
          path,
          key: `${name}.bin`,
          scopedKey: `agentruns/agents/agy-ultra-burst/run-uid-burst/${name}.bin`,
          sha256: sha256Hex(payload),
          bytes: payload.byteLength,
        }
      }),
    )

    const agentRun = {
      metadata: { name: 'agy-ultra-burst', namespace: 'agents', uid: 'run-uid-burst' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify(
            artifactSpecs.map(({ name, path, key }) => ({ name, path, key })),
          ),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-burst-job', namespace: 'agents', uid: 'agy-ultra-burst-job-uid' },
      },
    }

    // Cap in-flight budget at 512 KiB (= at most 2 concurrent 256 KiB uploads) to prove both slot & byte bounds.
    const controller = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
      maxBytes: 512 * 1024,
      maxConcurrentUploads: 4,
      maxInFlightBytes: 512 * 1024,
    })
    onTestFinished(() => controller.close())

    const env = {
      AGENT_RUN_NAMESPACE: 'agents',
      AGENT_RUN_NAME: 'agy-ultra-burst',
      AGENT_RUN_UID: 'run-uid-burst',
      AGENTS_STEERING_RUNNER_URL: controller.baseUrl,
      AGENTS_STEERING_TOKEN_PATH: tokenPath,
    }

    const results = await Promise.all(
      artifactSpecs.map((item) =>
        uploadOutputArtifacts([{ name: item.name, path: item.path, key: item.scopedKey }], { env }),
      ),
    )

    expect(rgw.state.maxConcurrentPuts).toBeLessThanOrEqual(2)
    expect(rgw.state.objects.size).toBe(20)
    for (let i = 0; i < artifactSpecs.length; i++) {
      const expected = artifactSpecs[i]!
      expect(results[i]).toEqual([
        {
          name: expected.name,
          path: expected.path,
          key: expected.scopedKey,
          url: `s3://agents-artifacts/${expected.scopedKey}`,
          sha256: expected.sha256,
          bytes: expected.bytes,
          verifiedReadback: true,
        },
      ])
    }
  })

  it('rejects missing/directory/duplicate-key artifacts, oversized existing conflicts as 409, and out-of-scope default namespaces', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-edge-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())

    const agentRun = {
      metadata: { name: 'agy-ultra-edge', namespace: 'agents', uid: 'run-uid-edge' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'small-file', path: join(dir, 'small.json'), key: 'small.json' },
          ]),
        },
      },
      status: {
        phase: 'Running',
        runtimeRef: { type: 'job', name: 'agy-ultra-edge-job', namespace: 'agents', uid: 'agy-ultra-edge-job-uid' },
      },
    }

    // 1. Duplicate resolved keys are rejected at controller resolution time.
    const ctx = buildRunSpecContext(agentRun, agent, {}, {}, null, null)
    expect(() =>
      resolveRunOutputArtifacts(provider.spec as Record<string, unknown>, ctx, {
        [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
          { name: 'first', path: '/tmp/first.json', key: 'shared.json' },
          { name: 'second', path: '/tmp/second.json', key: 'shared.json' },
        ]),
      }),
    ).toThrow('duplicate object key')

    // 2. Default namespace scope fails closed to AGENTS_NAMESPACE ('agents') when AGENTS_CONTROLLER_NAMESPACES is unset.
    const defaultScopeController = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
      maxBytes: 64,
    })
    onTestFinished(() => defaultScopeController.close())

    const otherNamespace = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-edge', 'other-ns', 'small-file'), defaultScopeController.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-edge',
          [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex('ok'),
        },
        body: 'ok',
      },
    )
    expect(otherNamespace.status).toBe(403)

    // 3. Existing S3 object larger than maxBytes returns 409 Conflict (not 502) on conditional PUT collision.
    const runKey = 'agentruns/agents/agy-ultra-edge/run-uid-edge/small.json'
    rgw.state.objects.set(runKey, Buffer.alloc(128, 0x7a))
    const oversizedConflict = await fetch(
      new URL(runnerArtifactUploadPath('agy-ultra-edge', 'agents', 'small-file'), defaultScopeController.baseUrl),
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer valid-steering-token',
          'x-agent-run-uid': 'run-uid-edge',
          [RUNNER_ARTIFACT_SHA256_HEADER]: sha256Hex('tiny'),
        },
        body: 'tiny',
      },
    )
    expect(oversizedConflict.status).toBe(409)

    // 4. Missing file and directory fail closed in runner before contacting controller.
    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'valid-steering-token\n', { mode: 0o600 })
    const dirArtifact = join(dir, 'as-dir')
    await mkdir(dirArtifact)
    const runnerEnv = {
      AGENT_RUN_NAMESPACE: 'agents',
      AGENT_RUN_NAME: 'agy-ultra-edge',
      AGENT_RUN_UID: 'run-uid-edge',
      AGENTS_STEERING_RUNNER_URL: defaultScopeController.baseUrl,
      AGENTS_STEERING_TOKEN_PATH: tokenPath,
    }
    defaultScopeController.review.mockClear()
    await expect(
      uploadOutputArtifacts([{ name: 'small-file', path: join(dir, 'does-not-exist.json'), key: runKey }], {
        env: runnerEnv,
      }),
    ).rejects.toThrow()
    await expect(
      uploadOutputArtifacts([{ name: 'small-file', path: dirArtifact, key: runKey }], {
        env: runnerEnv,
      }),
    ).rejects.toThrow('not a regular file')
    expect(defaultScopeController.review).not.toHaveBeenCalled()
  })

  it('reads a credential-free run retained runner-log after Pod deletion through /v1/control-plane/logs and blocks unverified declared keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-private-handoff-retained-log-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const { provider, agent } = loadAgyUltraManifests()
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const tokenPath = join(dir, 'steering-token')
    const fakeAgyPath = join(dir, 'fake-agy')
    await writeFile(tokenPath, 'valid-steering-token\n', { mode: 0o600 })
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-retained-log' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-retained-log', status: 'SUCCESS', response: 'RETAINED_LOG_OK' } }))
`,
      { mode: 0o700 },
    )

    const parameters = {
      [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([{ name: 'runner-result', path: resultPath, key: 'result.json' }]),
    }
    const agentRun = {
      apiVersion: RUN_VERSION,
      kind: 'AgentRun',
      metadata: { name: 'agy-ultra-retained-log', namespace: 'agents', uid: 'run-uid-retained-log' },
      spec: {
        agentRef: { name: 'agy-ultra' },
        runtime: { type: 'job' },
        parameters,
        implementation: { inline: { text: 'Persist scoped runner log without Pod S3 credentials.' } },
      },
      status: {
        phase: 'Running',
        runtimeRef: {
          type: 'job',
          name: 'agy-ultra-retained-log-job',
          namespace: 'agents',
          uid: 'agy-ultra-retained-log-job-uid',
        },
      },
    }

    const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
    onTestFinished(() => rgw.close())
    const controller = await createControllerFixture({
      agentRun,
      provider,
      agent,
      rgwEndpoint: rgw.endpoint,
      bucket: 'agents-artifacts',
    })
    onTestFinished(() => controller.close())

    const applied: Record<string, unknown>[] = []
    const submitKube = {
      apply: vi.fn(async (resource: Record<string, unknown>) => {
        applied.push(resource)
        return resource
      }),
      get: vi.fn(async () => null),
    }
    vi.stubEnv('AGENTS_STEERING_RUNNER_URL', controller.baseUrl)
    await submitJobRun(
      submitKube as never,
      agentRun,
      agent,
      provider,
      { text: 'Persist scoped runner log without Pod S3 credentials.' },
      null,
      'agents',
      'registry.example/agents-codex-runner:test',
      'job',
      { parameters },
    )

    const specConfigMap = applied.find(
      (item) =>
        item.kind === 'ConfigMap' &&
        typeof (item.data as Record<string, unknown> | undefined)?.['run.json'] === 'string',
    )
    const specData = (specConfigMap?.data ?? {}) as Record<string, string>
    const runSpec = JSON.parse(specData['run.json']!) as Record<string, unknown>
    const runnerSpec = JSON.parse(specData['agent-runner.json']!) as AgentRunnerSpec
    await writeFile(runPath, JSON.stringify(runSpec))

    const exitCode = await runAgyCliAdapter(
      {
        ...runnerSpec,
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, resultPath, logPath },
        providerSpec: {
          outputArtifacts: (runnerSpec.providerSpec?.outputArtifacts ?? []).map((entry) =>
            entry.name === 'runner-log' ? { ...entry, path: logPath } : entry,
          ),
        },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false, prompt: 'test' },
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_NAME: 'agy-ultra-retained-log',
          AGENT_RUN_UID: 'run-uid-retained-log',
          AGENT_RUN_POD_NAME: 'agy-ultra-retained-log-pod',
          AGENTS_STEERING_RUNNER_URL: controller.baseUrl,
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
        },
      },
    )
    expect(exitCode).toBe(0)

    const statusRaw = await readFile(statusPath, 'utf8')
    const observed = await observeJobRunner(
      {
        list: async () => ({
          items: [
            {
              metadata: { name: 'agy-ultra-retained-log-pod' },
              status: {
                containerStatuses: [{ name: 'agent-runner', state: { terminated: { message: statusRaw } } }],
              },
            },
          ],
        }),
        logs: async () => '',
      },
      'agents',
      'agy-ultra-retained-log-job',
      'Complete',
    )
    expect(observed.status).not.toBeNull()
    const mergedArtifacts = mergeAgentRunArtifacts(runSpec.artifacts, runnerStatusOutputArtifacts(observed.status!))
    const limitedArtifacts = limitAgentRunStatusArtifacts(mergedArtifacts, {
      maxEntries: 50,
      strict: true,
      urlMaxLength: 2048,
    })
    expect(limitedArtifacts.strictViolation).toBe(false)

    const reconciledResource = {
      ...agentRun,
      status: {
        ...agentRun.status,
        phase: 'Succeeded',
        artifacts: limitedArtifacts.artifacts,
        runner: runnerStatusForAgentRunStatus(observed.status!),
      },
    }
    const expectedLogKey = 'agentruns/agents/agy-ultra-retained-log/run-uid-retained-log/result.json.events.jsonl'
    expect(rgw.state.objects.has(expectedLogKey)).toBe(true)

    const postPodKube = {
      apply: vi.fn(async () => ({})),
      applyManifest: vi.fn(async () => ({})),
      applyStatus: vi.fn(async () => ({})),
      createManifest: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      patch: vi.fn(async () => ({})),
      get: vi.fn(async (resource: string, name: string, namespace: string) =>
        resource === 'secret' && name === 'agents-artifacts' && namespace === 'agents'
          ? {
              data: {
                AWS_ACCESS_KEY_ID: Buffer.from('rgw-access-key').toString('base64'),
                AWS_SECRET_ACCESS_KEY: Buffer.from('rgw-secret-key').toString('base64'),
              },
            }
          : null,
      ),
      list: vi.fn(async () => ({ items: [] })),
      listEvents: vi.fn(async () => ({ items: [] })),
      logs: vi.fn(async () => ''),
    }
    const logsEnv = {
      AGENTS_ARTIFACTS_ENDPOINT: rgw.endpoint,
      AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
      AGENTS_CONTROLLER_NAMESPACES: 'agents',
    }
    const rgwCountBeforeRead = rgw.state.requests.length
    const allowedResponse = await getAgentRunLogsHandler(
      new Request('http://agents/v1/control-plane/logs?name=agy-ultra-retained-log&namespace=agents'),
      {
        kubeClient: postPodKube,
        env: logsEnv,
        storeFactory: () => ({
          ready: Promise.resolve(),
          close: async () => {},
          getAgentRunByExternalRunId: async () => ({
            id: 'proj-retained-log',
            agentName: 'agy-ultra',
            deliveryId: 'delivery-retained-log',
            provider: 'job',
            status: 'Succeeded',
            externalRunId: 'agy-ultra-retained-log',
            payload: { request: { namespace: 'agents' }, resource: reconciledResource },
          }),
        }),
      },
    )
    expect(allowedResponse.status).toBe(200)
    const allowedBody = (await allowedResponse.json()) as Record<string, unknown>
    expect(allowedBody).toMatchObject({
      ok: true,
      source: 'artifact',
      pod: 'agy-ultra-retained-log-pod',
      artifact: {
        name: 'runner-log',
        key: expectedLogKey,
        url: `s3://agents-artifacts/${expectedLogKey}`,
      },
    })
    expect(String(allowedBody.logs)).toContain('"threadId":"conv-retained-log"')
    expect(String(allowedBody.logs)).toContain('"state":"finished"')
    expect(String(allowedBody.logs)).toBe(rgw.state.objects.get(expectedLogKey)?.toString('utf8'))
    expect(rgw.state.requests.slice(rgwCountBeforeRead)).toMatchObject([
      { method: 'GET', path: `/agents-artifacts/${expectedLogKey}`, status: 200 },
    ])

    // Disallowed: declared key without verified controller receipt must not read credentials or RGW.
    postPodKube.get.mockClear()
    const rgwCountBeforeDenied = rgw.state.requests.length
    const unverifiedResponse = await getAgentRunLogsHandler(
      new Request('http://agents/v1/control-plane/logs?name=agy-ultra-retained-log&namespace=agents'),
      {
        kubeClient: postPodKube,
        env: logsEnv,
        storeFactory: () => ({
          ready: Promise.resolve(),
          close: async () => {},
          getAgentRunByExternalRunId: async () => ({
            id: 'proj-unverified-log',
            agentName: 'agy-ultra',
            deliveryId: 'delivery-unverified-log',
            provider: 'job',
            status: 'Failed',
            externalRunId: 'agy-ultra-retained-log',
            payload: {
              request: { namespace: 'agents' },
              resource: {
                ...agentRun,
                status: {
                  ...agentRun.status,
                  phase: 'Failed',
                  artifacts: runSpec.artifacts,
                },
              },
            },
          }),
        }),
      },
    )
    expect(unverifiedResponse.status).toBe(404)
    expect(postPodKube.get).not.toHaveBeenCalled()
    expect(rgw.state.requests.slice(rgwCountBeforeDenied)).toEqual([])
  })

  it('delivers merged per-run and explicit exec adapter outputArtifacts to the agent-runner uploader', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'exec-explicit-artifacts-e2e-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const explicitStagedDir = join(dir, 'verify')
    await mkdir(explicitStagedDir, { recursive: true })
    const explicitPath = join(explicitStagedDir, 'explicit.json')
    const sharedOverridePath = join(dir, 'shared-override.json')
    const perRunPath = join(dir, 'per-run.json')
    const ignoredTopPath = join(dir, 'ignored-top.json')
    const runPath = join(dir, 'run.json')
    const specPath = join(dir, 'agent-runner.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const tokenPath = join(dir, 'steering-token')
    const scriptPath = join(dir, 'produce.sh')

    await writeFile(tokenPath, 'valid-steering-token\n', { mode: 0o600 })
    await writeFile(
      scriptPath,
      `#!/bin/sh
set -eu
printf '{"kind":"explicit"}\n' > ${JSON.stringify(explicitPath)}
printf '{"kind":"shared-override"}\n' > ${JSON.stringify(sharedOverridePath)}
printf '{"kind":"per-run"}\n' > ${JSON.stringify(perRunPath)}
printf '{"kind":"ignored-top"}\n' > ${JSON.stringify(ignoredTopPath)}
`,
      { mode: 0o700 },
    )

    const cases: Array<{
      label: string
      runName: string
      runUid: string
      explicitArtifacts: Array<Record<string, string>>
      parameters: Record<string, string>
      expectedUploaded: Array<{ name: string; key: string; body: string }>
    }> = [
      {
        label: 'explicit blank adapter.exec.outputArtifacts array',
        runName: 'exec-blank-e2e',
        runUid: 'uid-exec-blank-e2e',
        explicitArtifacts: [] as Array<Record<string, string>>,
        parameters: {
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([{ name: 'per-run', path: perRunPath, key: 'per-run.json' }]),
        },
        expectedUploaded: [
          {
            name: 'per-run',
            key: 'agentruns/agents/exec-blank-e2e/uid-exec-blank-e2e/per-run.json',
            body: '{"kind":"per-run"}\n',
          },
        ],
      },
      {
        label: 'explicit non-empty adapter.exec.outputArtifacts with template key + per-run override/addition',
        runName: 'exec-explicit-e2e',
        runUid: 'uid-exec-explicit-e2e',
        explicitArtifacts: [
          {
            name: 'explicit-report',
            path: `${dir}/{{ inputs.stage }}/explicit.json`,
            key: '{{ inputs.explicitKey }}',
          },
          {
            name: 'shared',
            path: ignoredTopPath,
            key: 'agentruns/agents/exec-explicit-e2e/uid-exec-explicit-e2e/old-shared.json',
          },
        ],
        parameters: {
          stage: 'verify',
          explicitKey: 'agentruns/agents/exec-explicit-e2e/uid-exec-explicit-e2e/explicit.json',
          [RUNNER_ARTIFACT_PARAM_KEY]: JSON.stringify([
            { name: 'shared', path: sharedOverridePath, key: 'shared-override.json' },
            { name: 'per-run', path: perRunPath, key: 'per-run.json' },
          ]),
        },
        expectedUploaded: [
          {
            name: 'explicit-report',
            key: 'agentruns/agents/exec-explicit-e2e/uid-exec-explicit-e2e/explicit.json',
            body: '{"kind":"explicit"}\n',
          },
          {
            name: 'shared',
            key: 'agentruns/agents/exec-explicit-e2e/uid-exec-explicit-e2e/shared-override.json',
            body: '{"kind":"shared-override"}\n',
          },
          {
            name: 'per-run',
            key: 'agentruns/agents/exec-explicit-e2e/uid-exec-explicit-e2e/per-run.json',
            body: '{"kind":"per-run"}\n',
          },
        ],
      },
    ]

    for (const testCase of cases) {
      const rgw = await startFakeRgw('agents-artifacts', 'rgw-access-key')
      onTestFinished(() => rgw.close())

      const provider = {
        apiVersion: RUN_VERSION,
        kind: 'AgentProvider',
        metadata: { name: 'exec-explicit-provider', namespace: 'agents' },
        spec: {
          binary: '/usr/local/bin/agent-runner',
          outputArtifacts: [
            {
              name: 'ignored-top',
              path: ignoredTopPath,
              key: `agentruns/agents/${testCase.runName}/${testCase.runUid}/ignored-top.json`,
            },
          ],
          adapter: {
            type: 'exec',
            exec: {
              binary: '/bin/sh',
              argsTemplate: [scriptPath],
              outputArtifacts: testCase.explicitArtifacts,
            },
          },
        },
      }
      const agent = {
        apiVersion: RUN_VERSION,
        kind: 'Agent',
        metadata: { name: 'exec-explicit-agent', namespace: 'agents' },
        spec: { providerRef: { name: 'exec-explicit-provider' } },
      }
      const agentRun = {
        apiVersion: RUN_VERSION,
        kind: 'AgentRun',
        metadata: { name: testCase.runName, namespace: 'agents', uid: testCase.runUid },
        spec: {
          agentRef: { name: 'exec-explicit-agent' },
          runtime: { type: 'job' },
          parameters: testCase.parameters,
          implementation: { inline: { text: `Exercise ${testCase.label}` } },
        },
        status: {
          phase: 'Running',
          runtimeRef: {
            type: 'job',
            name: `${testCase.runName}-job`,
            namespace: 'agents',
            uid: `${testCase.runName}-job-uid`,
          },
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

      const applied: Record<string, unknown>[] = []
      const submitKube = {
        apply: vi.fn(async (resource: Record<string, unknown>) => {
          applied.push(resource)
          return resource
        }),
        get: vi.fn(async () => null),
      }
      vi.stubEnv('AGENTS_STEERING_RUNNER_URL', controller.baseUrl)
      await submitJobRun(
        submitKube as never,
        agentRun,
        agent,
        provider,
        { text: `Exercise ${testCase.label}` },
        null,
        'agents',
        'registry.example/agents-codex-runner:test',
        'job',
        { parameters: testCase.parameters },
      )

      const specConfigMap = applied.find(
        (item) =>
          item.kind === 'ConfigMap' &&
          typeof (item.data as Record<string, unknown> | undefined)?.['run.json'] === 'string',
      )
      const specData = (specConfigMap?.data ?? {}) as Record<string, string>
      const runnerSpec = JSON.parse(specData['agent-runner.json']!) as AgentRunnerSpec
      await writeFile(runPath, specData['run.json']!)
      await writeFile(
        specPath,
        JSON.stringify({
          ...runnerSpec,
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        }),
      )

      const runner = spawn('bun', [AGENT_RUNNER_ENTRYPOINT, specPath], {
        cwd: dir,
        env: {
          HOME: dir,
          PATH: process.env.PATH ?? '',
          AGENT_RUN_NAMESPACE: 'agents',
          AGENT_RUN_NAME: testCase.runName,
          AGENT_RUN_UID: testCase.runUid,
          AGENTS_STEERING_RUNNER_URL: controller.baseUrl,
          AGENTS_STEERING_TOKEN_PATH: tokenPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      runner.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      const [exitCode] = (await once(runner, 'close')) as [number | null, NodeJS.Signals | null]
      expect(exitCode, `${testCase.label}: ${stderr}`).toBe(0)

      expect([...rgw.state.objects.keys()].sort(), testCase.label).toEqual(
        testCase.expectedUploaded.map((item) => item.key).sort(),
      )
      const status = JSON.parse(await readFile(statusPath, 'utf8')) as {
        status: string
        artifacts: { outputArtifacts: Array<Record<string, unknown>> }
      }
      expect(status.status, testCase.label).toBe('succeeded')
      for (const expected of testCase.expectedUploaded) {
        expect(rgw.state.objects.get(expected.key)?.toString('utf8'), testCase.label).toBe(expected.body)
        expect(status.artifacts.outputArtifacts, testCase.label).toContainEqual(
          expect.objectContaining({
            name: expected.name,
            key: expected.key,
            url: `s3://agents-artifacts/${expected.key}`,
            sha256: sha256Hex(expected.body),
            bytes: Buffer.byteLength(expected.body),
            verifiedReadback: true,
          }),
        )
      }
    }
  })
})
