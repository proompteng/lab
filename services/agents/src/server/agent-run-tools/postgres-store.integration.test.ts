import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createKyselyDb, type Db } from '../db'
import { up as upAgentRunToolOperations } from '../migrations/20261214_agents_run_tool_operations'
import {
  BUILTIN_OPERATION_EFFECT_POLICIES,
  computeCanonicalInputDigest,
  deriveOpaqueResultRefId,
  sha256Hex,
  type OpaqueResultRef,
  type ReceiptFence,
} from './contracts'
import { createPostgresOperationReceiptStore } from './postgres-store'

const rawUrl = process.env.AGENTS_STORE_TEST_DATABASE_URL
const strictIntegration = process.env.AGENTS_DURABLE_INTEGRATION_STRICT === '1'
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

if (strictIntegration && !url) {
  throw new Error('AGENTS_DURABLE_INTEGRATION_STRICT=1 requires AGENTS_STORE_TEST_DATABASE_URL')
}

const makeFence = (overrides: Partial<ReceiptFence> = {}): ReceiptFence => ({
  workspaceUid: 'pvc-ws-uid-1',
  attemptGeneration: 1,
  jobUid: 'job-uid-1',
  podUid: 'pod-uid-1',
  restateInvocationId: 'inv-1',
  ...overrides,
})

const makeResultRef = (runUid: string, operationId: string, body: string): OpaqueResultRef => ({
  refId: deriveOpaqueResultRefId(runUid, operationId),
  sha256: sha256Hex(body),
  bytes: Buffer.byteLength(body, 'utf8'),
  contentType: 'application/json',
  verifiedReadback: true,
})

