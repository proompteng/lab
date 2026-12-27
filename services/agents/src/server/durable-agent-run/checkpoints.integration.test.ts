import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  AttemptNotActiveError,
  CheckpointNotFoundError,
  CheckpointValidationError,
  CheckpointVersionConflictError,
  computeBytesSha256,
  computeCanonicalInputDigest,
  CursorRegressionError,
  defaultProviderCapabilities,
  fromVerifiedArtifactReceipt,
  IdentityMismatchError,
  InvalidStateTransitionError,
  makeLogicalOperationId,
  MissingResultBodyError,
  OperationKeyConflictError,
  OperationUnknownOutcomeError,
  restoreResumableStepBody,
  ResultBodyDigestMismatchError,
  RunCancellingError,
  StaleAttemptError,
  TerminalStateConflictError,
  type AgentRunIdentity,
  type FencedWriterScope,
  type OpaqueResultRef,
} from '../../durable-execution/contract'
import { createKyselyDb, type Db } from '../db'
import { up } from '../migrations/20261213_agents_durable_execution_checkpoints'
import { createDurableCheckpointStore, type DurableCheckpointStore } from './checkpoints'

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

const makeIdentity = (overrides: Partial<AgentRunIdentity> = {}): AgentRunIdentity => ({
  agentRunUid: crypto.randomUUID(),
  namespace: 'agents',
  name: `durable-run-${crypto.randomUUID().slice(0, 8)}`,
  specHash: computeCanonicalInputDigest({ spec: crypto.randomUUID() }),
  workspaceUid: `pvc-${crypto.randomUUID().slice(0, 12)}`,
  ...overrides,
})

const scopeFor = (identity: AgentRunIdentity, attempt: number): FencedWriterScope => ({
  ...identity,
  attempt,
})

const makeArtifactRef = (identity: AgentRunIdentity, suffix: string, body: Uint8Array): OpaqueResultRef =>
  fromVerifiedArtifactReceipt(
    {
      key: `agentruns/${identity.namespace}/${identity.name}/${identity.agentRunUid}/${suffix}`,
      sha256: computeBytesSha256(body),
      bytes: body.byteLength,
      verifiedReadback: true,
    },
    { contentType: 'application/json' },
  )

