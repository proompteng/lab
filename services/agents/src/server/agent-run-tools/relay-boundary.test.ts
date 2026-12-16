import { createHash, randomUUID } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  computeAuthorityDigest,
  deriveRelayOperationUuid,
  type AgentRunAuthority,
  type ExecutionFence,
} from './contracts'
import {
  createHttpRelayBoundaryClient,
  createRelayActionRegistry,
  createRelayBoundary,
  type RelayBoundaryClient,
} from './relay-boundary'

const sampleFence: ExecutionFence = {
  agentRun: 'durable-run-1',
  agentRunUid: '11111111-2222-4333-8444-555555555555',
  namespace: 'agents',
  podName: 'durable-run-1-pod-1',
  podUid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  jobName: 'durable-run-1-job',
  jobUid: '99999999-8888-4777-8666-555555555555',
  workspaceUid: 'ws-uid-11111111-2222-4333',
  attemptGeneration: 2,
  restateInvocationId: 'inv_durable_001',
}

const makeAuthority = (allowedRelayActions: string[]): AgentRunAuthority => {
  const base = {
    serviceAccount: 'codex-runner',
    agentName: 'codex-agent',
    providerName: 'codex',
    repository: 'proompteng/lab',
    specHash: 'a'.repeat(64),
    workspaceMode: 'read-write' as const,
    allowedRelayActions,
  }
  return { ...base, authorityDigest: computeAuthorityDigest(base) }
}

const createRegistry = () =>
  createRelayActionRegistry([
    {
      actionId: 'k8s.pods.logs',
      connectorId: 'kubernetes',
      operation: 'pod_logs',
      ofzAction: 'kubernetes.pods.logs',
      readOnly: true,
      inputSchema: z.strictObject({
        namespace: z.string().min(1),
        pod: z.string().min(1),
        tailLines: z.number().int().min(1).max(500).default(100),
      }),
    },
    {
      actionId: 'github.issue.comment',
      connectorId: 'github',
      operation: 'create_comment',
      ofzAction: 'github.issues.comment',
      readOnly: false,
      inputSchema: z.strictObject({
        repository: z.string().min(1),
        issueNumber: z.number().int().positive(),
        body: z.string().min(1).max(4000),
      }),
    },
  ])