describe.skipIf(!url)('Postgres OperationReceiptStore integration', () => {
  const schema = `agents_run_tools_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  let db: Db

  beforeAll(async () => {
    const parsed = new URL(url!)
    parsed.searchParams.set('options', `-c search_path=${schema}`)
    const adminDb = createKyselyDb(url!)
    await sql.raw(`CREATE SCHEMA "${schema}"`).execute(adminDb)
    await adminDb.destroy()
    db = createKyselyDb(parsed.href)
    await upAgentRunToolOperations(db)
  })

  afterAll(async () => {
    if (db) await db.destroy()
    const adminDb = createKyselyDb(url!)
    await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(adminDb)
    await adminDb.destroy()
  })

  it('persists receipts across separate replica store instances and enforces idempotency conflicts', async () => {
    const replica1 = createPostgresOperationReceiptStore(db, { runMigrations: false })
    const replica2 = createPostgresOperationReceiptStore(db, { runMigrations: false })
    const runUid = `run-${crypto.randomUUID()}`
    const fence = makeFence()
    const inputDigest = computeCanonicalInputDigest('steering.ack', 'steering-ack:d1', {
      directiveId: '11111111-1111-4111-8111-111111111111',
      status: 'delivered',
    })
    const authorityDigest = sha256Hex('authority-1')

    const reserved = await replica1.reserve({
      agentRunUid: runUid,
      agentRun: 'durable-run-1',
      namespace: 'agents',
      logicalStepId: 'steering-ack:d1',
      operationId: 'steering-ack:d1:delivered',
      operation: 'steering.ack',
      inputDigest,
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
      authorityDigest,
      fence,
    })
    expect(reserved.created).toBe(true)
    expect(reserved.receipt.state).toBe('reserved')

    // Duplicate reserve on replica 2 with identical payload returns existing receipt without creating a second row.
    const duplicate = await replica2.reserve({
      agentRunUid: runUid,
      agentRun: 'durable-run-1',
      namespace: 'agents',
      logicalStepId: 'steering-ack:d1',
      operationId: 'steering-ack:d1:delivered',
      operation: 'steering.ack',
      inputDigest,
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
      authorityDigest,
      fence,
    })
    expect(duplicate.created).toBe(false)
    expect(duplicate.receipt.receiptId).toBe(reserved.receipt.receiptId)

    // Mutating the inputDigest for the same operationId fails closed with 409 idempotency_conflict.
    await expect(
      replica2.reserve({
        agentRunUid: runUid,
        agentRun: 'durable-run-1',
        namespace: 'agents',
        logicalStepId: 'steering-ack:d1',
        operationId: 'steering-ack:d1:delivered',
        operation: 'steering.ack',
        inputDigest: sha256Hex('different-input'),
        effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
        authorityDigest,
        fence,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' })

    const claimed = await replica1.claim(runUid, 'steering-ack:d1:delivered', fence)
    expect(claimed.state).toBe('in_flight')
    expect(claimed.attempts).toBe(1)

    // Second concurrent claim fails closed with 409 operation_in_progress.
    await expect(replica2.claim(runUid, 'steering-ack:d1:delivered', fence)).rejects.toMatchObject({
      status: 409,
      code: 'operation_in_progress',
    })

    const resultRef = makeResultRef(runUid, 'steering-ack:d1:delivered', '{"directive":{"status":"delivered"}}')
    const completed = await replica1.complete(runUid, 'steering-ack:d1:delivered', fence, {
      state: 'succeeded',
      resultRef,
    })
    expect(completed.state).toBe('succeeded')
    expect(completed.resultRef).toEqual(resultRef)

    // Replica 2 observes the committed receipt by operationId and by opaque resultRef.
    const fetchedByOp = await replica2.get(runUid, 'steering-ack:d1:delivered')
    expect(fetchedByOp).toEqual(completed)
    const fetchedByRef = await replica2.getByResultRef(runUid, resultRef.refId)
    expect(fetchedByRef).toEqual(completed)
  })

  it('enforces monotonic attempt watermarks, workspace pinning, and pod replacement fencing', async () => {
    const store = createPostgresOperationReceiptStore(db, { runMigrations: false })
    const runUid = `run-${crypto.randomUUID()}`
    const attempt1 = makeFence({ attemptGeneration: 1, podUid: 'pod-1' })
    const attempt1ReplacementPod = makeFence({ attemptGeneration: 1, podUid: 'pod-1b' })
    const attempt2 = makeFence({ attemptGeneration: 2, jobUid: 'job-uid-2', podUid: 'pod-2' })
    const wrongWorkspace = makeFence({ workspaceUid: 'pvc-ws-other', attemptGeneration: 2 })
    const authorityDigest = sha256Hex('authority-fence')
    const inputDigest = sha256Hex('input-fence')

    await store.reserve({
      agentRunUid: runUid,
      agentRun: 'fenced-run',
      namespace: 'agents',
      logicalStepId: 'step-1',
      operationId: 'op-1',
      operation: 'steering.ack',
      inputDigest,
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
      authorityDigest,
      fence: attempt1,
    })
    await store.claim(runUid, 'op-1', attempt1)

    // Different pod on the same attempt cannot complete attempt1's operation.
    await expect(
      store.complete(runUid, 'op-1', attempt1ReplacementPod, {
        state: 'succeeded',
        resultRef: makeResultRef(runUid, 'op-1', '{}'),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })

    // Wrong workspace UID is rejected with workspace_fenced.
    await expect(store.assertFence(runUid, wrongWorkspace)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_fenced',
    })

    // Attempt 2 advances the run fence watermark.
    await store.reserve({
      agentRunUid: runUid,
      agentRun: 'fenced-run',
      namespace: 'agents',
      logicalStepId: 'step-2',
      operationId: 'op-2',
      operation: 'steering.ack',
      inputDigest: sha256Hex('input-2'),
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
      authorityDigest,
      fence: attempt2,
    })

    // Attempt 1 is permanently fenced from asserting, reserving, claiming, or completing.
    await expect(store.assertFence(runUid, attempt1)).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })
    await expect(
      store.complete(runUid, 'op-1', attempt1, {
        state: 'succeeded',
        resultRef: makeResultRef(runUid, 'op-1', '{}'),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })
  })

  it('tracks cancellation cleanly and blocks late completion of cancelled operations', async () => {
    const store = createPostgresOperationReceiptStore(db, { runMigrations: false })
    const runUid = `run-${crypto.randomUUID()}`
    const fence = makeFence()

    await store.reserve({
      agentRunUid: runUid,
      agentRun: 'cancel-run',
      namespace: 'agents',
      logicalStepId: 'step-cancel',
      operationId: 'op-cancel',
      operation: 'steering.ack',
      inputDigest: sha256Hex('cancel'),
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['steering.ack'],
      authorityDigest: sha256Hex('auth-cancel'),
      fence,
    })

    const cancelled = await store.markCancelled(runUid, 'op-cancel', fence, {
      state: 'cancelled',
      errorCode: 'operation_cancelled',
    })
    expect(cancelled.state).toBe('cancelled')

    await expect(
      store.complete(runUid, 'op-cancel', fence, {
        state: 'succeeded',
        resultRef: makeResultRef(runUid, 'op-cancel', '{}'),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'operation_cancelled' })
  })
})