describe.skipIf(!url)('Durable AgentRun checkpoint store on PostgreSQL', () => {
  const schema = `durable_cp_test_${crypto.randomUUID().replaceAll('-', '')}`
  let root: Db | undefined
  let db: Db | undefined
  let peerDb: Db | undefined
  let store!: DurableCheckpointStore
  let peerStore!: DurableCheckpointStore

  beforeAll(async () => {
    root = createKyselyDb(url!)
    await root.schema.createSchema(schema).execute()
    const scopedUrl = new URL(url!)
    scopedUrl.searchParams.set('options', `-csearch_path=${schema}`)
    db = createKyselyDb(scopedUrl.href)
    peerDb = createKyselyDb(scopedUrl.href)
    await up(db)
    store = createDurableCheckpointStore(db, { runMigrations: false })
    peerStore = createDurableCheckpointStore(peerDb, { runMigrations: false })
  })

  afterAll(async () => {
    await peerDb?.destroy()
    await db?.destroy()
    if (root) {
      await root.schema.dropSchema(schema).ifExists().cascade().execute()
      await root.destroy()
    }
  })

  it('serializes concurrent attempt opens, prevents owner hijack, and fences stale and unfenced attempts', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')

    // 16 concurrent open calls across two pools for the same attempt owner: exactly one creates, 15 replay idempotently.
    const opening = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        (index % 2 === 0 ? store : peerStore).openOrResumeAttempt({
          identity,
          attempt: 1,
          attemptOwnerId: 'pod-attempt-1',
          invocationId: 'inv_durable_1',
          capabilities: caps,
        }),
      ),
    )
    expect(opening.filter((entry) => entry.created)).toHaveLength(1)
    expect(opening.filter((entry) => entry.replayed)).toHaveLength(15)
    expect(opening.every((entry) => entry.checkpoint.currentAttempt === 1 && entry.checkpoint.version === 1)).toBe(true)

    // Another writer cannot hijack attempt 1 with a different owner ID.
    await expect(
      peerStore.openOrResumeAttempt({
        identity,
        attempt: 1,
        attemptOwnerId: 'pod-rogue-1',
        invocationId: 'inv_durable_1',
        capabilities: caps,
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    // Unfenced future attempt 2 cannot write before opening/fencing attempt 2.
    await expect(
      peerStore.saveCheckpoint({
        scope: scopeFor(identity, 2),
        expectedVersion: 1,
        turn: { turnIndex: 1, status: 'running' },
      }),
    ).rejects.toBeInstanceOf(AttemptNotActiveError)

    // Concurrent attempt advancement 1 -> 2 across two pools with expectedAttempt CAS: exactly one wins.
    const advances = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 === 0 ? store : peerStore).openOrResumeAttempt({
          identity,
          attempt: 2,
          expectedAttempt: 1,
          attemptOwnerId: `pod-attempt-2-${index}`,
          invocationId: 'inv_durable_1',
          capabilities: caps,
        }),
      ),
    )
    const winners = advances.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<DurableCheckpointStore['openOrResumeAttempt']>>> =>
        result.status === 'fulfilled',
    )
    const losers = advances.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(7)
    expect(losers.every((loser) => loser.reason instanceof StaleAttemptError)).toBe(true)
    const winner = winners[0]!.value
    expect(winner.fencedPreviousAttempt).toBe(true)
    expect(winner.checkpoint.currentAttempt).toBe(2)
    expect(winner.checkpoint.version).toBe(2)

    // Stale attempt 1 is fenced across every write boundary.
    await expect(
      store.openOrResumeAttempt({
        identity,
        attempt: 1,
        attemptOwnerId: 'pod-attempt-1',
        capabilities: caps,
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        expectedVersion: winner.checkpoint.version,
        turn: { turnIndex: 1, status: 'running' },
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    await expect(
      store.reserveOperation({
        scope: scopeFor(identity, 1),
        operationId: 'turn:1:stale',
        inputDigest: computeCanonicalInputDigest({ stale: true }),
        kind: 'provider_turn',
        effectClass: 'non_idempotent_write',
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    await expect(
      store.commitTerminal({
        identity,
        attempt: 1,
        status: 'succeeded',
        operationId: 'finalize:stale',
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)
  })

  it.each(['namespace', 'name', 'specHash', 'workspaceUid', 'invocationId', 'provider', 'adapter'] as const)(
    'rejects identity mismatch on %s across read and write boundaries without mutating stored state',
    async (field) => {
      const identity = makeIdentity()
      const caps = defaultProviderCapabilities('codex-app-server', 'codex')
      const opened = await store.openOrResumeAttempt({
        identity,
        attempt: 1,
        attemptOwnerId: 'pod-1',
        invocationId: 'inv_original',
        capabilities: caps,
      })

      const badIdentity: AgentRunIdentity = {
        ...identity,
        ...(field === 'namespace' ? { namespace: 'other-ns' } : {}),
        ...(field === 'name' ? { name: 'other-run' } : {}),
        ...(field === 'specHash' ? { specHash: 'f'.repeat(64) } : {}),
        ...(field === 'workspaceUid' ? { workspaceUid: 'pvc-foreign-uid' } : {}),
      }
      const badInvocationId = field === 'invocationId' ? 'inv_foreign' : 'inv_original'
      const badCaps =
        field === 'provider'
          ? defaultProviderCapabilities('codex-app-server', 'other-provider')
          : field === 'adapter'
            ? defaultProviderCapabilities('agy-cli', 'codex')
            : caps

      let caught: unknown
      try {
        await peerStore.openOrResumeAttempt({
          identity: badIdentity,
          attempt: 2,
          attemptOwnerId: 'pod-2',
          invocationId: badInvocationId,
          capabilities: badCaps,
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(IdentityMismatchError)
      expect((caught as IdentityMismatchError).mismatchedFields).toContain(field)

      if (field === 'namespace' || field === 'name' || field === 'specHash' || field === 'workspaceUid') {
        await expect(peerStore.getVerifiedCheckpoint(badIdentity)).rejects.toBeInstanceOf(IdentityMismatchError)
        await expect(
          peerStore.saveCheckpoint({
            scope: scopeFor(badIdentity, 1),
            expectedVersion: opened.checkpoint.version,
            turn: { turnIndex: 1, status: 'running' },
          }),
        ).rejects.toBeInstanceOf(IdentityMismatchError)
        await expect(
          peerStore.reserveOperation({
            scope: scopeFor(badIdentity, 1),
            operationId: 'step:mismatch',
            inputDigest: computeCanonicalInputDigest({ field }),
            kind: 'tool_call',
            effectClass: 'read_only',
          }),
        ).rejects.toBeInstanceOf(IdentityMismatchError)
        await expect(peerStore.requestCancellation({ identity: badIdentity })).rejects.toBeInstanceOf(
          IdentityMismatchError,
        )
        await expect(
          peerStore.commitTerminal({ identity: badIdentity, attempt: 1, status: 'failed' }),
        ).rejects.toBeInstanceOf(IdentityMismatchError)
        await expect(peerStore.listOperations(badIdentity)).rejects.toBeInstanceOf(IdentityMismatchError)
      }

      const intact = await store.getVerifiedCheckpoint(identity)
      expect(intact).toEqual(opened.checkpoint)
    },
  )

  it('isolates recreated AgentRuns with identical namespace/name and distinct immutable UIDs', async () => {
    const caps = defaultProviderCapabilities('agy-cli', 'agy-ultra')
    const runA = makeIdentity({ namespace: 'agents', name: 'reused-name' })
    const runB = makeIdentity({ namespace: 'agents', name: 'reused-name' })

    const openedA = await store.openOrResumeAttempt({ identity: runA, attempt: 1, capabilities: caps })
    const openedB = await store.openOrResumeAttempt({ identity: runB, attempt: 1, capabilities: caps })

    await store.saveCheckpoint({
      scope: scopeFor(runA, 1),
      expectedVersion: openedA.checkpoint.version,
      turn: { turnIndex: 2, completedTurns: 1, status: 'running', providerSessionHandle: 'conv-a' },
    })

    expect((await store.getVerifiedCheckpoint(runA))?.turn.turnIndex).toBe(2)
    expect((await store.getVerifiedCheckpoint(runB))?.turn.turnIndex).toBe(0)
    expect(openedA.checkpoint.identity.agentRunUid).not.toBe(openedB.checkpoint.identity.agentRunUid)
  })

  it('enforces CAS serialization on concurrent checkpoint updates and monotonic turn/steering cursors including int64 seqs', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')
    const { checkpoint: initial } = await store.openOrResumeAttempt({
      identity,
      attempt: 1,
      attemptOwnerId: 'pod-1',
      capabilities: caps,
    })

    // 12 concurrent CAS writes on expectedVersion=1 across two pools: strictly one succeeds.
    const races = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? store : peerStore).saveCheckpoint({
          scope: scopeFor(identity, 1),
          attemptOwnerId: 'pod-1',
          expectedVersion: initial.version,
          turn: {
            turnIndex: 1,
            completedTurns: 0,
            status: 'running',
            providerSessionHandle: `thread-${index}`,
            providerTurnHandle: `turn-${index}`,
            activeOperationId: `turn:1:race-${index}`,
          },
        }),
      ),
    )
    const fulfilled = races.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<DurableCheckpointStore['saveCheckpoint']>>> =>
        result.status === 'fulfilled',
    )
    const rejected = races.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(11)
    for (const loss of rejected) {
      expect(loss.reason).toBeInstanceOf(CheckpointVersionConflictError)
      expect((loss.reason as CheckpointVersionConflictError).actualVersion).toBe(2)
    }

    const v2 = fulfilled[0]!.value
    const directiveId = crypto.randomUUID()
    const largeSeq = 9_007_199_254_740_000

    // Pause via steering gate cursor with int64 seq preserved through Postgres BIGINT.
    const v3 = await store.saveCheckpoint({
      scope: scopeFor(identity, 1),
      attemptOwnerId: 'pod-1',
      expectedVersion: v2.version,
      turn: { turnIndex: 1, completedTurns: 1, status: 'paused' },
      steering: {
        lastObservedSeq: largeSeq,
        lastAckedSeq: largeSeq,
        gateSeq: largeSeq,
        paused: true,
        lastDirectiveId: directiveId,
      },
      workspaceCommitSha: '1'.repeat(40),
    })
    expect(v3.status).toBe('paused')
    expect(v3.steering.lastObservedSeq).toBe(largeSeq)
    expect(v3.steering.gateSeq).toBe(largeSeq)
    expect(v3.steering.paused).toBe(true)

    // Cannot set status='running' while steering.paused remains true.
    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        expectedVersion: v3.version,
        status: 'running',
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    // Monotonic cursor regressions are rejected cleanly without advancing version.
    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        expectedVersion: v3.version,
        turn: { turnIndex: 0, completedTurns: 0 },
      }),
    ).rejects.toBeInstanceOf(CursorRegressionError)

    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        expectedVersion: v3.version,
        steering: { lastObservedSeq: largeSeq - 1, lastAckedSeq: largeSeq - 1, gateSeq: largeSeq - 1, paused: false },
      }),
    ).rejects.toBeInstanceOf(CursorRegressionError)

    // Resuming gate advances steering cursor and transitions back to running.
    const v4 = await peerStore.saveCheckpoint({
      scope: scopeFor(identity, 1),
      expectedVersion: v3.version,
      turn: { turnIndex: 2, completedTurns: 1, status: 'running' },
      steering: {
        lastObservedSeq: largeSeq + 1,
        lastAckedSeq: largeSeq + 1,
        gateSeq: largeSeq + 1,
        paused: false,
      },
    })
    expect(v4.status).toBe('running')
    expect(v4.steering.lastObservedSeq).toBe(largeSeq + 1)
    expect(v4.turn.turnIndex).toBe(2)
  })

  it('separates logical operation IDs from input digests, detects key conflicts, serializes concurrent dispatch, and preserves operation ID on confirmed-not-applied retry', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')
    await store.openOrResumeAttempt({ identity, attempt: 1, attemptOwnerId: 'pod-1', capabilities: caps })

    const sharedDigest = computeCanonicalInputDigest({ command: 'vitest', args: ['run'] })
    const opA = makeLogicalOperationId('turn', '1', 'test')
    const opB = makeLogicalOperationId('turn', '2', 'test')

    // Distinct logical operation IDs may intentionally share the exact same canonical input digest.
    const reservedA = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: opA,
      inputDigest: sharedDigest,
      kind: 'tool_call',
      effectClass: 'idempotent_write',
      resumable: true,
    })
    const reservedB = await peerStore.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: opB,
      inputDigest: sharedDigest,
      kind: 'tool_call',
      effectClass: 'idempotent_write',
      resumable: true,
    })
    expect(reservedA.created).toBe(true)
    expect(reservedB.created).toBe(true)
    expect(reservedA.operation.inputDigest).toBe(reservedB.operation.inputDigest)

    // Using inputDigest as operationId is rejected.
    await expect(
      store.reserveOperation({
        scope: scopeFor(identity, 1),
        operationId: sharedDigest,
        inputDigest: sharedDigest,
        kind: 'tool_call',
        effectClass: 'read_only',
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    // 16 concurrent reservations on the same operationId: strictly one creates, 15 replay.
    const opC = makeLogicalOperationId('turn', '3', 'publish')
    const digestC = computeCanonicalInputDigest({ artifact: 'report.json' })
    const concurrentReserves = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        (index % 2 === 0 ? store : peerStore).reserveOperation({
          scope: scopeFor(identity, 1),
          operationId: opC,
          inputDigest: digestC,
          kind: 'artifact_publish',
          effectClass: 'idempotent_write',
          resumable: true,
        }),
      ),
    )
    expect(concurrentReserves.filter((item) => item.created)).toHaveLength(1)
    expect(concurrentReserves.filter((item) => !item.created)).toHaveLength(15)

    // Reusing the same logical operationId with a different canonical inputDigest or metadata throws OperationKeyConflictError.
    await expect(
      peerStore.reserveOperation({
        scope: scopeFor(identity, 1),
        operationId: opC,
        inputDigest: computeCanonicalInputDigest({ artifact: 'different.json' }),
        kind: 'artifact_publish',
        effectClass: 'idempotent_write',
        resumable: true,
      }),
    ).rejects.toBeInstanceOf(OperationKeyConflictError)

    await expect(
      peerStore.reserveOperation({
        scope: scopeFor(identity, 1),
        operationId: opC,
        inputDigest: digestC,
        kind: 'external_write',
        effectClass: 'idempotent_write',
        resumable: true,
      }),
    ).rejects.toBeInstanceOf(OperationKeyConflictError)

    // Concurrent startOperation CAS on opC: strictly one caller starts it.
    const startRaces = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 === 0 ? store : peerStore).startOperation({
          scope: scopeFor(identity, 1),
          operationId: opC,
          inputDigest: digestC,
          expectedVersion: 1,
        }),
      ),
    )
    const startedWinners = startRaces.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<DurableCheckpointStore['startOperation']>>> =>
        result.status === 'fulfilled',
    )
    const startLosers = startRaces.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(startedWinners).toHaveLength(1)
    expect(startLosers).toHaveLength(7)
    expect(startLosers.every((loss) => loss.reason instanceof CheckpointVersionConflictError)).toBe(true)

    const inFlight = startedWinners[0]!.value
    expect(inFlight.dispatchCount).toBe(1)
    expect(inFlight.status).toBe('in_flight')

    // Confirmed-not-applied failure allows retry preserving the exact same logical operationId and inputDigest.
    const failed = await store.failOperation({
      scope: scopeFor(identity, 1),
      operationId: opC,
      expectedVersion: inFlight.version,
      outcomeCertainty: 'confirmed_not_applied',
      retryable: true,
      errorCode: 'PRECONDITION_TRANSIENT',
      errorSummary: 'Transient error before remote write',
    })
    expect(failed.status).toBe('failed')
    expect(failed.retryable).toBe(true)

    const reprobed = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: opC,
      inputDigest: digestC,
      kind: 'artifact_publish',
      effectClass: 'idempotent_write',
      resumable: true,
    })
    expect(reprobed.created).toBe(false)
    expect(reprobed.action).toBe('retry_with_same_operation_id')

    const retried = await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: opC,
      inputDigest: digestC,
      expectedVersion: failed.version,
    })
    expect(retried.operationId).toBe(opC)
    expect(retried.dispatchCount).toBe(2)
    expect(retried.status).toBe('in_flight')

    // Completing a resumable operation without resultRef is rejected at contract and DB layers.
    await expect(
      store.completeOperation({
        scope: scopeFor(identity, 1),
        operationId: opC,
        inputDigest: digestC,
        expectedVersion: retried.version,
        resultRef: null,
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    const body = Buffer.from('{"published":true}', 'utf8')
    const resultRef = makeArtifactRef(identity, 'report.json', body)
    const completed = await store.completeOperation({
      scope: scopeFor(identity, 1),
      operationId: opC,
      inputDigest: digestC,
      expectedVersion: retried.version,
      resultRef,
    })
    expect(completed.replayed).toBe(false)
    expect(completed.operation.status).toBe('succeeded')
    expect(completed.operation.resultRef).toEqual(resultRef)

    // Lost-ACK replay of completeOperation is idempotent; conflicting resultRef is rejected.
    const replayedComplete = await peerStore.completeOperation({
      scope: scopeFor(identity, 1),
      operationId: opC,
      inputDigest: digestC,
      expectedVersion: retried.version,
      resultRef,
    })
    expect(replayedComplete.replayed).toBe(true)

    await expect(
      peerStore.completeOperation({
        scope: scopeFor(identity, 1),
        operationId: opC,
        inputDigest: digestC,
        expectedVersion: retried.version,
        resultRef: makeArtifactRef(identity, 'other.json', Buffer.from('other')),
      }),
    ).rejects.toBeInstanceOf(OperationKeyConflictError)

    // Resumable body restoration proves a receipt alone cannot restore a missing or corrupted body.
    const restored = await restoreResumableStepBody(completed.operation, identity, async () => body)
    expect(Buffer.from(restored).toString('utf8')).toBe('{"published":true}')
    await expect(restoreResumableStepBody(completed.operation, identity, async () => null)).rejects.toBeInstanceOf(
      MissingResultBodyError,
    )
    await expect(
      restoreResumableStepBody(completed.operation, identity, async () => Buffer.from('{"published":false}')),
    ).rejects.toBeInstanceOf(ResultBodyDigestMismatchError)
  })

  it('fences interrupted in-flight writes into unknown_outcome on attempt rollover, blocks blind repeats, and requires authoritative reconciliation', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')
    await store.openOrResumeAttempt({ identity, attempt: 1, attemptOwnerId: 'pod-1', capabilities: caps })

    const writeADigest = computeCanonicalInputDigest({ mutation: 'create_pr' })
    const writeBDigest = computeCanonicalInputDigest({ mutation: 'update_linear' })
    const readDigest = computeCanonicalInputDigest({ query: 'git_status' })

    const writeA = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'effect:github-pr:1',
      inputDigest: writeADigest,
      kind: 'external_write',
      effectClass: 'non_idempotent_write',
      resumable: true,
    })
    const writeB = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'effect:linear-comment:1',
      inputDigest: writeBDigest,
      kind: 'external_write',
      effectClass: 'idempotent_write',
      resumable: false,
    })
    const readOp = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'read:git-status:1',
      inputDigest: readDigest,
      kind: 'tool_call',
      effectClass: 'read_only',
      resumable: false,
    })

    const startedWriteA = await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: writeA.operation.operationId,
      inputDigest: writeADigest,
      expectedVersion: writeA.operation.version,
    })
    await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: writeB.operation.operationId,
      inputDigest: writeBDigest,
      expectedVersion: writeB.operation.version,
    })
    const startedRead = await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: readOp.operation.operationId,
      inputDigest: readDigest,
      expectedVersion: readOp.operation.version,
    })

    // Pod 1 is evicted mid-flight. Attempt 2 fences attempt 1 atomically.
    const fenced = await peerStore.openOrResumeAttempt({
      identity,
      attempt: 2,
      expectedAttempt: 1,
      attemptOwnerId: 'pod-2',
      capabilities: caps,
    })
    expect(fenced.fencedPreviousAttempt).toBe(true)
    expect(fenced.fencedUnknownOperations).toBe(2)

    // Stale attempt 1 cannot complete its orphaned write.
    const prBody = Buffer.from('{"pr":42}', 'utf8')
    const prRef = makeArtifactRef(identity, 'pr-42.json', prBody)
    await expect(
      store.completeOperation({
        scope: scopeFor(identity, 1),
        operationId: writeA.operation.operationId,
        inputDigest: writeADigest,
        expectedVersion: startedWriteA.version,
        resultRef: prRef,
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    // Probing fenced writes on attempt 2 surfaces reconcile_required; blind startOperation is rejected.
    const probedA = await peerStore.reserveOperation({
      scope: scopeFor(identity, 2),
      operationId: writeA.operation.operationId,
      inputDigest: writeADigest,
      kind: 'external_write',
      effectClass: 'non_idempotent_write',
      resumable: true,
    })
    expect(probedA.action).toBe('reconcile_required')
    expect(probedA.operation.status).toBe('unknown_outcome')
    expect(probedA.operation.errorCode).toBe('ATTEMPT_FENCED_IN_FLIGHT')

    await expect(
      peerStore.startOperation({
        scope: scopeFor(identity, 2),
        operationId: writeA.operation.operationId,
        inputDigest: writeADigest,
        expectedVersion: probedA.operation.version,
      }),
    ).rejects.toBeInstanceOf(OperationUnknownOutcomeError)

    // Read-only operation from attempt 1 CAN safely retry preserving its logical operationId.
    const probedRead = await peerStore.reserveOperation({
      scope: scopeFor(identity, 2),
      operationId: readOp.operation.operationId,
      inputDigest: readDigest,
      kind: 'tool_call',
      effectClass: 'read_only',
      resumable: false,
    })
    expect(probedRead.action).toBe('retry_with_same_operation_id')
    const retriedRead = await peerStore.startOperation({
      scope: scopeFor(identity, 2),
      operationId: readOp.operation.operationId,
      inputDigest: readDigest,
      expectedVersion: startedRead.version,
    })
    expect(retriedRead.fencedAttempt).toBe(2)
    expect(retriedRead.dispatchCount).toBe(2)

    // Authoritative reconciliation A: external readback proved PR 42 was created.
    const reconciledA = await peerStore.reconcileOperation({
      scope: scopeFor(identity, 2),
      operationId: writeA.operation.operationId,
      inputDigest: writeADigest,
      expectedVersion: probedA.operation.version,
      resolution: { outcome: 'confirmed_succeeded', resultRef: prRef },
    })
    expect(reconciledA.replayed).toBe(false)
    expect(reconciledA.operation.status).toBe('succeeded')
    expect(reconciledA.operation.resultRef).toEqual(prRef)
    // Lost-ACK replay of reconciliation is idempotent.
    const replayedReconcileA = await peerStore.reconcileOperation({
      scope: scopeFor(identity, 2),
      operationId: writeA.operation.operationId,
      inputDigest: writeADigest,
      expectedVersion: probedA.operation.version,
      resolution: { outcome: 'confirmed_succeeded', resultRef: prRef },
    })
    expect(replayedReconcileA.replayed).toBe(true)

    // Authoritative reconciliation B: external readback proved Linear comment was NOT created -> retryable with same operationId.
    const probedB = await peerStore.getOperation(identity, writeB.operation.operationId)
    expect(probedB?.status).toBe('unknown_outcome')
    const reconciledB = await peerStore.reconcileOperation({
      scope: scopeFor(identity, 2),
      operationId: writeB.operation.operationId,
      inputDigest: writeBDigest,
      expectedVersion: probedB!.version,
      resolution: { outcome: 'confirmed_not_applied', retryable: true },
    })
    expect(reconciledB.replayed).toBe(false)
    expect(reconciledB.operation.status).toBe('failed')
    expect(reconciledB.operation.outcomeCertainty).toBe('confirmed_not_applied')
    expect(
      (
        await peerStore.reconcileOperation({
          scope: scopeFor(identity, 2),
          operationId: writeB.operation.operationId,
          inputDigest: writeBDigest,
          expectedVersion: probedB!.version,
          resolution: { outcome: 'confirmed_not_applied', retryable: true },
        })
      ).replayed,
    ).toBe(true)

    const retriedB = await peerStore.startOperation({
      scope: scopeFor(identity, 2),
      operationId: writeB.operation.operationId,
      inputDigest: writeBDigest,
      expectedVersion: reconciledB.operation.version,
    })
    expect(retriedB.operationId).toBe(writeB.operation.operationId)
    expect(retriedB.dispatchCount).toBe(2)

    // Explicit markOperationUnknown on same-attempt lost ACK also blocks blind retry.
    const unknownB = await peerStore.markOperationUnknown({
      scope: scopeFor(identity, 2),
      operationId: writeB.operation.operationId,
      expectedVersion: retriedB.version,
      errorCode: 'HTTP_TIMEOUT',
      errorSummary: 'Lost response from remote API',
    })
    expect(unknownB.replayed).toBe(false)
    expect(unknownB.operation.status).toBe('unknown_outcome')
    expect(
      (
        await peerStore.markOperationUnknown({
          scope: scopeFor(identity, 2),
          operationId: writeB.operation.operationId,
          expectedVersion: retriedB.version,
          errorCode: 'HTTP_TIMEOUT',
        })
      ).replayed,
    ).toBe(true)
    await expect(
      peerStore.startOperation({
        scope: scopeFor(identity, 2),
        operationId: writeB.operation.operationId,
        inputDigest: writeBDigest,
        expectedVersion: unknownB.operation.version,
      }),
    ).rejects.toBeInstanceOf(OperationUnknownOutcomeError)
  })

  it('enforces replay-safe cancellation latches, cleanup attestation, and immutable terminal states', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')
    const { checkpoint: opened } = await store.openOrResumeAttempt({
      identity,
      attempt: 1,
      attemptOwnerId: 'pod-1',
      capabilities: caps,
    })

    // Seed one pending op, one in-flight read op, and one in-flight write op.
    const pendingOp = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'step:pending',
      inputDigest: computeCanonicalInputDigest({ op: 'pending' }),
      kind: 'tool_call',
      effectClass: 'read_only',
    })
    const writeDigest = computeCanonicalInputDigest({ op: 'in-flight-write' })
    const writeOp = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'step:write',
      inputDigest: writeDigest,
      kind: 'external_write',
      effectClass: 'non_idempotent_write',
    })
    await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: writeOp.operation.operationId,
      inputDigest: writeDigest,
      expectedVersion: writeOp.operation.version,
    })

    // Latch cancellation; replay is idempotent.
    const cancelReq1 = await store.requestCancellation({
      identity,
      expectedVersion: opened.version,
      operationId: 'cancel:user-1',
      requestedBy: 'operator:alice',
      reason: 'User requested stop',
    })
    expect(cancelReq1.applied).toBe(true)
    expect(cancelReq1.checkpoint.status).toBe('cancelling')

    const cancelReq2 = await peerStore.requestCancellation({
      identity,
      operationId: 'cancel:user-2',
      requestedBy: 'operator:bob',
      reason: 'Duplicate stop',
    })
    expect(cancelReq2.applied).toBe(false)
    expect(cancelReq2.alreadyCancelling).toBe(true)
    expect(cancelReq2.checkpoint.cancellation?.requestedBy).toBe('operator:alice')

    // Normal progress and non-cancelled terminal commits are blocked while cancelling.
    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        expectedVersion: cancelReq1.checkpoint.version,
        turn: { turnIndex: 1, status: 'running' },
      }),
    ).rejects.toBeInstanceOf(RunCancellingError)

    await expect(
      store.commitTerminal({
        identity,
        attempt: 1,
        status: 'succeeded',
        operationId: 'finalize:1',
      }),
    ).rejects.toBeInstanceOf(RunCancellingError)

    // Provider with verifiableCancellationCleanup=true cannot finalize cancellation without cleanupVerified + processesStopped.
    await expect(
      store.commitTerminal({
        identity,
        attempt: 1,
        status: 'cancelled',
        operationId: 'cancel:user-1',
        cleanupVerified: false,
        processesStopped: false,
      }),
    ).rejects.toBeInstanceOf(InvalidStateTransitionError)

    // Finalize cancellation with verified cleanup.
    const finalized = await store.commitTerminal({
      identity,
      attempt: 1,
      expectedVersion: cancelReq1.checkpoint.version,
      status: 'cancelled',
      operationId: 'cancel:user-1',
      cleanupVerified: true,
      processesStopped: true,
    })
    expect(finalized.replayed).toBe(false)
    expect(finalized.checkpoint.status).toBe('cancelled')
    expect(finalized.checkpoint.cancellation?.cleanupVerified).toBe(true)
    expect(finalized.checkpoint.cancellation?.processesStopped).toBe(true)

    // Pending op was cancelled and in-flight write was fenced to unknown_outcome.
    expect((await store.getOperation(identity, pendingOp.operation.operationId))?.status).toBe('cancelled')
    const fencedWrite = await store.getOperation(identity, writeOp.operation.operationId)
    expect(fencedWrite?.status).toBe('unknown_outcome')
    expect(fencedWrite?.errorCode).toBe('CANCELLED_WHILE_IN_FLIGHT')

    // Replay of terminal cancellation with pre-commit expectedVersion is idempotent.
    const replayedCancel = await peerStore.commitTerminal({
      identity,
      attempt: 1,
      expectedVersion: cancelReq1.checkpoint.version,
      status: 'cancelled',
      operationId: 'cancel:user-1',
      cleanupVerified: true,
      processesStopped: true,
    })
    expect(replayedCancel.replayed).toBe(true)
    expect(replayedCancel.checkpoint.version).toBe(finalized.checkpoint.version)

    // Cannot overwrite terminal cancellation or open a new attempt.
    await expect(
      store.commitTerminal({ identity, attempt: 1, status: 'succeeded', operationId: 'finalize:late' }),
    ).rejects.toBeInstanceOf(TerminalStateConflictError)
    await expect(store.openOrResumeAttempt({ identity, attempt: 2, capabilities: caps })).rejects.toBeInstanceOf(
      TerminalStateConflictError,
    )

    // Post-cancellation reconciliation of the unknown_outcome write is still permitted.
    const reconciledAfterCancel = await store.reconcileOperation({
      scope: scopeFor(identity, 1),
      operationId: writeOp.operation.operationId,
      inputDigest: writeDigest,
      expectedVersion: fencedWrite!.version,
      resolution: { outcome: 'confirmed_cancelled', reason: 'Verified remote write did not commit' },
    })
    expect(reconciledAfterCancel.operation.status).toBe('cancelled')
  })

  it('serializes competing terminal commits and keeps committed succeeded state immutable against late cancellation', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('exec', 'anypi')
    const { checkpoint: opened } = await store.openOrResumeAttempt({
      identity,
      attempt: 1,
      attemptOwnerId: 'pod-1',
      capabilities: caps,
    })

    const resultBody = Buffer.from('{"answer":"done"}', 'utf8')
    const resultRef = makeArtifactRef(identity, 'final.json', resultBody)

    // Race succeeded vs failed across two pools on the same expectedVersion.
    const race = await Promise.allSettled([
      store.commitTerminal({
        identity,
        attempt: 1,
        expectedVersion: opened.version,
        status: 'succeeded',
        operationId: 'finalize:win',
        resultRef,
      }),
      peerStore.commitTerminal({
        identity,
        attempt: 1,
        expectedVersion: opened.version,
        status: 'failed',
        operationId: 'finalize:lose',
        errorCode: 'RACE_ERROR',
      }),
    ])
    const won = race.filter((entry) => entry.status === 'fulfilled')
    const lost = race.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect(lost[0]!.reason).toBeInstanceOf(TerminalStateConflictError)

    const committed = (won[0]! as PromiseFulfilledResult<Awaited<ReturnType<DurableCheckpointStore['commitTerminal']>>>)
      .value.checkpoint

    // Late cancellation request after terminal commit does NOT clobber committed terminal state.
    const lateCancel = await store.requestCancellation({ identity, reason: 'Too late' })
    expect(lateCancel.applied).toBe(false)
    expect(lateCancel.alreadyTerminal).toBe(true)
    expect(lateCancel.checkpoint.status).toBe(committed.status)

    // Exact replay of the winning terminal commit succeeds idempotently.
    const replay = await peerStore.commitTerminal({
      identity,
      attempt: 1,
      expectedVersion: opened.version,
      status: committed.status as 'succeeded' | 'failed',
      operationId: committed.terminal!.operationId,
      errorCode: committed.terminal!.errorCode,
      resultRef: committed.terminal!.resultRef,
    })
    expect(replay.replayed).toBe(true)
    expect(replay.checkpoint.version).toBe(committed.version)
  })

  it('enforces database-level CHECK constraints against direct invariant violations', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')
    await store.openOrResumeAttempt({ identity, attempt: 1, capabilities: caps })

    const digest = computeCanonicalInputDigest({ check: 'db-constraints' })

    // SQL CHECK forbids operation_id equal to input_digest.
    await expect(
      sql`
        INSERT INTO agent_run_durable_operations (
          agent_run_uid, operation_id, input_digest, kind, effect_class, resumable,
          status, outcome_certainty, created_attempt, fenced_attempt
        ) VALUES (
          ${identity.agentRunUid}, ${digest}, ${digest}, 'tool_call', 'read_only', false,
          'pending', 'confirmed_not_applied', 1, 1
        )
      `.execute(db!),
    ).rejects.toThrow()

    // SQL CHECK forbids resumable succeeded operation with NULL result_ref.
    await expect(
      sql`
        INSERT INTO agent_run_durable_operations (
          agent_run_uid, operation_id, input_digest, kind, effect_class, resumable,
          status, outcome_certainty, created_attempt, fenced_attempt, dispatch_count, started_at, completed_at
        ) VALUES (
          ${identity.agentRunUid}, 'op:resumable-missing-ref', ${digest}, 'provider_turn', 'non_idempotent_write', true,
          'succeeded', 'confirmed_applied', 1, 1, 1, now(), now()
        )
      `.execute(db!),
    ).rejects.toThrow()

    // SQL CHECK forbids failed operation with unknown outcome marked retryable=true.
    await expect(
      sql`
        INSERT INTO agent_run_durable_operations (
          agent_run_uid, operation_id, input_digest, kind, effect_class, resumable,
          status, outcome_certainty, created_attempt, fenced_attempt, dispatch_count, retryable, started_at, completed_at
        ) VALUES (
          ${identity.agentRunUid}, 'op:unknown-retryable', ${digest}, 'external_write', 'non_idempotent_write', false,
          'failed', 'unknown', 1, 1, 1, true, now(), now()
        )
      `.execute(db!),
    ).rejects.toThrow()
  })

  it('keeps cancellation latched across attempt rollover, supports controllerFinalize, and enforces operation cancellation/list boundaries', async () => {
    const identity = makeIdentity()
    const caps = defaultProviderCapabilities('codex-app-server', 'codex')

    // Opening attempt > 1 for a non-existent run is rejected rather than fabricating a skipped attempt.
    await expect(store.openOrResumeAttempt({ identity, attempt: 2, capabilities: caps })).rejects.toBeInstanceOf(
      CheckpointNotFoundError,
    )
    await expect(store.getCheckpoint('invalid uid with spaces')).rejects.toBeInstanceOf(CheckpointValidationError)
    expect(await store.listOperations(identity)).toEqual([])

    const opened = await store.openOrResumeAttempt({
      identity,
      attempt: 1,
      attemptOwnerId: 'pod-1',
      capabilities: caps,
    })

    // Mark turn 1 running, then verify auth material in artifactRefs is rejected before DB mutation.
    const runningTurn = await store.saveCheckpoint({
      scope: scopeFor(identity, 1),
      attemptOwnerId: 'pod-1',
      expectedVersion: opened.checkpoint.version,
      turn: { turnIndex: 1, completedTurns: 0, status: 'running', providerSessionHandle: 'thread-1' },
    })
    await expect(
      store.saveCheckpoint({
        scope: scopeFor(identity, 1),
        attemptOwnerId: 'pod-1',
        expectedVersion: runningTurn.version,
        artifactRefs: [
          {
            kind: 'artifact_store',
            ref: 's3://bucket/key?X-Amz-Signature=secret',
            sha256: 'a'.repeat(64),
            bytes: 10,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    // Reserve two operations: cancel one explicitly and fail one with unknown outcome.
    const cancelDigest = computeCanonicalInputDigest({ op: 'cancel-me' })
    const cancelOp = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'step:cancel-me',
      inputDigest: cancelDigest,
      kind: 'tool_call',
      effectClass: 'read_only',
    })
    const cancelledOp = await store.cancelOperation({
      scope: scopeFor(identity, 1),
      operationId: cancelOp.operation.operationId,
      expectedVersion: cancelOp.operation.version,
      reason: 'Superseded by new plan',
    })
    expect(cancelledOp.replayed).toBe(false)
    expect(cancelledOp.operation.status).toBe('cancelled')
    expect(
      (
        await store.cancelOperation({
          scope: scopeFor(identity, 1),
          operationId: cancelOp.operation.operationId,
          expectedVersion: cancelOp.operation.version,
        })
      ).replayed,
    ).toBe(true)

    const unknownFailDigest = computeCanonicalInputDigest({ op: 'fail-unknown' })
    const unknownFailOp = await store.reserveOperation({
      scope: scopeFor(identity, 1),
      operationId: 'step:fail-unknown',
      inputDigest: unknownFailDigest,
      kind: 'external_write',
      effectClass: 'non_idempotent_write',
    })
    const startedFailOp = await store.startOperation({
      scope: scopeFor(identity, 1),
      operationId: unknownFailOp.operation.operationId,
      inputDigest: unknownFailDigest,
      expectedVersion: unknownFailOp.operation.version,
    })
    await expect(
      store.failOperation({
        scope: scopeFor(identity, 1),
        operationId: unknownFailOp.operation.operationId,
        expectedVersion: startedFailOp.version,
        outcomeCertainty: 'unknown',
        retryable: true,
        errorCode: 'AMBIGUOUS_WRITE',
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    const failedUnknown = await store.failOperation({
      scope: scopeFor(identity, 1),
      operationId: unknownFailOp.operation.operationId,
      expectedVersion: startedFailOp.version,
      outcomeCertainty: 'unknown',
      retryable: false,
      errorCode: 'AMBIGUOUS_WRITE',
    })
    await expect(
      store.startOperation({
        scope: scopeFor(identity, 1),
        operationId: unknownFailOp.operation.operationId,
        inputDigest: unknownFailDigest,
        expectedVersion: failedUnknown.version,
      }),
    ).rejects.toBeInstanceOf(OperationUnknownOutcomeError)

    // Latch cancellation, then roll over to attempt 2: cancellation must remain latched and running turn becomes interrupted.
    await store.requestCancellation({ identity, reason: 'Eviction during stop' })
    const rolled = await peerStore.openOrResumeAttempt({
      identity,
      attempt: 2,
      expectedAttempt: 1,
      attemptOwnerId: 'pod-2',
      capabilities: caps,
    })
    expect(rolled.checkpoint.status).toBe('cancelling')
    expect(rolled.checkpoint.turn.status).toBe('interrupted')

    // controllerFinalize rejects non-cancelled status and stale attempts, and succeeds for current attempt cancellation.
    await expect(
      peerStore.commitTerminal({
        identity,
        attempt: 2,
        controllerFinalize: true,
        status: 'succeeded',
      }),
    ).rejects.toBeInstanceOf(CheckpointValidationError)

    await expect(
      peerStore.commitTerminal({
        identity,
        attempt: 1,
        controllerFinalize: true,
        status: 'cancelled',
        cleanupVerified: true,
        processesStopped: true,
      }),
    ).rejects.toBeInstanceOf(StaleAttemptError)

    const controllerDone = await peerStore.commitTerminal({
      identity,
      attempt: 2,
      controllerFinalize: true,
      status: 'cancelled',
      operationId: 'cancel:controller',
      cleanupVerified: true,
      processesStopped: true,
    })
    expect(controllerDone.replayed).toBe(false)
    expect(controllerDone.checkpoint.status).toBe('cancelled')

    // Filtering listOperations by status returns only matching operations deterministically.
    const cancelledOnly = await store.listOperations(identity, { status: 'cancelled' })
    expect(cancelledOnly.map((item) => item.operationId)).toEqual(['step:cancel-me'])
    const failedOnly = await store.listOperations(identity, { status: 'failed' })
    expect(failedOnly.map((item) => item.operationId)).toEqual(['step:fail-unknown'])
  })
})
