import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto'

import { SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { createKyselyDb, type Db } from '../../db'
import { RESOURCE_MAP, type KubernetesClient } from '../../kube-types'
import { up as upManaged } from '../../migrations/20261214_agents_durable_managed_execution'
import { asRecord, asString } from '../../primitives'
import type { AgentProviderAuthorizer } from '../../provider-auth'
import { createManagedExecutionHandlers } from '../../v1/managed-execution'
import { STEERING_AUDIENCE } from '../../../steering/schema'
import { RESTATE_JWT_V1_HEADER, RESTATE_SIGNATURE_SCHEME_HEADER } from '../auth'
import { createExecutionControllerHandler } from '../controller-http'
import { runWorkspaceClaimName } from '../workspace'
import {
  computeCanonicalInputDigest,
  createDefaultManagedExecutionBackend,
  createManagedExecutionJwtVerifier,
  deriveApprovalId,
  deriveManagedOperationId,
  DURABLE_MANAGED_EXECUTION_BASE_PATH,
  launchManagedAgentRun,
  modelLogicalStepId,
  RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
  type ManagedRunInput,
} from './index'

const rawUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL
const url = (() => {
  if (!rawUrl) return undefined
  const parsed = new URL(rawUrl)
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]'
  if (isLoopback && !parsed.searchParams.has('sslmode') && !process.env.PGSSLMODE && !process.env.AGENTS_DB_SSLMODE) {
    parsed.searchParams.set('sslmode', 'disable')
  }
  return parsed.href
})()

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const encodeBase58 = (bytes: Uint8Array): string => {
  let num = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let out = ''
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out
    num /= 58n
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`
    else break
  }
  return out
}

const generateRestateKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return { publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`, privateKey }
}

const signManagedRestateJwt = async (privateKey: KeyObject) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    aud: RESTATE_MANAGED_EXECUTION_INVOKE_PATH,
    nbf: now - 5,
    exp: now + 60,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

const createS3BackingFetch = (
  bucket: string,
  objects: Map<string, Uint8Array>,
  extraHandler?: (url: string, init?: RequestInit) => Promise<Response | null>,
): typeof fetch =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (extraHandler) {
      const handled = await extraHandler(reqUrl, init)
      if (handled) return handled
    }
    const parsed = new URL(reqUrl)
    const headers = new Headers(init?.headers)
    if (!headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('Forbidden', { status: 403 })
    }
    const prefix = `/${bucket}/`
    const key = decodeURIComponent(parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) : '')
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'PUT') {
      if (headers.get('if-none-match') === '*' && objects.has(key)) {
        return new Response('PreconditionFailed', { status: 412 })
      }
      const rawBody = init?.body
      const bytes =
        rawBody instanceof Uint8Array
          ? new Uint8Array(rawBody)
          : typeof rawBody === 'string'
            ? new TextEncoder().encode(rawBody)
            : new Uint8Array(await new Response(rawBody).arrayBuffer())
      objects.set(key, bytes)
      return new Response(null, { status: 200 })
    }
    if (method === 'HEAD') {
      const found = objects.get(key)
      if (!found) return new Response(null, { status: 404 })
      return new Response(null, { status: 200, headers: { 'content-length': String(found.byteLength) } })
    }
    const found = objects.get(key)
    if (!found) return new Response('NotFound', { status: 404 })
    return new Response(new Uint8Array(found), {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(found.byteLength) },
    })
  }) as unknown as typeof fetch