describe('Typed Relay external action boundary', () => {
  it('routes registered authorized actions with deterministic UUIDv5 operationId and execution binding', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const execute = vi.fn<RelayBoundaryClient['execute']>(async (request) => ({
      operationId: request.operationId,
      resultBytes: Buffer.from(JSON.stringify({ lines: ['ok'] }), 'utf8'),
      contentType: 'application/json',
      authorizationReceiptId: authReceipt,
      executionReceiptId: execReceipt,
      upstreamStatus: 200,
    }))
    const getExecution = vi.fn<RelayBoundaryClient['getExecution']>()

    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client: { execute, getExecution },
    })

    const authority = makeAuthority(['k8s.pods.logs'])
    const prepared1 = boundary.prepare(sampleFence, authority, 'step-1/logs', {
      actionId: 'k8s.pods.logs',
      arguments: { namespace: 'agents', pod: 'target-pod' },
    })
    const prepared2 = boundary.prepare(sampleFence, authority, 'step-1/logs', {
      actionId: 'k8s.pods.logs',
      arguments: { namespace: 'agents', pod: 'target-pod' },
    })

    // Deterministic UUIDv5 preserves logical operation identity across retries.
    expect(prepared1.executeRequest.operationId).toBe(deriveRelayOperationUuid(sampleFence.agentRunUid, 'step-1/logs'))
    expect(prepared1.executeRequest.operationId).toBe(prepared2.executeRequest.operationId)
    expect(prepared1.executeRequest.requestHashBase64).toBe(prepared2.executeRequest.requestHashBase64)
    expect(prepared1.executeRequest.binding).toEqual({
      service: 'agents',
      id: sampleFence.agentRunUid,
      generation: `${sampleFence.workspaceUid}:${sampleFence.attemptGeneration}`,
    })
    expect(prepared1.effectPolicy).toEqual({
      mode: 'read_only',
      retryPolicy: 'safe_retry',
      requiresWorkspaceFence: false,
      requiresBodyForResume: true,
    })

    const outcome = await boundary.execute(prepared1)
    expect(outcome.kind).toBe('succeeded')
    if (outcome.kind === 'succeeded') {
      expect(outcome.relayReceipt.authorizationReceiptId).toBe(authReceipt)
      expect(outcome.relayReceipt.executionReceiptId).toBe(execReceipt)
      expect(outcome.relayReceipt.recordedOutcome).toBe('succeeded')
      expect(JSON.parse(Buffer.from(outcome.resultBytes).toString('utf8'))).toEqual({ lines: ['ok'] })
    }
    expect(execute).toHaveBeenCalledTimes(1)
    expect(getExecution).not.toHaveBeenCalled()
  })

  it('rejects unregistered actions, unauthorized actions, extra arguments, and tengri-web identity impersonation', () => {
    const client: RelayBoundaryClient = { execute: vi.fn(), getExecution: vi.fn() }
    expect(() =>
      createRelayBoundary({
        clientService: 'tengri-web',
        registry: createRegistry(),
        client,
      }),
    ).toThrow(/explicit AgentRun workload clientService/i)

    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client,
    })

    expect(() =>
      boundary.prepare(sampleFence, makeAuthority(['k8s.pods.logs']), 'op-1', {
        actionId: 'arbitrary.http.proxy',
        arguments: { url: 'https://internal' },
      }),
    ).toThrow(/not registered/i)

    expect(() =>
      boundary.prepare(sampleFence, makeAuthority(['k8s.pods.logs']), 'op-2', {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 1, body: 'hi' },
      }),
    ).toThrow(/not authorized/i)

    expect(() =>
      boundary.prepare(sampleFence, makeAuthority(['k8s.pods.logs']), 'op-3', {
        actionId: 'k8s.pods.logs',
        arguments: { namespace: 'agents', pod: 'p', rawUrl: 'http://evil' },
      }),
    ).toThrow()
  })

  it('reconciles a lost mutating Relay reply via GetExecution without resending Execute and never fabricates missing bodies', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const lookupReceipt = randomUUID()
    const resultHash = createHash('sha256').update('{"commentId":42}').digest('base64')

    const execute = vi.fn<RelayBoundaryClient['execute']>(async () => {
      throw new Error('socket closed after dispatch')
    })
    const getExecution = vi.fn<RelayBoundaryClient['getExecution']>(async (lookup) => ({
      lookupReceiptId: lookupReceipt,
      execution: {
        operationId: lookup.operationId,
        outcome: 'succeeded',
        authorizationReceiptId: authReceipt,
        executionReceiptId: execReceipt,
        upstreamStatus: 201,
        resultHashBase64: resultHash,
        requestHashBase64: lookup.executionRequestHashBase64,
        updatedAtUnixMs: Date.now(),
      },
    }))

    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client: { execute, getExecution },
    })

    const prepared = boundary.prepare(sampleFence, makeAuthority(['github.issue.comment']), 'step-2/comment', {
      actionId: 'github.issue.comment',
      arguments: { repository: 'proompteng/lab', issueNumber: 99, body: 'done' },
    })
    expect(prepared.effectPolicy).toEqual({
      mode: 'non_idempotent_write',
      retryPolicy: 'reconcile_only',
      requiresWorkspaceFence: false,
      requiresBodyForResume: true,
    })

    const outcome = await boundary.execute(prepared)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(getExecution).toHaveBeenCalledTimes(1)
    expect(outcome.kind).toBe('indeterminate')
    if (outcome.kind === 'indeterminate') {
      expect(outcome.reason).toBe('relay_succeeded_body_unavailable')
      expect(outcome.relayReceipt).toMatchObject({
        relayOperationId: prepared.executeRequest.operationId,
        authorizationReceiptId: authReceipt,
        executionReceiptId: execReceipt,
        lookupReceiptId: lookupReceipt,
        upstreamStatus: 201,
        resultHashBase64: resultHash,
        recordedOutcome: 'succeeded',
      })
    }
  })

  it('fails closed to indeterminate unknown when GetExecution returns a mismatched requestHash or started state', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const lookupReceipt = randomUUID()

    const tamperedClient: RelayBoundaryClient = {
      execute: vi.fn(async () => {
        throw new Error('timeout')
      }),
      getExecution: vi.fn<RelayBoundaryClient['getExecution']>(async (lookup) => ({
        lookupReceiptId: lookupReceipt,
        execution: {
          operationId: lookup.operationId,
          outcome: 'succeeded',
          authorizationReceiptId: authReceipt,
          executionReceiptId: execReceipt,
          upstreamStatus: 200,
          resultHashBase64: createHash('sha256').update('ok').digest('base64'),
          requestHashBase64: createHash('sha256').update('wrong-body').digest('base64'),
          updatedAtUnixMs: Date.now(),
        },
      })),
    }

    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client: tamperedClient,
    })
    const prepared = boundary.prepare(sampleFence, makeAuthority(['github.issue.comment']), 'step-3/comment', {
      actionId: 'github.issue.comment',
      arguments: { repository: 'proompteng/lab', issueNumber: 12, body: 'hi' },
    })

    const outcome = await boundary.execute(prepared)
    expect(outcome.kind).toBe('indeterminate')
    if (outcome.kind === 'indeterminate') {
      expect(outcome.reason).toBe('relay_lookup_failed')
      expect(outcome.relayReceipt.recordedOutcome).toBe('unknown')
    }

    const startedClient: RelayBoundaryClient = {
      execute: vi.fn(async () => {
        throw new Error('timeout')
      }),
      getExecution: vi.fn<RelayBoundaryClient['getExecution']>(async (lookup) => ({
        lookupReceiptId: lookupReceipt,
        execution: {
          operationId: lookup.operationId,
          outcome: 'started',
          authorizationReceiptId: authReceipt,
          executionReceiptId: execReceipt,
          upstreamStatus: 0,
          resultHashBase64: '',
          requestHashBase64: lookup.executionRequestHashBase64,
          updatedAtUnixMs: Date.now(),
        },
      })),
    }
    const startedBoundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client: startedClient,
    })
    const startedOutcome = await startedBoundary.execute(prepared)
    expect(startedOutcome.kind).toBe('indeterminate')
    if (startedOutcome.kind === 'indeterminate') {
      expect(startedOutcome.reason).toBe('relay_outcome_started_unconfirmed')
      expect(startedOutcome.relayReceipt.recordedOutcome).toBe('started')
    }
  })

  it('sends canonical base64 execute and lookup envelopes via createHttpRelayBoundaryClient', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const lookupReceipt = randomUUID()
    const seenKinds: string[] = []

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { kind: string; body: string }
      seenKinds.push(parsed.kind)
      const decoded = JSON.parse(Buffer.from(parsed.body, 'base64').toString('utf8')) as Record<string, unknown>
      if (parsed.kind === 'execute') {
        return Response.json({
          operationId: decoded.operationId,
          result: JSON.stringify({ status: 'ok' }),
          contentType: 'application/json',
          authorizationReceiptId: authReceipt,
          executionReceiptId: execReceipt,
          upstreamStatus: 200,
        })
      }
      const origBytes = Buffer.from(String(decoded.executionBody), 'utf8')
      const orig = JSON.parse(String(decoded.executionBody)) as Record<string, unknown>
      return Response.json({
        lookupReceiptId: lookupReceipt,
        execution: {
          operationId: orig.operationId,
          outcome: 'failed',
          authorizationReceiptId: authReceipt,
          executionReceiptId: execReceipt,
          upstreamStatus: 503,
          resultHash: '',
          requestHash: createHash('sha256').update(origBytes).digest('base64'),
          updatedAtUnixMs: String(Date.now()),
        },
      })
    }) as unknown as typeof fetch

    const httpClient = createHttpRelayBoundaryClient({
      endpoint: 'https://relay.internal.example/execute',
      headersForBody: (kind) => ({ 'x-workload-kind': kind }),
      fetch: fetchMock,
    })
    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client: httpClient,
    })
    const prepared = boundary.prepare(sampleFence, makeAuthority(['k8s.pods.logs']), 'http-op-1', {
      actionId: 'k8s.pods.logs',
      arguments: { namespace: 'agents', pod: 'worker-1', tailLines: 50 },
    })

    const execOutcome = await boundary.execute(prepared)
    expect(execOutcome.kind).toBe('succeeded')
    const lookupOutcome = await boundary.reconcile(prepared)
    expect(lookupOutcome.kind).toBe('failed')
    expect(seenKinds).toEqual(['execute', 'lookup'])
  })

  it('recovers verified protected result body via GetExecutionResult without resending Execute and fails closed on digest mismatch', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const metaLookupReceipt = randomUUID()
    const bodyLookupReceipt = randomUUID()
    const protectedBody = Buffer.from(
      JSON.stringify({ commentId: 88, url: 'https://github.com/org/repo/issues/1' }),
      'utf8',
    )
    const resultHash = createHash('sha256').update(protectedBody).digest('base64')
    const seenKinds: string[] = []

    let returnTamperedBody = false
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { kind: string; body: string }
      seenKinds.push(parsed.kind)
      const decoded = JSON.parse(Buffer.from(parsed.body, 'base64').toString('utf8')) as Record<string, unknown>
      if (parsed.kind === 'execute') {
        throw new Error('socket closed after dispatch')
      }
      if (parsed.kind === 'lookup') {
        const origBytes = Buffer.from(String(decoded.executionBody), 'utf8')
        const orig = JSON.parse(String(decoded.executionBody)) as Record<string, unknown>
        return Response.json({
          lookupReceiptId: metaLookupReceipt,
          execution: {
            operationId: orig.operationId,
            outcome: 'succeeded',
            authorizationReceiptId: authReceipt,
            executionReceiptId: execReceipt,
            upstreamStatus: 201,
            resultHash,
            requestHash: createHash('sha256').update(origBytes).digest('base64'),
            updatedAtUnixMs: Date.now(),
            resultReference: 'res_protected_88',
            resultAvailable: true,
          },
        })
      }
      expect(parsed.kind).toBe('lookup_result')
      expect(decoded.resultReference).toBe('res_protected_88')
      const orig = JSON.parse(String(decoded.executionBody)) as Record<string, unknown>
      return Response.json({
        operationId: orig.operationId,
        resultReference: decoded.resultReference,
        result: returnTamperedBody ? '{"commentId":999}' : protectedBody.toString('utf8'),
        contentType: 'application/json',
        lookupReceiptId: bodyLookupReceipt,
      })
    }) as unknown as typeof fetch

    const client = createHttpRelayBoundaryClient({
      endpoint: 'https://relay.internal.example/execute',
      headersForBody: (kind) => ({ 'x-workload-kind': kind }),
      fetch: fetchMock,
    })
    const boundary = createRelayBoundary({
      clientService: 'agents-run-tools',
      registry: createRegistry(),
      client,
    })
    const prepared = boundary.prepare(sampleFence, makeAuthority(['github.issue.comment']), 'step-protected-1', {
      actionId: 'github.issue.comment',
      arguments: { repository: 'proompteng/lab', issueNumber: 1, body: 'protected recovery' },
    })

    const recovered = await boundary.execute(prepared)
    expect(seenKinds).toEqual(['execute', 'lookup', 'lookup_result'])
    expect(recovered.kind).toBe('succeeded')
    if (recovered.kind === 'succeeded') {
      expect(Buffer.from(recovered.resultBytes).toString('utf8')).toBe(protectedBody.toString('utf8'))
      expect(recovered.relayReceipt.lookupReceiptId).toBe(bodyLookupReceipt)
      expect(recovered.relayReceipt.resultHashBase64).toBe(resultHash)
    }

    // Tampered protected payload MUST fail closed (never fabricate or resend Execute).
    returnTamperedBody = true
    const tampered = await boundary.reconcile(prepared)
    expect(tampered.kind).toBe('indeterminate')
    if (tampered.kind === 'indeterminate') {
      expect(tampered.reason).toBe('relay_succeeded_body_unavailable')
    }
    expect(seenKinds).toEqual(['execute', 'lookup', 'lookup_result', 'lookup', 'lookup_result'])
  })
})
