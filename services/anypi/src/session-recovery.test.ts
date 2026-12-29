import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveConfig } from './config'
import { prepareRepository } from './git'
import type { PiRunResult } from './pi-session'
import { buildAgentPrompt } from './prompt'
import { runAnypi } from './run'
import {
  ANYPI_OPERATION_MARKER_TYPE,
  ANYPI_RECOVERY_CAPABILITIES,
  buildAnypiOperationCorrelationId,
  computeCanonicalInputDigest,
  createAnypiHttpSessionCheckpointStore,
  createInMemorySessionCheckpointStore,
  DurableSessionRecoveryError,
  EMPTY_STEERING_RECOVERY_STATE,
  exportPiSessionState,
  inspectPiNativeSession,
  resolveAnypiRecoveryOptions,
  resolveDurableWriterFenceFromEnv,
  restorePiSessionState,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  type DurableWriterFence,
  type ToolCallIdentity,
} from './session-recovery'
import type { SteeringAck, SteeringDirective, SteeringTransport } from './steering'

const isolatedEnvKeys = [
  'VCS_REPOSITORY',
  'VCS_BASE_BRANCH',
  'VCS_HEAD_BRANCH',
  'VCS_CLONE_BASE_URL',
  'VCS_WEB_BASE_URL',
  'VCS_WRITE_ENABLED',
  'VCS_PULL_REQUESTS_ENABLED',
  'AGENTS_DURABLE_WORKSPACE',
] as const
const savedEnv = Object.fromEntries(isolatedEnvKeys.map((key) => [key, process.env[key]]))