describe.skipIf(!url)('Durable Managed AgentRun Execution runtime on PostgreSQL', () => {
  const schema = `durable_managed_${crypto.randomUUID().replaceAll('-', '')}`
  let root: Db | undefined
  let db: Db | undefined

  beforeAll(async () => {
    root = createKyselyDb(url!)
    await root.schema.createSchema(schema).execute()
    const scopedUrl = new URL(url!)
    scopedUrl.searchParams.set('options', `-csearch_path=${schema}`)
    db = createKyselyDb(scopedUrl.href)
    await upManaged(db)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  afterAll(async () => {
    await db?.destroy()
    if (root) {
      await root.schema.dropSchema(schema).ifExists().cascade().execute()
      await root.destroy()
    }
  })

  it('executes launch, native OpenAI/AnyPi turns, PostgreSQL ledger/approvals, RBAC operator control, Ofz revocation, fencing, and missing-body rejection', async () => {
    const s3Objects = new Map<string, Uint8Array>()
    const restatePayloads: unknown[] = []
    let llmCalls = 0
    const invocationId = 'inv_managed_e2e_1'

    const mockFetch = createS3BackingFetch('agents-artifacts', s3Objects, async (reqUrl, init) => {
      if (reqUrl.startsWith('http://restate.restate.svc:8080/ManagedAgentRunExecution/')) {
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as unknown) : null
        restatePayloads.push(parsedBody)
        if (reqUrl.endsWith('/run/send')) {
          return new Response(JSON.stringify({ invocationId, status: 'Accepted' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (reqUrl.endsWith('/decideApproval')) {
          const decision = parsedBody as { approvalId: string }
          return new Response(JSON.stringify({ accepted: true, duplicate: false, approvalId: decision.approvalId }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (reqUrl.endsWith('/status')) {
          return new Response(JSON.stringify(null), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      }
      if (reqUrl === 'https://llm.internal/v1/chat/completions') {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer secret-provider-api-key')
        expect(headers.get('idempotency-key')).toMatch(/^op_[a-f0-9]{32}$/)
        llmCalls += 1
        if (llmCalls === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_1',
                        type: 'function',
                        function: { name: 'deploy_patch', arguments: JSON.stringify({ target: 'staging' }) },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Patch deployed cleanly to staging.' } }],
            usage: { prompt_tokens: 200, completion_tokens: 25, total_tokens: 225 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return null
    })

    const runUid = '33333333-4444-4555-8666-777777777701'
    const runName = 'managed-run-1'
    const objects = new Map<string, Record<string, unknown>>()
    const putObj = (kind: string, name: string, obj: Record<string, unknown>) =>
      objects.set(`${kind.toLowerCase()}/${name}`, structuredClone(obj))

    putObj('secret', 'agents-artifacts', {
      metadata: { name: 'agents-artifacts', namespace: 'agents' },
      data: {
        AWS_ACCESS_KEY_ID: Buffer.from('AKIAEXAMPLE').toString('base64'),
        AWS_SECRET_ACCESS_KEY: Buffer.from('secret-s3-key').toString('base64'),
      },
    })
    putObj('secret', 'anypi-creds', {
      metadata: { name: 'anypi-creds', namespace: 'agents' },
      data: { OPENAI_API_KEY: Buffer.from('secret-provider-api-key').toString('base64') },
    })
    const providerResource = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentProvider',
      metadata: {
        name: 'anypi-managed',
        namespace: 'agents',
      },
      spec: {
        authorization: {
          mode: 'ofz',
          resourceId: 'agents/anypi-managed',
          account: 'team-durable',
        },
        envTemplate: {
          OPENAI_BASE_URL: 'https://llm.internal',
          OPENAI_MODEL: 'qwen38-flamingo',
        },
        secretEnv: [{ name: 'OPENAI_API_KEY', secretName: 'anypi-creds', key: 'OPENAI_API_KEY' }],
      },
    }
    putObj(RESOURCE_MAP.AgentProvider, 'anypi-managed', providerResource)
    putObj(RESOURCE_MAP.Agent, 'managed-agent', {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'Agent',
      metadata: { name: 'managed-agent', namespace: 'agents' },
      spec: { providerRef: { name: 'anypi-managed' } },
    })

    const baseRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: runName, namespace: 'agents', uid: runUid, generation: 1 },
      spec: {
        agentRef: { name: 'managed-agent' },
        runtime: { type: 'job', config: { execution: 'restate', managed: true } },
        implementation: { inline: { text: 'CONFIDENTIAL_PROMPT_NEVER_IN_RESTATE' } },
      },
    }
    putObj(RESOURCE_MAP.AgentRun, runName, baseRun)

    const kube: Pick<KubernetesClient, 'get' | 'createManifest'> = {
      get: vi.fn(async (kind: string, name: string) => {
        const key = `${kind.toLowerCase()}/${name}`
        const found = objects.get(key)
        return found ? structuredClone(found) : null
      }),
      createManifest: vi.fn(async (manifest: string, namespace?: string | null) => {
        const parsed = JSON.parse(manifest) as Record<string, unknown>
        const meta = asRecord(parsed.metadata) ?? {}
        const name = asString(meta.name)!
        const created = {
          ...parsed,
          metadata: { ...meta, namespace: namespace ?? 'agents', uid: 'pvc-managed-uid-1' },
          spec: { ...asRecord(parsed.spec), storageClassName: 'rook-ceph-block' },
          status: { phase: 'Bound' },
        }
        putObj(RESOURCE_MAP.PersistentVolumeClaim, name, created)
        return structuredClone(created)
      }),
    }

    const env = {
      AGENTS_RESTATE_INGRESS_URL: 'http://restate.restate.svc:8080',
      AGENTS_ARTIFACTS_ENDPOINT: 'https://s3.local',
      AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
    } as NodeJS.ProcessEnv

    // 1. Launch managed run -> persists private prompt ONLY in S3, sends opaque ref to Restate!
    const runtimeRef = await launchManagedAgentRun({
      kube,
      db: db!,
      agentRun: baseRun,
      provider: providerResource,
      implementation: { text: 'CONFIDENTIAL_PROMPT_NEVER_IN_RESTATE' },
      namespace: 'agents',
      parameters: {},
      runtimeConfig: { execution: 'restate', managed: true },
      systemPrompt: 'SECRET_SYSTEM_PROMPT',
      env,
      fetch: mockFetch,
      runMigrations: false,
    })
    expect(runtimeRef).toMatchObject({
      workspaceUid: 'pvc-managed-uid-1',
      restateInvocationId: invocationId,
      managed: true,
    })
    expect(JSON.stringify(restatePayloads)).not.toContain('CONFIDENTIAL_PROMPT_NEVER_IN_RESTATE')
    expect(JSON.stringify(restatePayloads)).not.toContain('SECRET_SYSTEM_PROMPT')
    expect(JSON.stringify(restatePayloads)).not.toContain('secret-provider-api-key')

    const launchedInput = restatePayloads[0] as ManagedRunInput
    const specHash = hashAgentRunImmutableSpec(baseRun)
    putObj(RESOURCE_MAP.AgentRun, runName, {
      ...baseRun,
      status: { phase: 'Running', specHash, runtimeRef },
    })

    // 2. Assemble production ManagedExecutionBackend + Ed25519 Restate HTTP bridge.
    let ofzAllowed = true
    const providerAuthorizer: AgentProviderAuthorizer = {
      authorize: vi.fn(async () => ({
        allowed: ofzAllowed,
        leaseId: 'lease-1',
        auditReceiptId: randomUUID(),
        reason: ofzAllowed ? '' : 'provider grant revoked',
        revision: '1',
        recoveryGeneration: 1,
        grantId: 'grant-1',
        issuerHumanId: 'greg@proompteng.ai',
        expiresAtUnixMs: Date.now() + 60_000,
      })),
      revoke: vi.fn(async () => ({
        allowed: true,
        revokedGrants: 1,
        revokedLeases: 1,
        auditReceiptId: randomUUID(),
        reason: '',
      })),
    }
    let toolExecutions = 0
    const { backend, approvals, generations } = createDefaultManagedExecutionBackend({
      kube,
      db: db!,
      namespaces: ['agents'],
      env,
      fetch: mockFetch,
      runMigrations: false,
      providerAuthorizer,
      tools: [
        {
          name: 'deploy_patch',
          description: 'Deploy patch to target',
          parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
          effectClass: 'non_idempotent_write',
          requiresApproval: true,
          execute: async (input) => {
            toolExecutions += 1
            return { deployed: true, target: (input.arguments as { target: string }).target }
          },
        },
      ],
    })

    const { publicKeyV1, privateKey } = generateRestateKeyPair()
    const controllerHandler = createExecutionControllerHandler({
      kube: kube as unknown as KubernetesClient,
      namespaces: ['agents'],
      verifyAuth: async () => false,
      managedBackend: backend,
      verifyManagedAuth: createManagedExecutionJwtVerifier([publicKeyV1]),
    })
    const postManaged = async (route: string, body: unknown) => {
      const jwt = await signManagedRestateJwt(privateKey)
      return controllerHandler(
        new Request(`http://controller.local${DURABLE_MANAGED_EXECUTION_BASE_PATH}/${route}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
            [RESTATE_JWT_V1_HEADER]: jwt,
          },
          body: JSON.stringify(body),
        }),
      )
    }

    // 3. Execute Step 1 model turn via authenticated HTTP bridge -> returns tool call descriptor.
    const fence = {
      namespace: 'agents',
      name: runName,
      uid: runUid,
      workspaceUid: 'pvc-managed-uid-1',
      attemptGeneration: 1,
      invocationId,
    }
    const step1LogicalId = modelLogicalStepId(1)
    const step1OpId = deriveManagedOperationId(runUid, step1LogicalId)
    const step1InputDigest = computeCanonicalInputDigest({
      step: 1,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: [],
    })
    const step1Res = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 1,
      logicalStepId: step1LogicalId,
      operationId: step1OpId,
      inputDigest: step1InputDigest,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: [],
    })
    expect(step1Res.status).toBe(200)
    const step1Receipt = (await step1Res.json()) as {
      status: string
      responseRef: { refId: string }
      toolCalls: Array<{
        logicalStepId: string
        operationId: string
        toolName: string
        effectClass: 'non_idempotent_write'
        requiresApproval: boolean
        inputDigest: string
        inputRef: {
          refId: string
          kind: 'tool_request'
          version: 1
          sha256: string
          bytes: number
          contentType: 'application/json'
          verifiedReadback: true
        }
      }>
    }
    expect(step1Receipt.status).toBe('completed')
    expect(step1Receipt.toolCalls).toHaveLength(1)
    const toolCall = step1Receipt.toolCalls[0]!

    // Replay Step 1 with identical operationId + inputDigest returns cached receipt without a 2nd LLM call!
    const step1Replay = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 1,
      logicalStepId: step1LogicalId,
      operationId: step1OpId,
      inputDigest: step1InputDigest,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: [],
    })
    expect(step1Replay.status).toBe(200)
    expect(llmCalls).toBe(1)

    // Mutating inputDigest for same operationId fails closed with HTTP 409!
    const step1Conflict = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 1,
      logicalStepId: step1LogicalId,
      operationId: step1OpId,
      inputDigest: 'f'.repeat(64),
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: [],
    })
    expect(step1Conflict.status).toBe(409)

    // 4. Publish durable approval to PostgreSQL, verify RBAC rejects runner tokens and accepts operator approval!
    const approvalId = deriveApprovalId(runUid, toolCall.operationId, toolCall.inputDigest)
    const pubRes = await postManaged('publish-approval', {
      fence,
      provider: 'anypi-managed',
      specHash,
      approvalId,
      call: toolCall,
      timeoutMs: 60_000,
    })
    expect(pubRes.status).toBe(200)

    const operatorHandlers = createManagedExecutionHandlers({
      kube,
      review: vi.fn(async (token: string) =>
        token === 'runner-token'
          ? {
              authenticated: true,
              username: 'system:serviceaccount:agents:runner',
              groups: [],
              audiences: [STEERING_AUDIENCE],
              extra: {},
              error: null,
            }
          : {
              authenticated: true,
              username: 'greg@proompteng.ai',
              groups: ['operators'],
              audiences: [],
              extra: {},
              error: null,
            },
      ),
      checkAccess: vi.fn(async () => true),
      controlClientOptions: { ingressUrl: env.AGENTS_RESTATE_INGRESS_URL, fetch: mockFetch },
      approvalStore: approvals,
    })

    // Runner token MUST be denied acting as operator!
    const runnerDenied = await operatorHandlers.decideApproval(
      new Request(`http://agents/v1/agent-runs/${runName}/managed/approvals?namespace=agents`, {
        method: 'POST',
        headers: { authorization: 'Bearer runner-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          approvalId,
          operationId: toolCall.operationId,
          inputDigest: toolCall.inputDigest,
          decision: 'approved',
          attemptGeneration: 1,
        }),
      }),
      runName,
    )
    expect(runnerDenied.status).toBe(403)

    // Authorized operator approves!
    const operatorApproved = await operatorHandlers.decideApproval(
      new Request(`http://agents/v1/agent-runs/${runName}/managed/approvals?namespace=agents`, {
        method: 'POST',
        headers: { authorization: 'Bearer operator-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          approvalId,
          operationId: toolCall.operationId,
          inputDigest: toolCall.inputDigest,
          decision: 'approved',
          attemptGeneration: 1,
        }),
      }),
      runName,
    )
    expect(operatorApproved.status).toBe(200)
    const approvedPayload = (await operatorApproved.json()) as {
      accepted: boolean
      authorizationReceiptId: string
      decidedAt: string
    }
    expect(approvedPayload.accepted).toBe(true)

    // 5. Execute approved write tool once -> succeeds and persists tool_result in S3.
    const toolRes = await postManaged('tool-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 1,
      call: toolCall,
      approvalEvidence: {
        approvalId,
        authorizationReceiptId: approvedPayload.authorizationReceiptId,
        actorRef: 'greg@proompteng.ai',
        decidedAt: approvedPayload.decidedAt,
        attemptGeneration: 1,
      },
    })
    expect(toolRes.status).toBe(200)
    expect(await toolRes.json()).toMatchObject({ status: 'completed', toolName: 'deploy_patch' })
    expect(toolExecutions).toBe(1)

    // 6. Revoking Ofz provider grant mid-run immediately blocks Step 2 with authority_revoked!
    ofzAllowed = false
    const step2LogicalId = modelLogicalStepId(2)
    const step2OpId = deriveManagedOperationId(runUid, step2LogicalId)
    const step2TranscriptRefs = [step1Receipt.responseRef]
    const step2InputDigest = computeCanonicalInputDigest({
      step: 2,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: step2TranscriptRefs,
    })
    const revokedRes = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 2,
      logicalStepId: step2LogicalId,
      operationId: step2OpId,
      inputDigest: step2InputDigest,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: step2TranscriptRefs,
    })
    expect(revokedRes.status).toBe(200)
    expect(await revokedRes.json()).toEqual({ status: 'authority_revoked', reasonCode: 'authority_denied' })
    expect(llmCalls).toBe(1)

    // 7. Restoring Ofz grant + deleting S3 initial input body -> fails closed as checkpoint_body_missing!
    ofzAllowed = true
    s3Objects.clear()
    const missingBodyRes = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 2,
      logicalStepId: step2LogicalId,
      operationId: step2OpId,
      inputDigest: step2InputDigest,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: step2TranscriptRefs,
    })
    expect(missingBodyRes.status).toBe(200)
    expect(await missingBodyRes.json()).toMatchObject({
      status: 'checkpoint_unreadable',
      reasonCode: 'checkpoint_body_missing',
    })

    // 8. Advancing generation in PostgreSQL fences stale generation 1 writers!
    const advanced = await generations.advanceGeneration({
      agentRunUid: runUid,
      expectedGeneration: 1,
      nextGeneration: 2,
      invocationId,
      transitionId: 'resume:1:gen-2',
    })
    expect(advanced).toBe(true)
    const staleRes = await postManaged('model-step', {
      fence,
      provider: 'anypi-managed',
      specHash,
      step: 2,
      logicalStepId: step2LogicalId,
      operationId: step2OpId,
      inputDigest: step2InputDigest,
      initialInputRef: launchedInput.initialInputRef,
      transcriptRefs: step2TranscriptRefs,
    })
    expect(staleRes.status).toBe(200)
    expect(await staleRes.json()).toEqual({ status: 'fenced', reasonCode: 'stale_attempt_generation' })

    // Verify PostgreSQL tables hold zero prompt text or provider secrets!
    const opRows = await db!.selectFrom('durable_managed_operations').selectAll().execute()
    const approvalRows = await db!.selectFrom('durable_managed_approvals').selectAll().execute()
    expect(JSON.stringify({ opRows, approvalRows })).not.toContain('CONFIDENTIAL_PROMPT_NEVER_IN_RESTATE')
    expect(JSON.stringify({ opRows, approvalRows })).not.toContain('secret-provider-api-key')
  })

  it('delegates native codex/agy provider bridges via authenticated HTTP with workspace fencing headers and pauses on unknown write outcomes', async () => {
    const s3Objects = new Map<string, Uint8Array>()
    const bridgeHeaders: Array<Record<string, string | null>> = []
    const mockFetch = createS3BackingFetch('agents-artifacts', s3Objects, async (reqUrl, init) => {
      if (reqUrl.startsWith('http://restate.restate.svc:8080/ManagedAgentRunExecution/')) {
        return new Response(JSON.stringify({ invocationId: 'inv_native_bridge_1', status: 'Accepted' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (reqUrl === 'https://codex-managed.agents.svc/v1/managed/model-step') {
        const h = new Headers(init?.headers)
        bridgeHeaders.push({
          authorization: h.get('authorization'),
          workspaceUid: h.get('x-agent-run-workspace-uid'),
          attemptGeneration: h.get('x-agent-run-attempt-generation'),
          operationId: h.get('x-agent-run-operation-id'),
        })
        return new Response(
          JSON.stringify({
            decision: 'tool_calls',
            toolCalls: [
              {
                toolName: 'git_push',
                arguments: { branch: 'codex/demo' },
                effectClass: 'non_idempotent_write',
                requiresApproval: false,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (reqUrl === 'https://codex-managed.agents.svc/v1/managed/tool-step') {
        // Simulate transport crash mid-write (lost ACK!).
        throw new Error('ECONNRESET mid-write')
      }
      if (reqUrl === 'https://codex-managed.agents.svc/v1/managed/reconcile') {
        return new Response(JSON.stringify({ outcome: 'unknown' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return null
    })

    const runUid = '33333333-4444-4555-8666-777777777702'
    const runName = 'managed-codex-bridge'
    const objects = new Map<string, Record<string, unknown>>()
    const putObj = (kind: string, name: string, obj: Record<string, unknown>) =>
      objects.set(`${kind.toLowerCase()}/${name}`, structuredClone(obj))

    putObj('secret', 'agents-artifacts', {
      metadata: { name: 'agents-artifacts', namespace: 'agents' },
      data: {
        AWS_ACCESS_KEY_ID: Buffer.from('AKIAEXAMPLE').toString('base64'),
        AWS_SECRET_ACCESS_KEY: Buffer.from('secret-s3-key').toString('base64'),
      },
    })
    putObj('secret', 'codex-bridge-auth', {
      metadata: { name: 'codex-bridge-auth', namespace: 'agents' },
      data: { AGENTS_MANAGED_PROVIDER_TOKEN: Buffer.from('codex-native-bearer').toString('base64') },
    })
    const providerResource = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentProvider',
      metadata: { name: 'codex-managed', namespace: 'agents' },
      spec: {
        adapter: { type: 'codex-app-server', managed: { endpoint: 'https://codex-managed.agents.svc' } },
        secretEnv: [
          {
            name: 'AGENTS_MANAGED_PROVIDER_TOKEN',
            secretName: 'codex-bridge-auth',
            key: 'AGENTS_MANAGED_PROVIDER_TOKEN',
          },
        ],
      },
    }
    putObj(RESOURCE_MAP.AgentProvider, 'codex-managed', providerResource)
    putObj(RESOURCE_MAP.Agent, 'codex-agent', {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'Agent',
      metadata: { name: 'codex-agent', namespace: 'agents' },
      spec: { providerRef: { name: 'codex-managed' } },
    })
    const baseRun: Record<string, unknown> = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: runName, namespace: 'agents', uid: runUid, generation: 1 },
      spec: {
        agentRef: { name: 'codex-agent' },
        runtime: { type: 'job', config: { execution: 'restate', managed: true } },
        implementation: { inline: { text: 'Push branch' } },
      },
    }
    putObj(RESOURCE_MAP.AgentRun, runName, baseRun)

    const kube: Pick<KubernetesClient, 'get' | 'createManifest'> = {
      get: vi.fn(async (kind: string, name: string) => {
        const found = objects.get(`${kind.toLowerCase()}/${name}`)
        return found ? structuredClone(found) : null
      }),
      createManifest: vi.fn(async (manifest: string, namespace?: string | null) => {
        const parsed = JSON.parse(manifest) as Record<string, unknown>
        const meta = asRecord(parsed.metadata) ?? {}
        const created = {
          ...parsed,
          metadata: { ...meta, namespace: namespace ?? 'agents', uid: 'pvc-codex-uid-1' },
          spec: { ...asRecord(parsed.spec), storageClassName: 'rook-ceph-block' },
          status: { phase: 'Bound' },
        }
        putObj(RESOURCE_MAP.PersistentVolumeClaim, asString(meta.name)!, created)
        return structuredClone(created)
      }),
    }

    const env = {
      AGENTS_RESTATE_INGRESS_URL: 'http://restate.restate.svc:8080',
      AGENTS_ARTIFACTS_ENDPOINT: 'https://s3.local',
      AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
    } as NodeJS.ProcessEnv

    const runtimeRef = await launchManagedAgentRun({
      kube,
      db: db!,
      agentRun: baseRun,
      provider: providerResource,
      implementation: { text: 'Push branch' },
      namespace: 'agents',
      parameters: {},
      runtimeConfig: { execution: 'restate', managed: true },
      env,
      fetch: mockFetch,
      runMigrations: false,
    })
    const specHash = hashAgentRunImmutableSpec(baseRun)
    putObj(RESOURCE_MAP.AgentRun, runName, {
      ...baseRun,
      status: { phase: 'Running', specHash, runtimeRef },
    })

    const { backend, checkpoints } = createDefaultManagedExecutionBackend({
      kube,
      db: db!,
      namespaces: ['agents'],
      env,
      fetch: mockFetch,
      runMigrations: false,
    })
    const initialInputRef = await checkpoints.put(
      { namespace: 'agents', name: runName, uid: runUid },
      { refId: asString(runtimeRef.initialInputRefId)!, kind: 'run_input', payload: { task: 'Push branch' } },
    )
    const fence = {
      namespace: 'agents',
      name: runName,
      uid: runUid,
      workspaceUid: 'pvc-codex-uid-1',
      attemptGeneration: 1,
      invocationId: 'inv_native_bridge_1',
    }
    const modelReceipt = await backend.executeModelStep({
      fence,
      provider: 'codex-managed',
      specHash,
      step: 1,
      logicalStepId: modelLogicalStepId(1),
      operationId: deriveManagedOperationId(runUid, modelLogicalStepId(1)),
      inputDigest: computeCanonicalInputDigest({
        step: 1,
        initialInputRef,
        transcriptRefs: [],
      }),
      initialInputRef,
      transcriptRefs: [],
    })
    expect(modelReceipt.status).toBe('completed')
    expect(bridgeHeaders[0]).toEqual({
      authorization: 'Bearer codex-native-bearer',
      workspaceUid: 'pvc-codex-uid-1',
      attemptGeneration: '1',
      operationId: deriveManagedOperationId(runUid, modelLogicalStepId(1)),
    })

    // Non-idempotent write crashes mid-flight -> MUST return unknown_outcome (never blindly repeat!).
    if (modelReceipt.status !== 'completed') throw new Error('expected completed model step')
    const toolReceipt = await backend.executeToolStep({
      fence,
      provider: 'codex-managed',
      specHash,
      step: 1,
      call: modelReceipt.toolCalls[0]!,
    })
    expect(toolReceipt).toMatchObject({
      status: 'unknown_outcome',
      toolName: 'git_push',
      reasonCode: 'dispatch_outcome_unknown',
    })
  })

  it('normalizes /v1-suffixed OpenAI base URLs and resolves envTemplate ANYPI_API_KEY without double /v1/v1/ 404', async () => {
    const runUid = '44444444-3333-4333-8333-444444444444'
    const runName = 'managed-flamingo-e2e'
    const pvcUid = 'pvc-flamingo-uid-1'
    const s3Objects = new Map<string, Uint8Array>()
    const seenRequests: Array<{ url: string; auth: string | null }> = []

    const env = {
      AGENTS_ARTIFACTS_BUCKET: 'agents-artifacts',
      AGENTS_ARTIFACTS_ENDPOINT: 'https://s3.local',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
      AGENTS_RESTATE_INGRESS_URL: 'http://restate.restate.svc:8080',
      AGENTS_DEFAULT_SERVICE_ACCOUNT: 'agents-runner',
    }
    const agentRun = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: runName, namespace: 'agents', uid: runUid, generation: 1 },
      spec: {
        agentRef: { name: 'anypi' },
        runtime: { type: 'job', config: { execution: 'restate', managed: true } },
        implementation: { inline: { text: 'Summarize live state' } },
      },
    }
    const specHash = hashAgentRunImmutableSpec(agentRun)
    const provider = {
      metadata: { name: 'anypi', namespace: 'agents' },
      spec: {
        envTemplate: {
          ANYPI_BASE_URL: 'http://flamingo.flamingo.svc.cluster.local/v1',
          ANYPI_MODEL: 'qwen38-flash-next-flamingo',
          ANYPI_API_KEY: 'flamingo-local',
        },
      },
    }
    const objects = new Map<string, Record<string, unknown>>()
    let currentRuntimeRef: Record<string, unknown> | null = null
    const kube = {
      get: vi.fn(async (kind: string, name: string) => {
        if (kind === 'secret' && name === 'agents-artifacts') {
          return {
            metadata: { name: 'agents-artifacts', namespace: 'agents' },
            data: {
              AWS_ACCESS_KEY_ID: Buffer.from('AKIAEXAMPLE').toString('base64'),
              AWS_SECRET_ACCESS_KEY: Buffer.from('secret-s3-key').toString('base64'),
            },
          }
        }
        if (kind === RESOURCE_MAP.PersistentVolumeClaim && name === runWorkspaceClaimName(runUid)) {
          const found = objects.get(`pvc/${name}`)
          return found ? structuredClone(found) : null
        }
        if (kind === RESOURCE_MAP.Agent && name === 'anypi') {
          return { metadata: { name: 'anypi', namespace: 'agents' }, spec: { providerRef: { name: 'anypi' } } }
        }
        if (kind === RESOURCE_MAP.AgentProvider && name === 'anypi') return provider
        if (kind === RESOURCE_MAP.AgentRun && name === runName) {
          return currentRuntimeRef
            ? { ...agentRun, status: { phase: 'Running', specHash, runtimeRef: currentRuntimeRef } }
            : structuredClone(agentRun)
        }
        return null
      }),
      patch: vi.fn(),
      createManifest: vi.fn(async (manifest: string, namespace?: string | null) => {
        const parsed = JSON.parse(manifest) as Record<string, unknown>
        const meta = asRecord(parsed.metadata) ?? {}
        const created = {
          ...parsed,
          metadata: { ...meta, namespace: namespace ?? 'agents', uid: pvcUid },
          spec: { ...asRecord(parsed.spec), storageClassName: 'rook-ceph-block' },
          status: { phase: 'Bound' },
        }
        objects.set(`pvc/${asString(meta.name)!}`, created)
        return structuredClone(created)
      }),
    } as unknown as KubernetesClient

    const mockFetch = createS3BackingFetch('agents-artifacts', s3Objects, async (reqUrl, init) => {
      if (reqUrl.startsWith('http://restate.restate.svc:8080/ManagedAgentRunExecution/')) {
        return new Response(JSON.stringify({ invocationId: 'inv_flamingo_1', status: 'Accepted' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (reqUrl.includes('flamingo.flamingo.svc.cluster.local')) {
        const h = new Headers(init?.headers)
        seenRequests.push({ url: reqUrl, auth: h.get('authorization') })
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'flamingo ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return null
    })

    const launched = await launchManagedAgentRun({
      kube,
      db: db!,
      agentRun,
      provider,
      implementation: { text: 'Summarize live state' },
      namespace: 'agents',
      parameters: {},
      runtimeConfig: { execution: 'restate', managed: true },
      specHash,
      env,
      fetch: mockFetch,
      runMigrations: false,
    })
    currentRuntimeRef = launched

    const { backend, checkpoints } = createDefaultManagedExecutionBackend({
      kube,
      db: db!,
      namespaces: ['agents'],
      env,
      fetch: mockFetch,
      runMigrations: false,
    })
    const initialInputRef = await checkpoints.put(
      { namespace: 'agents', name: runName, uid: runUid },
      { refId: String(launched.initialInputRefId), kind: 'run_input', payload: { task: 'Summarize live state' } },
    )
    const modelReceipt = await backend.executeModelStep({
      fence: {
        namespace: 'agents',
        name: runName,
        uid: runUid,
        workspaceUid: asString(launched.workspaceUid) ?? pvcUid,
        attemptGeneration: Number(launched.attemptGeneration ?? 1),
        invocationId: asString(launched.restateInvocationId) ?? 'inv_flamingo_1',
      },
      provider: 'anypi',
      specHash,
      step: 1,
      logicalStepId: modelLogicalStepId(1),
      operationId: deriveManagedOperationId(runUid, modelLogicalStepId(1)),
      inputDigest: computeCanonicalInputDigest({ step: 1, initialInputRef, transcriptRefs: [] }),
      initialInputRef,
      transcriptRefs: [],
    })

    expect(modelReceipt.status).toBe('completed')
    expect(seenRequests).toEqual([
      {
        url: 'http://flamingo.flamingo.svc.cluster.local/v1/chat/completions',
        auth: 'Bearer flamingo-local',
      },
    ])
  })
})
