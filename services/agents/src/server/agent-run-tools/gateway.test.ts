import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  AGENT_RUN_TOOLS_EXECUTE_PATH,
  AGENT_RUN_TOOLS_HEALTH_PATH,
  AGENT_RUN_TOOLS_OPERATIONS_PATH,
  AgentRunOperationError,
  BUILTIN_OPERATION_EFFECT_POLICIES,
  computeCanonicalInputDigest,
  createAgentRunOperationGateway,
  createAgentRunToolsHttpClient,
  createAgentRunToolsHttpHandler,
  createInMemoryOperationReceiptStore,
  createInMemoryOperationResultStore,
  createIsolatedWorkspaceRootResolver,
  createRelayActionRegistry,
  createRelayBoundary,
  createS3OperationResultStore,
  createSteeringRunnerBoundary,
  createWorkspaceExecutor,
  type RelayBoundaryClient,
} from './index'
import { createAgentRunToolsFixture } from './test-fixtures.test-support'

const tempDirs: string[] = []

const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isPidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

const waitForFile = async (path: string, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim()
      if (content.length > 0) return content
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for file ${path}`)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const createTestHarness = (
  options: {
    allowedRelayActions?: string[]
    workspaceAccess?: 'read-only' | 'read-write'
    relayClient?: RelayBoundaryClient
    workspaceHooks?: Parameters<typeof createWorkspaceExecutor>[0]['hooks']
    pipeDrainGraceMs?: number
    cancelGraceMs?: number
    killGraceMs?: number
  } = {},
) => {
  const baseDir = makeTempDir('agent-run-tools-')
  const fx = createAgentRunToolsFixture({
    allowedRelayActions: options.allowedRelayActions ?? ['k8s.pods.logs', 'github.issue.comment'],
    workspaceAccess: options.workspaceAccess,
  })
  const workspaceRoot = join(baseDir, fx.namespace, fx.runUid, fx.workspaceUid)
  mkdirSync(workspaceRoot, { recursive: true })
  writeFileSync(join(workspaceRoot, 'hello.txt'), 'line1\nline2\nline3\n')

  const receipts = createInMemoryOperationReceiptStore()
  const results = createInMemoryOperationResultStore()

  const defaultRelayClient: RelayBoundaryClient = {
    execute: vi.fn(async (req) => ({
      operationId: req.operationId,
      resultBytes: Buffer.from(JSON.stringify({ ok: true, op: req.operation, args: req.arguments }), 'utf8'),
      contentType: 'application/json',
      authorizationReceiptId: randomUUID(),
      executionReceiptId: randomUUID(),
      upstreamStatus: 200,
    })),
    getExecution: vi.fn<RelayBoundaryClient['getExecution']>(async (lookup) => ({
      lookupReceiptId: randomUUID(),
      execution: {
        operationId: lookup.operationId,
        outcome: 'started',
        authorizationReceiptId: randomUUID(),
        executionReceiptId: randomUUID(),
        upstreamStatus: 0,
        resultHashBase64: '',
        requestHashBase64: lookup.executionRequestHashBase64,
        updatedAtUnixMs: Date.now(),
      },
    })),
  }

  const relayClient = options.relayClient ?? defaultRelayClient
  const relay = createRelayBoundary({
    clientService: 'agents-run-tools',
    registry: createRelayActionRegistry([
      {
        actionId: 'k8s.pods.logs',
        connectorId: 'kubernetes',
        operation: 'pod_logs',
        ofzAction: 'kubernetes.pods.logs',
        readOnly: true,
        inputSchema: z.strictObject({ namespace: z.string().min(1), pod: z.string().min(1) }),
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
          body: z.string().min(1),
        }),
      },
    ]),
    client: relayClient,
  })

  const workspace = createWorkspaceExecutor({
    resolveWorkspaceRoot: createIsolatedWorkspaceRootResolver(baseDir),
    pipeDrainGraceMs: options.pipeDrainGraceMs ?? 80,
    cancelGraceMs: options.cancelGraceMs ?? 150,
    killGraceMs: options.killGraceMs ?? 150,
    hooks: options.workspaceHooks,
  })

  let configMapRevision = 1
  const steeringKube = {
    get: fx.get,
    list: vi.fn(async () => ({ items: [] })),
    logs: vi.fn(async () => ''),
    createManifest: vi.fn(async (manifest: string) => {
      const parsed = JSON.parse(manifest) as Record<string, unknown>
      const meta = parsed.metadata as Record<string, unknown>
      meta.resourceVersion = String(++configMapRevision)
      fx.configMaps.set(String(meta.name), parsed)
      return parsed
    }),
    patch: vi.fn(async (_kind: string, name: string, _ns: string, body: Record<string, unknown>) => {
      const existing = fx.configMaps.get(name)
      if (!existing) throw new Error('not found')
      const updated = {
        ...existing,
        metadata: {
          ...(existing.metadata as Record<string, unknown>),
          resourceVersion: String(++configMapRevision),
        },
        data: body.data,
      }
      fx.configMaps.set(name, updated)
      return updated
    }),
  }

  const steering = createSteeringRunnerBoundary(steeringKube)
  const gateway = createAgentRunOperationGateway({
    identity: fx.verifier,
    receipts,
    results,
    workspace,
    steering,
    relay,
  })

  return {
    baseDir,
    workspaceRoot,
    fx,
    receipts,
    results,
    relay,
    relayClient,
    workspace,
    steering,
    steeringKube,
    gateway,
  }
}

describe('AgentRun operation gateway — idempotency, result refs, and journal safety', () => {
  it('replays identical operations using (agentRunUid, operationId), detects canonical input conflicts, and keeps receipts free of auth/body text', async () => {
    const h = createTestHarness()
    const counterPath = join(h.workspaceRoot, 'counter.txt')

    const first = await h.gateway.execute(h.fx.token, {
      operationId: 'step-1/exec',
      logicalStepId: 'step-1',
      operation: 'workspace.exec',
      input: { command: `printf x >> counter.txt && echo "MODEL_SECRET_OUTPUT_TEXT"` },
      expectedEffectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['workspace.exec'],
    })

    expect(first.outcome).toBe('succeeded')
    expect(first.replayed).toBe(false)
    if (first.outcome !== 'succeeded') throw new Error('expected success')
    expect(readFileSync(counterPath, 'utf8')).toBe('x')

    // Journal-safe receipt must NEVER contain bearer token, raw command text, or stdout body text.
    const serializedReceipt = JSON.stringify(first.receipt)
    expect(serializedReceipt).not.toContain(h.fx.token)
    expect(serializedReceipt).not.toContain('MODEL_SECRET_OUTPUT_TEXT')
    expect(serializedReceipt).not.toContain('counter.txt')
    expect(first.resultRef.verifiedReadback).toBe(true)
    expect(first.resultRef.sha256).toMatch(/^[a-f0-9]{64}$/)

    // Exact retry with the same logical operationId replays cached verified body without re-running command.
    const replay = await h.gateway.execute(h.fx.token, {
      operationId: 'step-1/exec',
      logicalStepId: 'step-1',
      operation: 'workspace.exec',
      input: { command: `printf x >> counter.txt && echo "MODEL_SECRET_OUTPUT_TEXT"` },
    })
    expect(replay.outcome).toBe('succeeded')
    expect(replay.replayed).toBe(true)
    if (replay.outcome !== 'succeeded') throw new Error('expected replay success')
    expect(replay.receipt.receiptId).toBe(first.receipt.receiptId)
    expect(replay.resultRef).toEqual(first.resultRef)
    expect(readFileSync(counterPath, 'utf8')).toBe('x')

    // Canonical key ordering yields identical digest on replay.
    const readFirst = await h.gateway.execute(h.fx.token, {
      operationId: 'step-2/read',
      logicalStepId: 'step-2',
      operation: 'workspace.read_file',
      input: { path: 'hello.txt', startLine: 1, endLine: 2 },
    })
    const readReplay = await h.gateway.execute(h.fx.token, {
      operationId: 'step-2/read',
      logicalStepId: 'step-2',
      operation: 'workspace.read_file',
      input: { endLine: 2, startLine: 1, path: 'hello.txt' },
    })
    expect(readFirst.outcome).toBe('succeeded')
    expect(readReplay.outcome).toBe('succeeded')
    expect(readReplay.replayed).toBe(true)

    // Reusing the same operationId with different input or logicalStepId fails with 409 idempotency_conflict.
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'step-1/exec',
        logicalStepId: 'step-1',
        operation: 'workspace.exec',
        input: { command: 'printf y >> counter.txt' },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' })

    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'step-1/exec',
        logicalStepId: 'step-999',
        operation: 'workspace.exec',
        input: { command: `printf x >> counter.txt && echo "MODEL_SECRET_OUTPUT_TEXT"` },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' })

    // Mismatched expected effect policy is rejected before reservation.
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'step-3/exec',
        logicalStepId: 'step-3',
        operation: 'workspace.exec',
        input: { command: 'echo ok' },
        expectedEffectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['workspace.read_file'],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'effect_policy_mismatch' })
  })

  it('refuses to restore a missing or corrupted body from receipt alone and never blindly re-runs a write', async () => {
    const h = createTestHarness()
    const counterPath = join(h.workspaceRoot, 'write-once.txt')

    const first = await h.gateway.execute(h.fx.token, {
      operationId: 'step-resumable/write',
      logicalStepId: 'step-resumable',
      operation: 'workspace.exec',
      input: { command: 'printf 1 >> write-once.txt && echo done' },
    })
    expect(first.outcome).toBe('succeeded')
    if (first.outcome !== 'succeeded') throw new Error('expected success')

    // Access-controlled getResult succeeds while body is intact.
    const fetched = await h.gateway.getResult(h.fx.token, { refId: first.resultRef.refId })
    expect(fetched.resultRef).toEqual(first.resultRef)
    expect((fetched.result as { stdout: string }).stdout.trim()).toBe('done')

    // Corrupting the stored body triggers SHA-256 verification failure.
    h.results.corruptBodyForTest(first.resultRef.refId, Buffer.from('{"tampered":true}'))
    await expect(h.gateway.getResult(h.fx.token, { refId: first.resultRef.refId })).rejects.toMatchObject({
      status: 502,
      code: 'result_body_corrupted',
    })

    // Deleting the stored body leaves the receipt intact, but replay MUST fail with result_body_unavailable
    // and MUST NOT re-execute the write command.
    h.results.deleteBodyForTest(first.resultRef.refId)
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'step-resumable/write',
        logicalStepId: 'step-resumable',
        operation: 'workspace.exec',
        input: { command: 'printf 1 >> write-once.txt && echo done' },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AgentRunOperationError &&
        err.status === 410 &&
        err.code === 'result_body_unavailable' &&
        err.details?.receipt?.resultRef?.refId === first.resultRef.refId,
    )
    expect(readFileSync(counterPath, 'utf8')).toBe('1')
  })

  it('isolates operation receipts and opaque result references across different AgentRuns', async () => {
    const h = createTestHarness()
    const runB = createAgentRunToolsFixture({
      runName: 'durable-run-2',
      runUid: '22222222-3333-4444-8555-666666666666',
      podName: 'durable-run-2-pod-1',
      podUid: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      jobName: 'durable-run-2-job',
      jobUid: '88888888-7777-4666-8555-444444444444',
      workspaceUid: 'ws-uid-22222222-3333-4444',
    })
    const workspaceRootB = join(h.baseDir, runB.namespace, runB.runUid, runB.workspaceUid)
    mkdirSync(workspaceRootB, { recursive: true })
    writeFileSync(join(workspaceRootB, 'hello.txt'), 'run-b-content\n')

    const gatewayB = createAgentRunOperationGateway({
      identity: runB.verifier,
      receipts: h.receipts,
      results: h.results,
      workspace: h.workspace,
    })

    const resA = await h.gateway.execute(h.fx.token, {
      operationId: 'shared-logical-op-1',
      logicalStepId: 'step-1',
      operation: 'workspace.read_file',
      input: { path: 'hello.txt' },
    })
    const resB = await gatewayB.execute(runB.token, {
      operationId: 'shared-logical-op-1',
      logicalStepId: 'step-1',
      operation: 'workspace.read_file',
      input: { path: 'hello.txt' },
    })

    expect(resA.outcome).toBe('succeeded')
    expect(resB.outcome).toBe('succeeded')
    if (resA.outcome !== 'succeeded' || resB.outcome !== 'succeeded') throw new Error('expected success')
    expect(resA.resultRef.refId).not.toBe(resB.resultRef.refId)
    expect((resA.result as { content: string }).content).toContain('line1')
    expect((resB.result as { content: string }).content).toContain('run-b-content')

    // Run B cannot dereference Run A's opaque result reference.
    await expect(gatewayB.getResult(runB.token, { refId: resA.resultRef.refId })).rejects.toMatchObject({
      status: 404,
      code: 'receipt_not_found',
    })
  })
})

describe('AgentRun operation gateway — cancellation, stale attempts, and indeterminate shell outcomes', () => {
  it('cancels an in-flight shell command, kills its descendant process group, confirms processesStopped, and refuses replay', async () => {
    const h = createTestHarness()
    const pidFile = join(h.workspaceRoot, 'child.pid')
    const runFile = join(h.workspaceRoot, 'started.count')

    const pending = h.gateway.execute(h.fx.token, {
      operationId: 'step-cancel/exec',
      logicalStepId: 'step-cancel',
      operation: 'workspace.exec',
      input: {
        command: `printf x >> started.count; sleep 30 & echo $! > child.pid; wait`,
        timeoutSeconds: 30,
      },
    })

    const childPid = Number(await waitForFile(pidFile))
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true)

    const cancelOutcome = await h.gateway.cancel(h.fx.token, {
      operationId: 'step-cancel/exec',
      reason: 'operator requested stop',
    })
    const execOutcome = await pending

    expect(cancelOutcome.cancelled).toBe(true)
    expect(cancelOutcome.indeterminateReason).toBeNull()
    expect(cancelOutcome.receipt.state).toBe('cancelled')
    expect(cancelOutcome.receipt.shellReceipt?.processesStopped).toBe(true)
    expect(execOutcome.outcome).toBe('cancelled')
    expect(isPidAlive(childPid)).toBe(false)

    // Repeated cancellation is safe and idempotent.
    const secondCancel = await h.gateway.cancel(h.fx.token, { operationId: 'step-cancel/exec' })
    expect(secondCancel.cancelled).toBe(true)
    expect(secondCancel.receipt.receiptId).toBe(cancelOutcome.receipt.receiptId)

    // Retrying the cancelled logical operationId does NOT re-run the shell command.
    const replay = await h.gateway.execute(h.fx.token, {
      operationId: 'step-cancel/exec',
      logicalStepId: 'step-cancel',
      operation: 'workspace.exec',
      input: {
        command: `printf x >> started.count; sleep 30 & echo $! > child.pid; wait`,
        timeoutSeconds: 30,
      },
    })
    expect(replay.outcome).toBe('cancelled')
    expect(replay.replayed).toBe(true)
    expect(readFileSync(runFile, 'utf8')).toBe('x')
  })

  it('marks cancellation indeterminate when process group termination cannot be confirmed', async () => {
    const h = createTestHarness({
      workspaceHooks: {
        isProcessGroupAlive: () => true,
      },
    })
    const readyFile = join(h.workspaceRoot, 'ready.txt')

    const pending = h.gateway.execute(h.fx.token, {
      operationId: 'step-unconfirmed-cancel/exec',
      logicalStepId: 'step-unconfirmed-cancel',
      operation: 'workspace.exec',
      input: {
        command: `echo ready > ready.txt; sleep 30`,
        timeoutSeconds: 30,
      },
    })

    await waitForFile(readyFile)
    const cancelOutcome = await h.gateway.cancel(h.fx.token, { operationId: 'step-unconfirmed-cancel/exec' })
    const execOutcome = await pending

    expect(cancelOutcome.cancelled).toBe(false)
    expect(cancelOutcome.indeterminateReason).toBe('shell_cancel_unconfirmed')
    expect(cancelOutcome.receipt.state).toBe('indeterminate')
    expect(cancelOutcome.receipt.shellReceipt?.processesStopped).toBe(false)
    expect(execOutcome.outcome).toBe('indeterminate')
  })

  it('fences a stale attempt in flight when attempt 2 takes over and never blindly repeats attempt 1 write', async () => {
    const h = createTestHarness()
    const readyFile = join(h.workspaceRoot, 'attempt1.ready')
    const writeFile = join(h.workspaceRoot, 'attempt1.writes')

    const attempt1Promise = h.gateway.execute(h.fx.token, {
      operationId: 'step-fence/exec',
      logicalStepId: 'step-fence',
      operation: 'workspace.exec',
      input: { command: `printf 1 >> attempt1.writes; echo go > attempt1.ready; sleep 5` },
    })

    await waitForFile(readyFile)

    // Controller promotes the AgentRun to attempt generation 2 on the same pinned workspace.
    const { nextToken } = h.fx.promoteAttempt(2)

    // Attempt 2 retries the exact same logical operationId: it aborts attempt 1's local handle,
    // fences attempt 1, marks the write indeterminate, and NEVER runs the command a second time.
    const attempt2Outcome = await h.gateway.execute(nextToken, {
      operationId: 'step-fence/exec',
      logicalStepId: 'step-fence',
      operation: 'workspace.exec',
      input: { command: `printf 1 >> attempt1.writes; echo go > attempt1.ready; sleep 5` },
    })
    expect(attempt2Outcome.outcome).toBe('indeterminate')
    if (attempt2Outcome.outcome === 'indeterminate') {
      expect(attempt2Outcome.error.reason).toBe('attempt_lost_while_in_flight')
      expect(attempt2Outcome.receipt.fence.attemptGeneration).toBe(2)
    }

    // Attempt 1's in-flight promise was fenced and cannot commit success.
    await expect(attempt1Promise).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })
    expect(readFileSync(writeFile, 'utf8')).toBe('1')

    // Attempt 1 cannot start any new operation after attempt 2 is active.
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'step-stale-new/read',
        logicalStepId: 'step-stale-new',
        operation: 'workspace.read_file',
        input: { path: 'hello.txt' },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })
  })

  it('rejects committing a write if the AgentRun is cancelled while the command is running', async () => {
    const h = createTestHarness()
    const readyFile = join(h.workspaceRoot, 'cancel-race.ready')

    const pending = h.gateway.execute(h.fx.token, {
      operationId: 'step-cancel-race/exec',
      logicalStepId: 'step-cancel-race',
      operation: 'workspace.exec',
      input: { command: `echo go > cancel-race.ready; sleep 0.2; echo finished` },
    })

    await waitForFile(readyFile)
    ;(h.fx.run.metadata as Record<string, unknown>).deletionTimestamp = '2026-12-13T22:00:00Z'

    await expect(pending).rejects.toMatchObject({ status: 403, code: 'agent_run_cancelled' })
  })

  it('classifies shell timeout, signal kill, and lingering descendant pipes as indeterminate and refuses blind retries', async () => {
    const h = createTestHarness({ pipeDrainGraceMs: 60, cancelGraceMs: 100, killGraceMs: 100 })
    const timeoutMarker = join(h.workspaceRoot, 'timeout.count')

    // 1. Shell timeout -> indeterminate (shell_timed_out)
    const timedOut = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/timeout',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf t >> timeout.count; sleep 5', timeoutSeconds: 1 },
    })
    expect(timedOut.outcome).toBe('indeterminate')
    if (timedOut.outcome === 'indeterminate') {
      expect(timedOut.error.reason).toBe('shell_timed_out')
      expect(timedOut.receipt.shellReceipt?.state).toBe('timed_out')
    }
    const timedOutRetry = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/timeout',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf t >> timeout.count; sleep 5', timeoutSeconds: 1 },
    })
    expect(timedOutRetry.outcome).toBe('indeterminate')
    expect(timedOutRetry.replayed).toBe(true)
    expect(readFileSync(timeoutMarker, 'utf8')).toBe('t')

    // 2. Shell killed by signal (exitCode null, signal SIGKILL) -> indeterminate (shell_signaled)
    const signalMarker = join(h.workspaceRoot, 'signal.count')
    const signaled = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/signal',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf s >> signal.count; kill -9 $$' },
    })
    expect(signaled.outcome).toBe('indeterminate')
    if (signaled.outcome === 'indeterminate') {
      expect(signaled.error.reason).toBe('shell_signaled')
      expect(signaled.receipt.shellReceipt?.signal).toBe('SIGKILL')
    }
    const signaledRetry = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/signal',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf s >> signal.count; kill -9 $$' },
    })
    expect(signaledRetry.outcome).toBe('indeterminate')
    expect(signaledRetry.replayed).toBe(true)
    expect(readFileSync(signalMarker, 'utf8')).toBe('s')

    // 3. Lingering background descendant keeps stdout open after parent exit -> indeterminate (shell_capture_incomplete)
    const pipeMarker = join(h.workspaceRoot, 'pipe.count')
    const incomplete = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/pipe',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf p >> pipe.count; sleep 30 & echo parent-done' },
    })
    expect(incomplete.outcome).toBe('indeterminate')
    if (incomplete.outcome === 'indeterminate') {
      expect(incomplete.error.reason).toBe('shell_capture_incomplete')
      expect(incomplete.receipt.shellReceipt?.captureIncomplete).toBe(true)
      expect(incomplete.receipt.shellReceipt?.processesStopped).toBe(true)
    }
    const incompleteRetry = await h.gateway.execute(h.fx.token, {
      operationId: 'step-indet/pipe',
      logicalStepId: 'step-indet',
      operation: 'workspace.exec',
      input: { command: 'printf p >> pipe.count; sleep 30 & echo parent-done' },
    })
    expect(incompleteRetry.outcome).toBe('indeterminate')
    expect(incompleteRetry.replayed).toBe(true)
    expect(readFileSync(pipeMarker, 'utf8')).toBe('p')
  })

  it('reconciles orphaned in-flight Relay mutations after restart without resending Execute, while safely retrying read-only ops', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const lookupReceipt = randomUUID()
    const relayExecute = vi.fn<RelayBoundaryClient['execute']>()
    const relayLookup = vi.fn<RelayBoundaryClient['getExecution']>(async (lookup) => ({
      lookupReceiptId: lookupReceipt,
      execution: {
        operationId: lookup.operationId,
        outcome: 'succeeded',
        authorizationReceiptId: authReceipt,
        executionReceiptId: execReceipt,
        upstreamStatus: 201,
        resultHashBase64: createHash('sha256').update('{"id":1}').digest('base64'),
        requestHashBase64: lookup.executionRequestHashBase64,
        updatedAtUnixMs: Date.now(),
      },
    }))

    const h = createTestHarness({ relayClient: { execute: relayExecute, getExecution: relayLookup } })
    const fence = {
      workspaceUid: h.fx.workspaceUid,
      attemptGeneration: 1,
      jobUid: h.fx.jobUid,
      podUid: h.fx.podUid,
      restateInvocationId: h.fx.restateInvocationId,
    }

    // Simulate a previous gateway process crashing while a mutating Relay call and a read_file were both in_flight.
    const verified = await h.fx.verifier.verify(h.fx.token)
    const relayPrepared = h.relay.prepare(verified.fence, verified.authority, 'orphaned-relay-1', {
      actionId: 'github.issue.comment',
      arguments: { repository: 'proompteng/lab', issueNumber: 7, body: 'hello' },
    })
    const { computeCanonicalInputDigest } = await import('./contracts')

    await h.receipts.reserve({
      agentRunUid: h.fx.runUid,
      agentRun: h.fx.runName,
      namespace: h.fx.namespace,
      logicalStepId: 'step-orphan-relay',
      operationId: 'orphaned-relay-1',
      operation: 'relay.execute',
      inputDigest: computeCanonicalInputDigest('relay.execute', 'step-orphan-relay', {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 7, body: 'hello' },
      }),
      effectPolicy: relayPrepared.effectPolicy,
      authorityDigest: verified.authority.authorityDigest,
      fence,
    })
    await h.receipts.claim(h.fx.runUid, 'orphaned-relay-1', fence)

    await h.receipts.reserve({
      agentRunUid: h.fx.runUid,
      agentRun: h.fx.runName,
      namespace: h.fx.namespace,
      logicalStepId: 'step-orphan-read',
      operationId: 'orphaned-read-1',
      operation: 'workspace.read_file',
      inputDigest: computeCanonicalInputDigest('workspace.read_file', 'step-orphan-read', { path: 'hello.txt' }),
      effectPolicy: BUILTIN_OPERATION_EFFECT_POLICIES['workspace.read_file'],
      authorityDigest: verified.authority.authorityDigest,
      fence,
    })
    await h.receipts.claim(h.fx.runUid, 'orphaned-read-1', fence)

    // Retry orphaned Relay mutation -> reconciles via GetExecution ONLY, never calls execute().
    const relayOutcome = await h.gateway.execute(h.fx.token, {
      operationId: 'orphaned-relay-1',
      logicalStepId: 'step-orphan-relay',
      operation: 'relay.execute',
      input: {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 7, body: 'hello' },
      },
    })
    expect(relayExecute).not.toHaveBeenCalled()
    expect(relayLookup).toHaveBeenCalledTimes(1)
    expect(relayOutcome.outcome).toBe('indeterminate')
    if (relayOutcome.outcome === 'indeterminate') {
      expect(relayOutcome.error.reason).toBe('relay_succeeded_body_unavailable')
      expect(relayOutcome.receipt.relayReceipt?.lookupReceiptId).toBe(lookupReceipt)
    }

    // Retry orphaned read_only operation -> safely re-executes and succeeds.
    const readOutcome = await h.gateway.execute(h.fx.token, {
      operationId: 'orphaned-read-1',
      logicalStepId: 'step-orphan-read',
      operation: 'workspace.read_file',
      input: { path: 'hello.txt' },
    })
    expect(readOutcome.outcome).toBe('succeeded')
    if (readOutcome.outcome === 'succeeded') {
      expect((readOutcome.result as { content: string }).content).toContain('line1')
    }
  })

  it('marks a write indeterminate if persisting the resumable result body fails after execution', async () => {
    const h = createTestHarness()
    const failingResults = {
      put: vi.fn(async () => {
        throw new AgentRunOperationError(503, 'storage_unavailable', 'S3 write failed')
      }),
      get: h.results.get,
    }
    const gateway = createAgentRunOperationGateway({
      identity: h.fx.verifier,
      receipts: h.receipts,
      results: failingResults,
      workspace: h.workspace,
    })
    const marker = join(h.workspaceRoot, 'store-fail.txt')

    const first = await gateway.execute(h.fx.token, {
      operationId: 'step-store-fail/exec',
      logicalStepId: 'step-store-fail',
      operation: 'workspace.exec',
      input: { command: 'printf 1 >> store-fail.txt && echo ok' },
    })
    expect(first.outcome).toBe('indeterminate')
    if (first.outcome === 'indeterminate') {
      expect(first.error.reason).toBe('result_store_write_failed')
    }

    const retry = await gateway.execute(h.fx.token, {
      operationId: 'step-store-fail/exec',
      logicalStepId: 'step-store-fail',
      operation: 'workspace.exec',
      input: { command: 'printf 1 >> store-fail.txt && echo ok' },
    })
    expect(retry.outcome).toBe('indeterminate')
    expect(retry.replayed).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('1')
  })

  it('recovers orphaned in_flight relay.execute via GetExecutionResult, persists S3 body, and replays without resending Execute', async () => {
    const authReceipt = randomUUID()
    const execReceipt = randomUUID()
    const bodyLookupReceipt = randomUUID()
    const responseBody = Buffer.from(JSON.stringify({ commentId: 17272, ok: true }), 'utf8')
    const responseHash = createHash('sha256').update(responseBody).digest('base64')
    const getExecutionResult = vi.fn(async (req: { operationId: string; resultReference: string }) => ({
      operationId: req.operationId,
      resultReference: req.resultReference,
      resultBytes: responseBody,
      contentType: 'application/json',
      lookupReceiptId: bodyLookupReceipt,
    }))
    const relayExecute = vi.fn()
    const h = createTestHarness({
      allowedRelayActions: ['github.issue.comment'],
      relayClient: {
        execute: relayExecute,
        getExecution: async (req) => ({
          lookupReceiptId: randomUUID(),
          execution: {
            operationId: req.operationId,
            outcome: 'succeeded',
            authorizationReceiptId: authReceipt,
            executionReceiptId: execReceipt,
            upstreamStatus: 201,
            resultHashBase64: responseHash,
            requestHashBase64: req.executionRequestHashBase64,
            updatedAtUnixMs: Date.now(),
            resultReference: 'res_17272',
            resultAvailable: true,
          },
        }),
        getExecutionResult,
      },
    })
    const verified = await h.fx.verifier.verify(h.fx.token)
    const fence = {
      workspaceUid: h.fx.workspaceUid,
      attemptGeneration: h.fx.attemptGeneration,
      podUid: h.fx.podUid,
      jobUid: h.fx.jobUid,
      restateInvocationId: h.fx.restateInvocationId,
    }

    const prepared = h.relay.prepare(verified.fence, verified.authority, 'orphaned-protected-relay', {
      actionId: 'github.issue.comment',
      arguments: { repository: 'proompteng/lab', issueNumber: 17272, body: 'protected check' },
    })

    await h.receipts.reserve({
      agentRunUid: h.fx.runUid,
      agentRun: h.fx.runName,
      namespace: h.fx.namespace,
      logicalStepId: 'step-protected-relay',
      operationId: 'orphaned-protected-relay',
      operation: 'relay.execute',
      inputDigest: computeCanonicalInputDigest('relay.execute', 'step-protected-relay', {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 17272, body: 'protected check' },
      }),
      effectPolicy: prepared.effectPolicy,
      authorityDigest: verified.authority.authorityDigest,
      fence,
    })
    await h.receipts.claim(h.fx.runUid, 'orphaned-protected-relay', fence)

    const recovered = await h.gateway.execute(h.fx.token, {
      operationId: 'orphaned-protected-relay',
      logicalStepId: 'step-protected-relay',
      operation: 'relay.execute',
      input: {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 17272, body: 'protected check' },
      },
    })
    expect(relayExecute).not.toHaveBeenCalled()
    expect(getExecutionResult).toHaveBeenCalledTimes(1)
    expect(recovered.outcome).toBe('succeeded')
    if (recovered.outcome === 'succeeded') {
      expect(recovered.result).toEqual({ commentId: 17272, ok: true })
      expect(recovered.receipt.relayReceipt?.lookupReceiptId).toBe(bodyLookupReceipt)
    }

    // Attempt 3 replays cached S3 body directly without touching Relay again.
    const replayed = await h.gateway.execute(h.fx.token, {
      operationId: 'orphaned-protected-relay',
      logicalStepId: 'step-protected-relay',
      operation: 'relay.execute',
      input: {
        actionId: 'github.issue.comment',
        arguments: { repository: 'proompteng/lab', issueNumber: 17272, body: 'protected check' },
      },
    })
    expect(getExecutionResult).toHaveBeenCalledTimes(1)
    expect(replayed.outcome).toBe('succeeded')
    expect(replayed.replayed).toBe(true)
  })
})

describe('AgentRun operation gateway — workspace isolation, operator proxy denial, steering, S3 store, and HTTP client', () => {
  it('enforces workspace isolation, symlink containment, stripped env, read-only git policy, and blocks operator proxy tools', async () => {
    const h = createTestHarness()
    const outsideDir = makeTempDir('outside-workspace-')
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'top-secret')
    symlinkSync(outsideFile, join(h.workspaceRoot, 'escape-link.txt'))

    // Path traversal and symlink escape are blocked.
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'iso-1',
        logicalStepId: 'iso',
        operation: 'workspace.read_file',
        input: { path: '../escape.txt' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'workspace_error' })

    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'iso-2',
        logicalStepId: 'iso',
        operation: 'workspace.read_file',
        input: { path: 'escape-link.txt' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'workspace_error' })

    // Gateway process secrets are stripped from child shell env.
    const secretKey = 'AGENTS_GATEWAY_TEST_SECRET_DO_NOT_LEAK'
    process.env[secretKey] = 'super-sensitive-operator-secret'
    try {
      const envCheck = await h.gateway.execute(h.fx.token, {
        operationId: 'iso-3',
        logicalStepId: 'iso',
        operation: 'workspace.exec',
        input: { command: `printf "[%s]" "\${${secretKey}:-}"` },
      })
      expect(envCheck.outcome).toBe('succeeded')
      if (envCheck.outcome === 'succeeded') {
        expect((envCheck.result as { stdout: string }).stdout).toBe('[]')
      }
    } finally {
      delete process.env[secretKey]
    }

    // git_read rejects mutating subcommands using agents-shell/cli-policy.
    execFileSync('git', ['init', '-q'], { cwd: h.workspaceRoot })
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'iso-4',
        logicalStepId: 'iso',
        operation: 'workspace.git_read',
        input: { args: ['checkout', '-b', 'bad-branch'] },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid_arguments' })

    // apply_patch rejects Codex patches attempting to escape workspace root.
    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'iso-5',
        logicalStepId: 'iso',
        operation: 'workspace.apply_patch',
        input: {
          patch: '*** Begin Patch\n*** Update File: ../../etc/passwd\n@@\n+evil\n*** End Patch',
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'workspace_error' })

    // Operator tools and unregistered proxy tools are always denied.
    for (const op of ['kubectl', 'kubectl_admin', 'steer_agent_run', 'create_agent_run', 'bmc', 'operator_proxy']) {
      await expect(
        h.gateway.execute(h.fx.token, {
          operationId: `op-deny-${op}`,
          logicalStepId: 'op-deny',
          operation: op,
          input: {},
        }),
      ).rejects.toMatchObject({ status: 403, code: 'operator_proxy_denied' })
    }

    // Read-only workspace authority hides and blocks write operations.
    const ro = createTestHarness({ workspaceAccess: 'read-only' })
    const ops = await ro.gateway.listOperations(ro.fx.token)
    expect(ops.map((entry) => entry.operation)).not.toContain('workspace.exec')
    expect(ops.map((entry) => entry.operation)).not.toContain('workspace.apply_patch')
    await expect(
      ro.gateway.execute(ro.fx.token, {
        operationId: 'ro-write-1',
        logicalStepId: 'ro-write',
        operation: 'workspace.exec',
        input: { command: 'echo nope' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'authority_denied' })
  })

  it('handles runner-scoped steering poll and ack idempotently without exposing operator enqueue', async () => {
    const h = createTestHarness()
    const { createSteeringOperations } = await import('../v1/steering')
    const operatorSteering = createSteeringOperations(h.steeringKube)
    const enqueued = await operatorSteering.enqueue(
      { name: h.fx.runName, namespace: h.fx.namespace },
      { mode: 'steer', message: 'focus on unit tests' },
      'operator@proompteng.ai',
    )
    const directiveId = enqueued.id

    const polled = await h.gateway.execute(h.fx.token, {
      operationId: 'steer-poll-1',
      logicalStepId: 'steer-poll',
      operation: 'steering.poll',
      input: { after: 0 },
    })
    expect(polled.outcome).toBe('succeeded')
    if (polled.outcome !== 'succeeded') throw new Error('expected poll success')
    expect((polled.result as { directives: Array<{ id: string }> }).directives[0]?.id).toBe(directiveId)

    const delivered = await h.gateway.execute(h.fx.token, {
      operationId: 'steer-ack-delivered',
      logicalStepId: 'steer-ack',
      operation: 'steering.ack',
      input: { directiveId, status: 'delivered', note: 'received' },
    })
    expect(delivered.outcome).toBe('succeeded')

    const applied = await h.gateway.execute(h.fx.token, {
      operationId: 'steer-ack-applied',
      logicalStepId: 'steer-ack',
      operation: 'steering.ack',
      input: { directiveId, status: 'applied', note: 'completed' },
    })
    expect(applied.outcome).toBe('succeeded')

    // Replaying steering.ack returns cached verified result without re-patching Kubernetes.
    const patchCallsBefore = h.steeringKube.patch.mock.calls.length
    const replayAck = await h.gateway.execute(h.fx.token, {
      operationId: 'steer-ack-applied',
      logicalStepId: 'steer-ack',
      operation: 'steering.ack',
      input: { directiveId, status: 'applied', note: 'completed' },
    })
    expect(replayAck.outcome).toBe('succeeded')
    expect(replayAck.replayed).toBe(true)
    expect(h.steeringKube.patch.mock.calls.length).toBe(patchCallsBefore)
  })

  it('executes workspace.search, workspace.git_read, and workspace.git_write inside the isolated workspace', async () => {
    const h = createTestHarness()
    execFileSync('git', ['init', '-q'], { cwd: h.workspaceRoot })
    execFileSync('git', ['config', 'user.name', 'Test Runner'], { cwd: h.workspaceRoot })
    execFileSync('git', ['config', 'user.email', 'runner@example.test'], { cwd: h.workspaceRoot })

    const searchRes = await h.gateway.execute(h.fx.token, {
      operationId: 'ws-search-1',
      logicalStepId: 'ws-ops',
      operation: 'workspace.search',
      input: { query: 'line2' },
    })
    expect(searchRes.outcome).toBe('succeeded')
    if (searchRes.outcome === 'succeeded') {
      expect((searchRes.result as { stdout: string }).stdout).toContain('hello.txt:2:line2')
    }

    const gitAdd = await h.gateway.execute(h.fx.token, {
      operationId: 'ws-git-add-1',
      logicalStepId: 'ws-ops',
      operation: 'workspace.git_write',
      input: { args: ['add', 'hello.txt'] },
    })
    expect(gitAdd.outcome).toBe('succeeded')

    const gitStatus = await h.gateway.execute(h.fx.token, {
      operationId: 'ws-git-status-1',
      logicalStepId: 'ws-ops',
      operation: 'workspace.git_read',
      input: { args: ['status', '--short'] },
    })
    expect(gitStatus.outcome).toBe('succeeded')
    if (gitStatus.outcome === 'succeeded') {
      expect((gitStatus.result as { stdout: string }).stdout).toContain('A  hello.txt')
    }
  })

  it('stores and verifies resumable operation bodies in private S3 artifact storage with SHA-256 readback', async () => {
    const objects = new Map<string, Uint8Array>()
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const key = decodeURIComponent(url.pathname)
      if (init?.method === 'PUT') {
        if (init.headers && new Headers(init.headers).get('if-none-match') === '*' && objects.has(key)) {
          return new Response(null, { status: 412 })
        }
        const bytes = new Uint8Array(await new Response(init.body).arrayBuffer())
        objects.set(key, bytes)
        return new Response(null, { status: 200 })
      }
      if (init?.method === 'GET') {
        const stored = objects.get(key)
        if (!stored) return new Response(null, { status: 404 })
        return new Response(Buffer.from(stored), {
          status: 200,
          headers: { 'content-length': String(stored.byteLength) },
        })
      }
      return new Response(null, { status: 405 })
    }) as unknown as typeof fetch

    const store = createS3OperationResultStore({
      kube: {
        get: async (kind, name) =>
          kind === 'secret' && name === 'agents-artifacts'
            ? {
                data: {
                  AWS_ACCESS_KEY_ID: Buffer.from('test-key').toString('base64'),
                  AWS_SECRET_ACCESS_KEY: Buffer.from('test-secret').toString('base64'),
                },
              }
            : null,
      },
      env: {
        AGENTS_ARTIFACTS_ENDPOINT: 'https://s3.internal.example',
        AGENTS_ARTIFACTS_BUCKET: 'agents-private',
        AGENTS_ARTIFACTS_REGION: 'us-east-1',
      },
      fetch: mockFetch,
      now: () => new Date('2026-12-13T22:00:00Z'),
    })

    const scope = {
      namespace: 'agents',
      name: 'durable-run-1',
      uid: '11111111-2222-4333-8444-555555555555',
    }
    const payload = Buffer.from(JSON.stringify({ ok: true, output: 'verified' }), 'utf8')
    const ref = await store.put({
      scope,
      operationId: 'step-s3/op-1',
      contentType: 'application/json',
      body: payload,
    })
    expect(ref.verifiedReadback).toBe(true)
    expect(ref.bytes).toBe(payload.byteLength)

    const readOk = await store.get({ scope, ref })
    expect(readOk.ok).toBe(true)
    if (readOk.ok) {
      expect(Buffer.from(readOk.body).toString('utf8')).toBe(payload.toString('utf8'))
    }

    // Corrupt stored object -> SHA-256 verification catches tampering.
    const [storedKey] = [...objects.keys()]
    objects.set(storedKey!, Buffer.from('x'.repeat(payload.byteLength), 'utf8'))
    const readCorrupt = await store.get({ scope, ref })
    expect(readCorrupt).toEqual({ ok: false, reason: 'digest_mismatch' })

    // Delete stored object -> returns missing.
    objects.delete(storedKey!)
    const readMissing = await store.get({ scope, ref })
    expect(readMissing).toEqual({ ok: false, reason: 'missing' })
  })

  it('serves hardened internal HTTP endpoints and round-trips through the typed HTTP client', async () => {
    const h = createTestHarness()
    const handler = createAgentRunToolsHttpHandler(h.gateway)

    const health = await handler(new Request(`http://gateway.local${AGENT_RUN_TOOLS_HEALTH_PATH}`))
    expect(health.status).toBe(200)
    expect(health.headers.get('cache-control')).toBe('no-store')
    expect(health.headers.get('x-content-type-options')).toBe('nosniff')

    // Rejects browser Origin, missing bearer token, non-JSON content type, and oversized bodies.
    const originDenied = await handler(
      new Request(`http://gateway.local${AGENT_RUN_TOOLS_OPERATIONS_PATH}`, {
        headers: { origin: 'https://evil.example', authorization: `Bearer ${h.fx.token}` },
      }),
    )
    expect(originDenied.status).toBe(403)

    const unauth = await handler(new Request(`http://gateway.local${AGENT_RUN_TOOLS_OPERATIONS_PATH}`))
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('Bearer realm=')

    const badContentType = await handler(
      new Request(`http://gateway.local${AGENT_RUN_TOOLS_EXECUTE_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${h.fx.token}`, 'content-type': 'text/plain' },
        body: '{}',
      }),
    )
    expect(badContentType.status).toBe(415)

    const smallHandler = createAgentRunToolsHttpHandler(h.gateway, { maxRequestBytes: 32 })
    const tooLarge = await smallHandler(
      new Request(`http://gateway.local${AGENT_RUN_TOOLS_EXECUTE_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${h.fx.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ padding: 'x'.repeat(200) }),
      }),
    )
    expect(tooLarge.status).toBe(413)

    // Full typed client round-trip against the HTTP handler.
    const client = createAgentRunToolsHttpClient({
      baseUrl: 'http://gateway.local',
      getToken: () => h.fx.token,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch,
    })

    const ops = await client.listOperations()
    expect(ops.map((entry) => entry.operation)).toContain('workspace.exec')
    expect(ops.map((entry) => entry.operation)).toContain('relay.execute')

    const executed = await client.execute({
      operationId: 'http-step/relay',
      logicalStepId: 'http-step',
      operation: 'relay.execute',
      input: {
        actionId: 'k8s.pods.logs',
        arguments: { namespace: 'agents', pod: 'worker-1' },
      },
    })
    expect(executed.status).toBe(200)
    expect(executed.body.outcome).toBe('succeeded')
    if (executed.body.outcome !== 'succeeded') throw new Error('expected success')

    const receipt = await client.getReceipt({ operationId: 'http-step/relay' })
    expect(receipt.receiptId).toBe(executed.body.receipt.receiptId)
    expect(receipt.relayReceipt?.recordedOutcome).toBe('succeeded')

    const fetched = await client.getResult({ refId: executed.body.resultRef.refId })
    expect(fetched.result).toEqual(executed.body.result)
  })

  it('denies replaying or reading a stored Relay result after the action is revoked from current authority', async () => {
    const h = createTestHarness({ allowedRelayActions: ['k8s.pods.logs'] })
    const first = await h.gateway.execute(h.fx.token, {
      operationId: 'relay-revoke-1',
      logicalStepId: 'relay-revoke',
      operation: 'relay.execute',
      input: {
        actionId: 'k8s.pods.logs',
        arguments: { namespace: 'agents', pod: 'worker-1' },
      },
    })
    expect(first.outcome).toBe('succeeded')
    if (first.outcome !== 'succeeded')
      throw new Error('expected success')

      // Revoke k8s.pods.logs from the live AgentRun authority.
    ;(h.fx.run.metadata as { annotations: Record<string, string> }).annotations[
      'agents.proompteng.ai/relay-allowed-actions'
    ] = '[]'

    await expect(
      h.gateway.execute(h.fx.token, {
        operationId: 'relay-revoke-1',
        logicalStepId: 'relay-revoke',
        operation: 'relay.execute',
        input: {
          actionId: 'k8s.pods.logs',
          arguments: { namespace: 'agents', pod: 'worker-1' },
        },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'authority_denied' })

    await expect(h.gateway.getResult(h.fx.token, { refId: first.resultRef.refId })).rejects.toMatchObject({
      status: 403,
      code: 'authority_denied',
    })
  })

  it('allows attempt 2 to cancel attempt 1 active shell execution and commit confirmed cleanup under attempt 2 fence', async () => {
    const h = createTestHarness()
    const pidFile = join(h.workspaceRoot, 'cross-attempt.pid')

    const attempt1Exec = h.gateway.execute(h.fx.token, {
      operationId: 'cross-attempt/exec',
      logicalStepId: 'cross-attempt',
      operation: 'workspace.exec',
      input: { command: 'sleep 30 & echo $! > cross-attempt.pid; wait', timeoutSeconds: 30 },
    })

    const childPid = Number(await waitForFile(pidFile))
    const { nextToken } = h.fx.promoteAttempt(2)

    // Advance watermark to attempt 2 via a separate read first, then cancel attempt 1's operation.
    const readRes = await h.gateway.execute(nextToken, {
      operationId: 'cross-attempt/read',
      logicalStepId: 'cross-attempt',
      operation: 'workspace.read_file',
      input: { path: 'hello.txt' },
    })
    expect(readRes.outcome).toBe('succeeded')

    const cancelled = await h.gateway.cancel(nextToken, {
      operationId: 'cross-attempt/exec',
      reason: 'superseded by attempt 2',
    })
    await expect(attempt1Exec).rejects.toMatchObject({ status: 409, code: 'stale_attempt' })

    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.receipt.state).toBe('cancelled')
    expect(cancelled.receipt.fence.attemptGeneration).toBe(2)
    expect(cancelled.receipt.shellReceipt?.processesStopped).toBe(true)
    expect(isPidAlive(childPid)).toBe(false)
  })
})