const tempDirs: string[] = []
beforeEach(() => {
  for (const key of isolatedEnvKeys) delete process.env[key]
})
afterEach(async () => {
  for (const key of isolatedEnvKeys) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const makeTempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writePiSessionJsonl = async (filePath: string, entries: Array<Record<string, unknown>>) => {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
}

const makeAnypiEnv = async (dir: string, extra: Record<string, string> = {}) => {
  const workspace = join(dir, 'workspace')
  const worktree = join(workspace, 'lab')
  const runSpecPath = join(workspace, 'run.json')
  await mkdir(worktree, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: worktree })
  const runSpec = {
    agentRun: { name: 'anypi-durable-test', namespace: 'agents' },
    implementation: { summary: 'Durable AnyPi change', text: 'Implement durable AnyPi task' },
  }
  await writeFile(runSpecPath, JSON.stringify(runSpec))
  return {
    workspace,
    worktree,
    runSpec,
    runSpecPath,
    env: {
      ANYPI_WORKSPACE: workspace,
      ANYPI_WORKTREE: worktree,
      ANYPI_ALLOW_NO_VCS: 'true',
      ANYPI_VALIDATION_POLICY: 'override',
      ANYPI_VALIDATION_COMMANDS: 'true',
      ANYPI_API_KEY: 'sk-anypi-secret-must-not-leak-into-checkpoint',
      AGENT_RUN_SPEC: runSpecPath,
      AGENT_RUN_UID: 'anypi-run-1',
      AGENT_RUN_WORKSPACE_UID: 'ws-anypi-1',
      AGENT_RUN_ATTEMPT_GENERATION: '1',
      ...extra,
    } satisfies NodeJS.ProcessEnv,
  }
}

describe('AnyPi native Pi session inspection and credential-free state checkpointing', () => {
  it('inspects native Pi JSONL sessions, detects unresolved tool calls, user-tail starts, corruption, and rejects credential paths', async () => {
    const dir = await makeTempDir('anypi-inspect-')
    const cleanFile = join(dir, 'clean.jsonl')
    await writePiSessionJsonl(cleanFile, [
      { type: 'session', version: 3, id: 'pi-sess-1', timestamp: '2026-12-13T22:00:00Z', cwd: '/workspace/lab' },
      {
        type: 'custom',
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        customType: ANYPI_OPERATION_MARKER_TYPE,
        data: { operationId: 'initial', turnId: 'turn-1', correlationId: 'agentrun:r1:op:initial' },
      },
      {
        type: 'message',
        id: 'e-2',
        parentId: 'e-1',
        timestamp: '2026-12-13T22:00:02Z',
        message: { role: 'user', content: 'do work', timestamp: 1 },
      },
      {
        type: 'message',
        id: 'e-3',
        parentId: 'e-2',
        timestamp: '2026-12-13T22:00:03Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'echo ok' } }],
          stopReason: 'toolUse',
          timestamp: 2,
        },
      },
      {
        type: 'message',
        id: 'e-4',
        parentId: 'e-3',
        timestamp: '2026-12-13T22:00:04Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'ok' }],
          details: { exitCode: 0 },
          isError: false,
          timestamp: 3,
        },
      },
      {
        type: 'message',
        id: 'e-5',
        parentId: 'e-4',
        timestamp: '2026-12-13T22:00:05Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done!' }],
          stopReason: 'stop',
          timestamp: 4,
        },
      },
    ])

    const clean = await inspectPiNativeSession({ sessionFile: cleanFile, expectedSessionId: 'pi-sess-1' })
    expect(clean).toEqual({
      provider: 'anypi',
      available: true,
      conversationId: 'pi-sess-1',
      sessionExists: true,
      threadStatus: 'idle',
      waitingOnApproval: false,
      waitingOnUserInput: false,
      lastTurn: {
        turnId: 'turn-1',
        clientCorrelationId: 'agentrun:r1:op:initial',
        status: 'completed',
        hasAssistantResponse: true,
        toolCalls: [
          { toolCallId: 'tc-1', toolName: 'bash', kind: 'commandExecution', status: 'completed', exitCode: 0 },
        ],
      },
      unresolvedToolCallIds: [],
      observedOperationCorrelationIds: ['agentrun:r1:op:initial'],
    })

    // Unresolved tool call missing its toolResult.
    const unresolvedFile = join(dir, 'unresolved.jsonl')
    await writePiSessionJsonl(unresolvedFile, [
      { type: 'session', version: 3, id: 'pi-sess-2', timestamp: '2026-12-13T22:00:00Z', cwd: '/workspace/lab' },
      {
        type: 'message',
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc-orphan', name: 'write', arguments: { path: 'x.ts' } }],
          stopReason: 'toolUse',
          timestamp: 2,
        },
      },
    ])
    const unresolved = await inspectPiNativeSession({ sessionFile: unresolvedFile })
    expect(unresolved.unresolvedToolCallIds).toEqual(['tc-orphan'])
    expect(unresolved.lastTurn?.status).toBe('in_progress')

    // Interrupted right after user message persisted.
    const userTailFile = join(dir, 'user-tail.jsonl')
    await writePiSessionJsonl(userTailFile, [
      { type: 'session', version: 3, id: 'pi-sess-3', timestamp: '2026-12-13T22:00:00Z', cwd: '/workspace/lab' },
      {
        type: 'message',
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        message: { role: 'user', content: 'ambiguous start', timestamp: 1 },
      },
    ])
    const userTail = await inspectPiNativeSession({ sessionFile: userTailFile })
    expect(userTail.lastTurn?.status).toBe('in_progress')

    // Interrupted right after operation marker written on turn 2 before any turn-2 messages:
    // must report unknown status (never falsely reconcile turn 1's completed assistant response).
    const markerCrashFile = join(dir, 'marker-crash.jsonl')
    await writePiSessionJsonl(markerCrashFile, [
      { type: 'session', version: 3, id: 'pi-sess-marker', timestamp: '2026-12-13T22:00:00Z', cwd: '/workspace/lab' },
      {
        type: 'custom',
        id: 'm-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        customType: ANYPI_OPERATION_MARKER_TYPE,
        data: { operationId: 'op-1', turnId: 'turn-1', correlationId: 'agentrun:r1:op:op-1' },
      },
      {
        type: 'message',
        id: 'm-2',
        parentId: 'm-1',
        timestamp: '2026-12-13T22:00:02Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Turn 1 done' }],
          stopReason: 'stop',
          timestamp: 1,
        },
      },
      {
        type: 'custom',
        id: 'm-3',
        parentId: 'm-2',
        timestamp: '2026-12-13T22:00:03Z',
        customType: ANYPI_OPERATION_MARKER_TYPE,
        data: { operationId: 'op-2', turnId: 'turn-2', correlationId: 'agentrun:r1:op:op-2' },
      },
    ])
    const markerCrash = await inspectPiNativeSession({ sessionFile: markerCrashFile })
    expect(markerCrash.lastTurn?.clientCorrelationId).toBe('agentrun:r1:op:op-2')
    expect(markerCrash.lastTurn?.status).toBe('unknown')
    expect(markerCrash.lastTurn?.hasAssistantResponse).toBe(false)
    expect(markerCrash.observedOperationCorrelationIds).toEqual([])

    // Corrupted trailing JSONL line.
    const corruptFile = join(dir, 'corrupt.jsonl')
    await writeFile(corruptFile, '{"type":"session","id":"pi-bad"}\n{"broken":\n', 'utf8')
    const corrupt = await inspectPiNativeSession({ sessionFile: corruptFile })
    expect(corrupt.corrupted).toBe(true)
    expect(corrupt.corruptionReason).toBe('malformed_pi_session_jsonl')

    // Reject credential files & symlinks.
    const authFile = join(dir, 'auth.json')
    const modelsFile = join(dir, 'models.json')
    await writeFile(authFile, '{}')
    await writeFile(modelsFile, '{}')
    await expect(inspectPiNativeSession({ sessionFile: authFile })).rejects.toMatchObject({
      code: 'unsafe_checkpoint_payload',
    })
    await expect(inspectPiNativeSession({ sessionFile: modelsFile })).rejects.toMatchObject({
      code: 'unsafe_checkpoint_payload',
    })
    const symFile = join(dir, 'link.jsonl')
    await symlink(cleanFile, symFile)
    const sym = await inspectPiNativeSession({ sessionFile: symFile })
    expect(sym.corrupted).toBe(true)
    expect(sym.corruptionReason).toBe('symlink_or_non_regular_session_file')
  })

  it('checkpoints and restores Pi session JSONL separately from credentials and rejects missing or tampered state blobs', async () => {
    const dir = await makeTempDir('anypi-state-blob-')
    const sessionFile = join(dir, 'pi-sess-blob.jsonl')
    await writePiSessionJsonl(sessionFile, [
      { type: 'session', version: 3, id: 'pi-sess-blob', timestamp: '2026-12-13T22:00:00Z', cwd: '/workspace/lab' },
      {
        type: 'message',
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'saved' }], stopReason: 'stop', timestamp: 1 },
      },
    ])
    const store = createInMemorySessionCheckpointStore()
    const fence: DurableWriterFence = { agentRunUid: 'anypi-blob-1', workspaceUid: 'ws-1', attemptGeneration: 1 }
    const ref = await exportPiSessionState({
      sessionFile,
      conversationId: 'pi-sess-blob',
      fence,
      operationId: 'initial',
      checkpointStore: store,
    })
    expect(ref).toBeDefined()

    const restoredPath = await restorePiSessionState({
      sessionDir: join(dir, 'restored-sessions'),
      conversationId: 'pi-sess-blob',
      fence: { ...fence, attemptGeneration: 2 },
      stateRef: ref!,
      checkpointStore: store,
    })
    expect(await readFile(restoredPath, 'utf8')).toBe(await readFile(sessionFile, 'utf8'))

    store.corruptBlobForTest(ref!.ref, new TextEncoder().encode('tampered'))
    await expect(
      restorePiSessionState({
        sessionDir: join(dir, 'restored-sessions'),
        conversationId: 'pi-sess-blob',
        fence: { ...fence, attemptGeneration: 2 },
        stateRef: ref!,
        checkpointStore: store,
      }),
    ).rejects.toMatchObject({ code: 'state_digest_mismatch' })

    store.deleteBlobForTest(ref!.ref)
    await expect(
      restorePiSessionState({
        sessionDir: join(dir, 'restored-sessions'),
        conversationId: 'pi-sess-blob',
        fence: { ...fence, attemptGeneration: 2 },
        stateRef: ref!,
        checkpointStore: store,
      }),
    ).rejects.toMatchObject({ code: 'missing_state_body' })
  })
})

describe('AnyPi durable runAnypi recovery and failure modes', () => {
  it('checkpoints journal-safe state, reuses verified completed results on retry, and refuses missing result body or digest conflict', async () => {
    const dir = await makeTempDir('anypi-run-recovery-')
    const { workspace, env } = await makeAnypiEnv(dir)
    const store = createInMemorySessionCheckpointStore()
    const piSessionFile = join(workspace, '.anypi', 'sessions', 'sess-1.jsonl')
    const runPiAgentMock = vi.fn(async (_config, _prompt, _log, options): Promise<PiRunResult> => {
      await writePiSessionJsonl(piSessionFile, [
        { type: 'session', version: 3, id: 'pi-run-sess-1', timestamp: '2026-12-13T22:00:00Z', cwd: _config.worktree },
        ...(options?.operationMarker
          ? [
              {
                type: 'custom',
                id: 'm-1',
                parentId: null,
                timestamp: '2026-12-13T22:00:01Z',
                customType: ANYPI_OPERATION_MARKER_TYPE,
                data: options.operationMarker,
              },
            ]
          : []),
        {
          type: 'message',
          id: 'e-1',
          parentId: 'm-1',
          timestamp: '2026-12-13T22:00:02Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'AnyPi finished cleanly' }],
            stopReason: 'stop',
            timestamp: 1,
          },
        },
      ])
      await options?.onSessionReady?.({ sessionId: 'pi-run-sess-1', sessionFile: piSessionFile })
      options?.onTurnStart?.()
      return {
        text: 'AnyPi finished cleanly',
        tools: ['read', 'edit'],
        sessionId: 'pi-run-sess-1',
        sessionFile: piSessionFile,
        toolCalls: [{ toolCallId: 'tc-edit-1', toolName: 'edit', kind: 'fileChange', status: 'completed' }],
      }
    })

    const sharedOverrides = {
      runPiAgent: runPiAgentMock,
      prepareRepository: vi.fn(async () => {}),
      waitForModelEndpoint: vi.fn(async () => {}),
      verifyRequiredRuntimeTools: vi.fn(async () => []),
    }

    const status1 = await runAnypi(env, {
      ...sharedOverrides,
      recovery: {
        checkpointStore: store,
        fence: { agentRunUid: 'anypi-run-1', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
        operationId: 'initial',
      },
    })
    expect(status1.status).toBe('succeeded')
    expect(runPiAgentMock).toHaveBeenCalledTimes(1)

    const checkpoint = store.snapshots.get('anypi-run-1')!.checkpoint
    expect(checkpoint.status).toBe('completed')
    expect(checkpoint.conversationId).toBe('pi-run-sess-1')
    expect(checkpoint.stateRef).toBeDefined()
    expect(checkpoint.resultRef).toBeDefined()
    expect(JSON.stringify(checkpoint)).not.toContain('AnyPi finished cleanly')
    expect(JSON.stringify(checkpoint)).not.toContain('sk-anypi-secret')

    // Retry with same logical operationId reuses verified result without calling runPiAgent again.
    const status2 = await runAnypi(
      { ...env, AGENT_RUN_ATTEMPT_GENERATION: '2' },
      {
        ...sharedOverrides,
        recovery: {
          checkpointStore: store,
          fence: { agentRunUid: 'anypi-run-1', workspaceUid: 'ws-anypi-1', attemptGeneration: 2 },
          operationId: 'initial',
        },
      },
    )
    expect(status2.status).toBe('succeeded')
    expect(runPiAgentMock).toHaveBeenCalledTimes(1)

    // Conflicting prompt under the same logical operationId -> input_digest_conflict.
    const modifiedRunSpecPath = join(workspace, 'run-modified.json')
    await writeFile(
      modifiedRunSpecPath,
      JSON.stringify({
        agentRun: { name: 'anypi-durable-test', namespace: 'agents' },
        implementation: { summary: 'Durable AnyPi change', text: 'Changed task text under same operationId' },
      }),
    )
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_SPEC: modifiedRunSpecPath, AGENT_RUN_ATTEMPT_GENERATION: '3' },
        {
          ...sharedOverrides,
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'anypi-run-1', workspaceUid: 'ws-anypi-1', attemptGeneration: 3 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'input_digest_conflict' })

    // Restore completed status before checking missing result body refusal.
    const afterConflict = store.snapshots.get('anypi-run-1')!
    await store.save(
      {
        ...afterConflict.checkpoint,
        fence: { agentRunUid: 'anypi-run-1', workspaceUid: 'ws-anypi-1', attemptGeneration: 4 },
        status: 'completed',
        refusalReason: undefined,
      },
      { expectedRevision: afterConflict.revision },
    )

    // Delete result body -> missing_result_body refusal (a receipt alone cannot restore a missing body!).
    store.deleteBlobForTest(checkpoint.resultRef!.ref)
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_ATTEMPT_GENERATION: '4' },
        {
          ...sharedOverrides,
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'anypi-run-1', workspaceUid: 'ws-anypi-1', attemptGeneration: 4 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'missing_result_body' })
    expect(runPiAgentMock).toHaveBeenCalledTimes(1)
  })

  it('reconciles correlation-proven completed AnyPi turn without replay and refuses ambiguous starts, pending approvals, stale writers, and steering hazards', async () => {
    const dir = await makeTempDir('anypi-run-reconcile-')
    const { workspace, worktree, runSpec, env } = await makeAnypiEnv(dir)
    const runPiAgentMock = vi.fn()
    const sharedOverrides = {
      runPiAgent: runPiAgentMock,
      prepareRepository: vi.fn(async () => {}),
      waitForModelEndpoint: vi.fn(async () => {}),
      verifyRequiredRuntimeTools: vi.fn(async () => []),
    }

    const config = resolveConfig(env)
    const prompt = buildAgentPrompt(runSpec, worktree)
    const inputDigest = computeCanonicalInputDigest({
      provider: config.provider,
      adapter: 'anypi',
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      worktree: config.worktree,
      operationId: 'initial',
      prompt,
    })
    const correlationId = buildAnypiOperationCorrelationId('anypi-reconcile', 'initial')
    const sessionFile = join(workspace, '.anypi', 'sessions', 'reconcile.jsonl')
    await writePiSessionJsonl(sessionFile, [
      { type: 'session', version: 3, id: 'pi-reconciled', timestamp: '2026-12-13T22:00:00Z', cwd: worktree },
      {
        type: 'custom',
        id: 'm-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:01Z',
        customType: ANYPI_OPERATION_MARKER_TYPE,
        data: { operationId: 'initial', inputDigest, turnId: 'turn-1', correlationId },
      },
      {
        type: 'message',
        id: 'e-1',
        parentId: 'm-1',
        timestamp: '2026-12-13T22:00:02Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reconciled Pi output' }],
          stopReason: 'stop',
          timestamp: 1,
        },
      },
    ])

    const store = createInMemorySessionCheckpointStore()
    const stateRef = await exportPiSessionState({
      sessionFile,
      conversationId: 'pi-reconciled',
      fence: { agentRunUid: 'anypi-reconcile', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      operationId: 'initial',
      checkpointStore: store,
    })
    await store.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'anypi',
      fence: { agentRunUid: 'anypi-reconcile', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      conversationId: 'pi-reconciled',
      stateRef,
      status: 'running',
      currentOperation: { agentRunUid: 'anypi-reconcile', operationId: 'initial', inputDigest },
      turns: [
        {
          operationId: 'initial',
          inputDigest,
          turnId: 'turn-1',
          turnSequence: 1,
          status: 'in_progress',
          clientCorrelationId: correlationId,
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: ANYPI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })

    // Remove local file so attempt 2 must restore from stateRef, verify digest, inspect, and reconcile WITHOUT replay.
    await rm(sessionFile, { force: true })
    const reconciledStatus = await runAnypi(
      { ...env, AGENT_RUN_UID: 'anypi-reconcile', AGENT_RUN_ATTEMPT_GENERATION: '2' },
      {
        ...sharedOverrides,
        recovery: {
          checkpointStore: store,
          fence: { agentRunUid: 'anypi-reconcile', workspaceUid: 'ws-anypi-1', attemptGeneration: 2 },
          operationId: 'initial',
        },
      },
    )
    expect(reconciledStatus.status).toBe('succeeded')
    expect(runPiAgentMock).not.toHaveBeenCalled()

    // Ambiguous start without a matching completed correlation marker must refuse (no prompt replay!).
    const ambigSessionFile = join(workspace, '.anypi', 'sessions', 'ambig.jsonl')
    await writePiSessionJsonl(ambigSessionFile, [
      { type: 'session', version: 3, id: 'pi-ambig', timestamp: '2026-12-13T22:00:00Z', cwd: worktree },
      {
        type: 'message',
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-13T22:00:02Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'earlier turn' }],
          stopReason: 'stop',
          timestamp: 1,
        },
      },
    ])
    const ambigStore = createInMemorySessionCheckpointStore()
    const ambigStateRef = await exportPiSessionState({
      sessionFile: ambigSessionFile,
      conversationId: 'pi-ambig',
      fence: { agentRunUid: 'anypi-ambig', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      operationId: 'initial',
      checkpointStore: ambigStore,
    })
    await ambigStore.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'anypi',
      fence: { agentRunUid: 'anypi-ambig', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      conversationId: 'pi-ambig',
      stateRef: ambigStateRef,
      status: 'starting',
      currentOperation: { agentRunUid: 'anypi-ambig', operationId: 'initial', inputDigest },
      turns: [
        {
          operationId: 'initial',
          inputDigest,
          turnId: 'turn-1',
          turnSequence: 1,
          status: 'starting',
          clientCorrelationId: buildAnypiOperationCorrelationId('anypi-ambig', 'initial'),
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: ANYPI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_UID: 'anypi-ambig', AGENT_RUN_ATTEMPT_GENERATION: '2' },
        {
          ...sharedOverrides,
          recovery: {
            checkpointStore: ambigStore,
            fence: { agentRunUid: 'anypi-ambig', workspaceUid: 'ws-anypi-1', attemptGeneration: 2 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ambiguous_turn_start' })

    // Stale writer (attemptGeneration 1 < 2) must fail closed.
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_UID: 'anypi-reconcile', AGENT_RUN_ATTEMPT_GENERATION: '1' },
        {
          ...sharedOverrides,
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'anypi-reconcile', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_fence' })

    // Pending approval in checkpoint refuses safely without invoking Pi.
    const approvalStore = createInMemorySessionCheckpointStore()
    await approvalStore.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'anypi',
      fence: { agentRunUid: 'anypi-appr', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      conversationId: 'pi-reconciled',
      status: 'waiting_for_approval',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [
        {
          approvalId: 'appr-pi-1',
          kind: 'command',
          processGeneration: 1,
          status: 'pending',
          recordedAt: '2026-12-13T22:00:00Z',
        },
      ],
      capabilities: ANYPI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_UID: 'anypi-appr', AGENT_RUN_ATTEMPT_GENERATION: '2' },
        {
          ...sharedOverrides,
          recovery: {
            checkpointStore: approvalStore,
            fence: { agentRunUid: 'anypi-appr', workspaceUid: 'ws-anypi-1', attemptGeneration: 2 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'pending_approval_requires_reconciliation' })

    // Hydrated pause gate holds replacement until resume arrives, and unconfirmed steering delivery refuses safely.
    const steerStore = createInMemorySessionCheckpointStore()
    await steerStore.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'anypi',
      fence: { agentRunUid: 'anypi-steer', workspaceUid: 'ws-anypi-1', attemptGeneration: 1 },
      status: 'idle',
      turns: [],
      steering: {
        checkpointAfterSeq: 2,
        gateSeq: 2,
        paused: true,
        unconfirmedDeliveredIds: ['00000000-0000-4000-8000-000000000099'],
        appliedDirectiveIds: [],
      },
      pendingApprovals: [],
      capabilities: ANYPI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    let polls = 0
    const resumeDirective: SteeringDirective = {
      id: '00000000-0000-4000-8000-000000000100',
      seq: 3,
      mode: 'resume',
      sender: 'ops',
      createdAt: '2026-12-13T22:01:00Z',
      status: 'queued',
    }
    const transport: SteeringTransport = {
      list: async () => {
        polls += 1
        return polls >= 2 ? [resumeDirective] : []
      },
      ack: async (_id, ack: SteeringAck) => ({ ...resumeDirective, status: ack.status }),
    }
    await expect(
      runAnypi(
        { ...env, AGENT_RUN_UID: 'anypi-steer', AGENT_RUN_ATTEMPT_GENERATION: '2' },
        {
          ...sharedOverrides,
          steeringTransport: transport,
          steeringPollIntervalMs: 5,
          recovery: {
            checkpointStore: steerStore,
            fence: { agentRunUid: 'anypi-steer', workspaceUid: 'ws-anypi-1', attemptGeneration: 2 },
            operationId: 'initial',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unconfirmed_steering_delivery' })
    expect(polls).toBeGreaterThanOrEqual(2)
    expect(runPiAgentMock).not.toHaveBeenCalled()
  })

  it('preserves an existing durable worktree checkout in prepareRepository when AGENTS_DURABLE_WORKSPACE matches', async () => {
    const dir = await makeTempDir('anypi-durable-git-')
    const worktree = join(dir, 'lab')
    await mkdir(worktree, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: worktree })
    await writeFile(join(worktree, 'unlanded.txt'), 'keep me across replacement\n', 'utf8')

    const config = resolveConfig({
      ANYPI_WORKSPACE: dir,
      ANYPI_WORKTREE: worktree,
      AGENTS_DURABLE_WORKSPACE: worktree,
    })
    const logs: string[] = []
    await prepareRepository(
      config,
      {
        repository: 'proompteng/lab',
        baseBranch: 'main',
        headBranch: 'codex/test',
        cloneUrl: 'https://github.com/proompteng/lab.git',
        webUrl: 'https://github.com/proompteng/lab',
        worktree,
        env: {},
        writeEnabled: true,
        pullRequestsEnabled: false,
      },
      async (msg) => {
        logs.push(msg)
      },
    )
    expect(await readFile(join(worktree, 'unlanded.txt'), 'utf8')).toBe('keep me across replacement\n')
    expect(logs.some((line) => line.includes('reusing durable worktree checkout'))).toBe(true)
  })

  it('parses AGENTS_DURABLE_ATTEMPT_GENERATION and maps fenced HTTP checkpoint responses cleanly', async () => {
    const dir = await makeTempDir('anypi-http-cp-')
    const tokenPath = join(dir, 'token')
    await writeFile(tokenPath, 'anypi-pod-jwt')

    expect(
      resolveDurableWriterFenceFromEnv({
        AGENT_RUN_UID: 'anypi-uid-1',
        AGENTS_DURABLE_WORKSPACE_UID: 'pvc-uid-1',
        AGENTS_DURABLE_ATTEMPT_GENERATION: '4',
      }),
    ).toEqual({
      agentRunUid: 'anypi-uid-1',
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 4,
    })

    // Non-durable run does not enable HTTP recovery options.
    expect(resolveAnypiRecoveryOptions({ AGENT_RUN_UID: 'anypi-uid-1' })).toBeUndefined()

    const env = {
      AGENTS_STEERING_RUNNER_URL: 'http://agents-runner-steering.agents.svc.cluster.local:8091',
      AGENTS_STEERING_TOKEN_PATH: tokenPath,
      AGENT_RUN_NAME: 'anypi-dur',
      AGENT_RUN_NAMESPACE: 'agents',
      AGENT_RUN_UID: 'anypi-uid-1',
      AGENTS_DURABLE_WORKSPACE_UID: 'pvc-uid-1',
      AGENTS_DURABLE_ATTEMPT_GENERATION: '2',
      AGENTS_DURABLE_OPERATION_ID: 'run:anypi-uid-1:execute',
    }
    const opts = resolveAnypiRecoveryOptions(env)
    expect(opts?.fence).toEqual({ agentRunUid: 'anypi-uid-1', workspaceUid: 'pvc-uid-1', attemptGeneration: 2 })
    expect(opts?.operationId).toBe('run:anypi-uid-1:execute')

    const seenHeaders: Record<string, string>[] = []
    const httpStore = createAnypiHttpSessionCheckpointStore(env, {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        seenHeaders.push({
          auth: headers.get('authorization') ?? '',
          uid: headers.get('x-agent-run-uid') ?? '',
          ws: headers.get('x-agent-run-workspace-uid') ?? '',
          gen: headers.get('x-agent-run-attempt-generation') ?? '',
        })
        if (init?.method === 'PUT') {
          return Response.json({ error: 'stale_writer_fence', message: 'Stale attempt 2' }, { status: 409 })
        }
        return Response.json({ ok: true, revision: null, checkpoint: null }, { status: 200 })
      }) as typeof fetch,
    })!

    const loaded = await httpStore.load({ agentRunUid: 'anypi-uid-1', workspaceUid: 'pvc-uid-1', attemptGeneration: 2 })
    expect(loaded).toBeNull()
    expect(seenHeaders[0]).toEqual({
      auth: 'Bearer anypi-pod-jwt',
      uid: 'anypi-uid-1',
      ws: 'pvc-uid-1',
      gen: '2',
    })

    const err = await httpStore
      .save({
        schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
        provider: 'anypi',
        fence: { agentRunUid: 'anypi-uid-1', workspaceUid: 'pvc-uid-1', attemptGeneration: 2 },
        status: 'idle',
        turns: [],
        steering: EMPTY_STEERING_RECOVERY_STATE,
        pendingApprovals: [],
        capabilities: ANYPI_RECOVERY_CAPABILITIES,
        updatedAt: '2026-12-14T00:00:00Z',
      })
      .catch((error: unknown) => error)
    expect(err).toBeInstanceOf(DurableSessionRecoveryError)
    expect((err as DurableSessionRecoveryError).code).toBe('stale_writer_fence')
  })

  it('fails closed to needs_reconciliation and seals steering when a turn finishes with unresolved tool calls', async () => {
    const dir = await makeTempDir('anypi-unresolved-tools-')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const { env } = await makeAnypiEnv(dir, {
      ANYPI_STATUS_PATH: statusPath,
      ANYPI_LOG_PATH: logPath,
      AGENT_RUN_UID: 'anypi-unres-uid',
      AGENT_RUN_WORKSPACE_UID: 'ws-unres',
      AGENT_RUN_ATTEMPT_GENERATION: '1',
    })

    const store = createInMemorySessionCheckpointStore()
    const fence = { agentRunUid: 'anypi-unres-uid', workspaceUid: 'ws-unres', attemptGeneration: 1 }
    const acks: Array<{ id: string; status: string }> = []
    const dirQueued: SteeringDirective = {
      id: '00000000-0000-4000-8000-000000000222',
      seq: 1,
      mode: 'steer',
      message: 'follow up after crash',
      sender: 'ops',
      createdAt: '2026-12-14T00:00:00Z',
      status: 'queued',
    }
    let turnFinished = false
    const err = await runAnypi(env, {
      prepareRepository: async () => undefined,
      waitForModelEndpoint: async () => undefined,
      verifyRequiredRuntimeTools: async () => [],
      steeringPollIntervalMs: 5,
      steeringTransport: {
        list: async () => (turnFinished ? [dirQueued] : []),
        ack: async (id, ack) => {
          acks.push({ id, status: ack.status })
          return { ...dirQueued, status: ack.status }
        },
      },
      recovery: {
        checkpointStore: store,
        fence,
        operationId: 'initial',
      },
      runPiAgent: async (_cfg, _prompt, _log, opts) => {
        opts?.onTurnStart?.()
        await opts?.onSessionReady?.({ sessionId: 'sess-unres-1' })
        const unfinished: ToolCallIdentity = {
          toolCallId: 'tool-exec-1',
          toolName: 'bash',
          kind: 'commandExecution',
          status: 'in_progress',
        }
        opts?.onToolEvent?.(unfinished)
        turnFinished = true
        return {
          text: 'started side effect',
          tools: ['bash'],
          sessionId: 'sess-unres-1',
          interrupted: true,
          toolCalls: [unfinished],
        }
      },
    }).catch((error: unknown) => error)

    expect(err).toBeInstanceOf(DurableSessionRecoveryError)
    expect((err as DurableSessionRecoveryError).code).toBe('unresolved_tool_calls')
    const loaded = await store.load(fence)
    expect(loaded?.checkpoint).toMatchObject({
      status: 'needs_reconciliation',
      refusalReason: 'unresolved_tool_calls',
    })
    expect(acks).toEqual([])
    const finalStatus = JSON.parse(await readFile(statusPath, 'utf8')) as { reconciliationReason?: string }
    expect(finalStatus.reconciliationReason).toBe('unresolved_tool_calls')
  })
})
