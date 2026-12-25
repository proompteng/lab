import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CodexAppServerOptions, CodexThreadRecoveryState, StreamDelta, Turn } from '@proompteng/codex'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunSteeringDirective, SteeringAck } from '../steering/schema'
import { runAgyCliAdapter } from './agy-cli'
import {
  exportAgyNativeSessionState,
  inspectAgyNativeSession,
  readAgyObservedOrchestratorModels,
  resolveAgyCliHome,
  restoreAgyNativeSessionState,
} from './agy-session-recovery'
import { runCodexAppServerAdapter, type CodexAppServerRunnerClient } from './codex-app-server'
import { buildCodexClientCorrelationId } from './codex-session-recovery'
import {
  AGY_CLI_RECOVERY_CAPABILITIES,
  assertJournalSafeCheckpoint,
  CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
  computeCanonicalInputDigest,
  createInMemorySessionCheckpointStore,
  DurableSessionRecoveryError,
  EMPTY_STEERING_RECOVERY_STATE,
  evaluateSessionRecovery,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  type DurableWriterFence,
  type SessionCheckpoint,
} from './session-recovery'
import type { SteeringTransport } from './steering'

const SQLITE_HEADER = Buffer.concat([Buffer.from('SQLite format 3\0', 'utf8'), Buffer.alloc(64)])

const isolatedEnvKeys = [
  'AGENT_RUN_NAME',
  'AGENT_RUN_NAMESPACE',
  'AGENT_RUN_UID',
  'AGENT_RUN_POD_NAME',
  'AGENT_RUN_WORKSPACE_UID',
  'AGENT_RUN_ATTEMPT_GENERATION',
  'AGENTS_DURABLE_WORKSPACE',
  'AGENTS_DURABLE_WORKSPACE_UID',
  'AGENTS_STEERING_RUNNER_URL',
  'AGENTS_STEERING_TOKEN_PATH',
  'CODEX_SYSTEM_PROMPT_PATH',
  'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
  'CODEX_SYSTEM_PROMPT_REQUIRED',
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

const makeAgyFixture = async (
  dir: string,
  scriptBody: string,
): Promise<{ binaryPath: string; runPath: string; resultPath: string; statusPath: string; logPath: string }> => {
  const binaryPath = join(dir, 'fake-agy')
  const runPath = join(dir, 'run.json')
  const resultPath = join(dir, 'result.json')
  const statusPath = join(dir, 'status.json')
  const logPath = join(dir, 'runner.log')
  await writeFile(runPath, JSON.stringify({ implementation: { text: 'Initial AGY task' } }))
  await writeFile(binaryPath, `#!/usr/bin/env bun\n${scriptBody}\n`, { mode: 0o700 })
  await chmod(binaryPath, 0o700)
  return { binaryPath, runPath, resultPath, statusPath, logPath }
}

const seedAgyNativeState = async (
  homeDir: string,
  conversationId: string,
  transcriptLines: Array<Record<string, unknown>>,
) => {
  const cliHome = resolveAgyCliHome(homeDir)
  const convDir = join(cliHome, 'conversations')
  const logsDir = join(cliHome, 'brain', conversationId, '.system_generated', 'logs')
  await mkdir(convDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })
  await writeFile(join(convDir, `${conversationId}.db`), SQLITE_HEADER)
  await writeFile(
    join(logsDir, 'transcript.jsonl'),
    `${transcriptLines.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  )
}

const seedAgySubscriptionToken = async (homeDir: string, token = 'ultra-oauth-refresh-secret') => {
  const cliHome = resolveAgyCliHome(homeDir)
  await mkdir(cliHome, { recursive: true })
  const tokenPath = join(cliHome, 'antigravity-oauth-token')
  await writeFile(tokenPath, JSON.stringify({ token: { refresh_token: token } }), { mode: 0o600 })
  return tokenPath
}

describe('provider-neutral session recovery contract', () => {
  it('computes key-order-invariant canonical input digests and enforces journal safety', () => {
    const d1 = computeCanonicalInputDigest({ b: 2, a: { y: true, x: 'ok' } })
    const d2 = computeCanonicalInputDigest({ a: { x: 'ok', y: true }, b: 2 })
    const d3 = computeCanonicalInputDigest({ a: { x: 'changed', y: true }, b: 2 })
    expect(d1).toBe(d2)
    expect(d1).not.toBe(d3)

    const validCheckpoint: SessionCheckpoint = {
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: { agentRunUid: 'run-1', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'conv-1',
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    }
    expect(() => assertJournalSafeCheckpoint(validCheckpoint)).not.toThrow()

    expect(() =>
      assertJournalSafeCheckpoint({
        ...validCheckpoint,
        stateRef: {
          ref: '/var/run/agy-ultra-session/antigravity-oauth-token',
          sha256: d1,
          bytes: 12,
        },
      }),
    ).toThrow(DurableSessionRecoveryError)

    expect(() =>
      assertJournalSafeCheckpoint({
        ...validCheckpoint,
        ...({ prompt: 'secret prompt text must never enter Restate journal' } as Record<string, unknown>),
      } as SessionCheckpoint),
    ).toThrow(DurableSessionRecoveryError)

    expect(() =>
      assertJournalSafeCheckpoint({
        ...validCheckpoint,
        conversationId: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      }),
    ).toThrow(DurableSessionRecoveryError)
  })

  it('enforces writer fencing by agentRunUid, workspaceUid, monotonic attemptGeneration, and revision CAS', async () => {
    const store = createInMemorySessionCheckpointStore()
    const fenceGen2: DurableWriterFence = { agentRunUid: 'run-fence', workspaceUid: 'ws-a', attemptGeneration: 2 }
    const base: SessionCheckpoint = {
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: fenceGen2,
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    }

    const saved = await store.save(base, { expectedRevision: null })
    await expect(
      store.load({ agentRunUid: 'run-fence', workspaceUid: 'ws-a', attemptGeneration: 1 }),
    ).rejects.toMatchObject({ code: 'stale_writer_fence' })
    await expect(
      store.load({ agentRunUid: 'run-fence', workspaceUid: 'ws-other', attemptGeneration: 3 }),
    ).rejects.toMatchObject({ code: 'fence_workspace_mismatch' })
    await expect(
      store.save({ ...base, fence: { ...fenceGen2, attemptGeneration: 1 } }, { expectedRevision: saved.revision }),
    ).rejects.toMatchObject({ code: 'stale_writer_fence' })
    await expect(store.save(base, { expectedRevision: 'rev-stale' })).rejects.toMatchObject({
      code: 'checkpoint_conflict',
    })

    // Historical completed operation replay must bind strictly to that turn's resultRef, never a newer operation's resultRef.
    const refOp1 = await store.putResultBlob!({
      fence: fenceGen2,
      operationId: 'op-1',
      body: new TextEncoder().encode(JSON.stringify({ responseText: 'turn 1 result' })),
      contentType: 'application/json',
    })
    const refOp2 = await store.putResultBlob!({
      fence: fenceGen2,
      operationId: 'op-2',
      body: new TextEncoder().encode(JSON.stringify({ responseText: 'turn 2 result' })),
      contentType: 'application/json',
    })
    const op1Digest = computeCanonicalInputDigest({ op: 1 })
    const op2Digest = computeCanonicalInputDigest({ op: 2 })
    const multiTurnCheckpoint: SessionCheckpoint = {
      ...base,
      status: 'completed',
      resultRef: refOp2,
      currentOperation: { agentRunUid: 'run-fence', operationId: 'op-2', inputDigest: op2Digest },
      turns: [
        {
          operationId: 'op-1',
          inputDigest: op1Digest,
          turnSequence: 1,
          status: 'completed',
          resultRef: refOp1,
          toolCalls: [],
        },
        {
          operationId: 'op-2',
          inputDigest: op2Digest,
          turnSequence: 2,
          status: 'completed',
          resultRef: refOp2,
          toolCalls: [],
        },
      ],
    }
    expect(
      evaluateSessionRecovery({
        capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
        fence: fenceGen2,
        operation: { agentRunUid: 'run-fence', operationId: 'op-1', inputDigest: op1Digest },
        checkpoint: multiTurnCheckpoint,
        nativeState: null,
        resultBodyVerified: true,
      }),
    ).toMatchObject({ action: 'reuse_completed_result', resultRef: refOp1 })

    const missingHistRefCheckpoint: SessionCheckpoint = {
      ...multiTurnCheckpoint,
      turns: [
        { operationId: 'op-1', inputDigest: op1Digest, turnSequence: 1, status: 'completed', toolCalls: [] },
        {
          operationId: 'op-2',
          inputDigest: op2Digest,
          turnSequence: 2,
          status: 'completed',
          resultRef: refOp2,
          toolCalls: [],
        },
      ],
    }
    expect(
      evaluateSessionRecovery({
        capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
        fence: fenceGen2,
        operation: { agentRunUid: 'run-fence', operationId: 'op-1', inputDigest: op1Digest },
        checkpoint: missingHistRefCheckpoint,
        nativeState: null,
        resultBodyVerified: true,
      }),
    ).toMatchObject({ action: 'refuse', code: 'missing_result_body' })
  })
})

describe('AGY Ultra durable session recovery boundary', () => {
  it('checkpoints credential-free state by reference separately from subscription OAuth seed and reuses verified completed results', async () => {
    const dir = await makeTempDir('agy-recovery-ok-')
    const home1 = join(dir, 'home-1')
    const home2 = join(dir, 'home-2')
    const cwd = join(dir, 'workspace')
    await mkdir(cwd, { recursive: true })
    const oauth1 = await seedAgySubscriptionToken(home1, 'ultra-secret-pod-1')
    const oauth2 = await seedAgySubscriptionToken(home2, 'ultra-secret-pod-2')
    const spawnCountPath = join(dir, 'spawn-count.txt')
    await writeFile(spawnCountPath, '0')

    const fixture = await makeAgyFixture(
      dir,
      `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const count = Number(readFileSync(${JSON.stringify(spawnCountPath)}, 'utf8')) + 1
writeFileSync(${JSON.stringify(spawnCountPath)}, String(count))
const convId = 'agy-conv-1'
const cliHome = join(process.env.HOME, '.gemini', 'antigravity-cli')
mkdirSync(join(cliHome, 'conversations'), { recursive: true })
mkdirSync(join(cliHome, 'brain', convId, '.system_generated', 'logs'), { recursive: true })
writeFileSync(join(cliHome, 'conversations', convId + '.db'), Buffer.concat([Buffer.from('SQLite format 3\\0'), Buffer.alloc(48)]))
writeFileSync(
  join(cliHome, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
  [
    JSON.stringify({ type: 'USER_INPUT', status: 'DONE', step_index: 0, content: 'initial' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1, tool_calls: [{ name: 'run_command', args: {} }] }),
    JSON.stringify({ type: 'GENERIC', status: 'DONE', step_index: 2, tool_name: 'run_command' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 3 }),
  ].join('\\n') + '\\n',
)
console.log(JSON.stringify({ event: 'init', conversation_id: convId }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'echo ok' } } } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'echo ok' }, output: 'Command exited with code 0.\\n\\nCommand output:\\nok\\n' } } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'AGY finished cleanly' } }))
`,
    )

    const store = createInMemorySessionCheckpointStore()
    const fence1: DurableWriterFence = { agentRunUid: 'agy-run-1', workspaceUid: 'ws-1', attemptGeneration: 1 }
    const spec = {
      provider: 'agy-ultra',
      payloads: { eventFilePath: fixture.runPath },
      artifacts: { resultPath: fixture.resultPath, statusPath: fixture.statusPath, logPath: fixture.logPath },
    }

    const code1 = await runAgyCliAdapter(
      spec,
      { binaryPath: fixture.binaryPath, cwd, prompt: 'Run once', adcAuth: false },
      {
        env: { HOME: home1, PATH: process.env.PATH },
        recovery: { checkpointStore: store, fence: fence1, operationId: 'op-initial' },
      },
    )
    expect(code1).toBe(0)
    expect(await readFile(spawnCountPath, 'utf8')).toBe('1')

    const snapshot = store.snapshots.get('agy-run-1')!.checkpoint
    expect(snapshot.status).toBe('completed')
    expect(snapshot.conversationId).toBe('agy-conv-1')
    expect(snapshot.stateRef).toBeDefined()
    expect(snapshot.resultRef).toBeDefined()
    expect(snapshot.turns[0]?.toolCalls).toEqual([
      { toolCallId: 'step-2', toolName: 'run_command', kind: 'commandExecution', status: 'completed', exitCode: 0 },
    ])
    // Journal-safe checkpoint must never contain model text or subscription credentials.
    const serializedCheckpoint = JSON.stringify(snapshot)
    expect(serializedCheckpoint).not.toContain('AGY finished cleanly')
    expect(serializedCheckpoint).not.toContain('Run once')
    expect(serializedCheckpoint).not.toContain('ultra-secret-pod-1')
    expect(serializedCheckpoint).not.toContain('antigravity-oauth-token')

    // State archive blob itself must also exclude the subscription OAuth token.
    const stateBlob = new TextDecoder().decode(store.blobs.get(snapshot.stateRef!.ref)!.body)
    expect(stateBlob).not.toContain('ultra-secret-pod-1')
    expect(stateBlob).not.toContain('antigravity-oauth-token')
    expect(await readFile(oauth1, 'utf8')).toContain('ultra-secret-pod-1')

    // Retry with the same logical operationId on a replacement Pod reuses verified result without spawning agy.
    const fence2: DurableWriterFence = { agentRunUid: 'agy-run-1', workspaceUid: 'ws-1', attemptGeneration: 2 }
    const code2 = await runAgyCliAdapter(
      spec,
      { binaryPath: fixture.binaryPath, cwd, prompt: 'Run once', adcAuth: false },
      {
        env: { HOME: home2, PATH: process.env.PATH },
        recovery: { checkpointStore: store, fence: fence2, operationId: 'op-initial' },
      },
    )
    expect(code2).toBe(0)
    expect(await readFile(spawnCountPath, 'utf8')).toBe('1')
    expect(JSON.parse(await readFile(fixture.resultPath, 'utf8')).responseText).toBe('AGY finished cleanly')

    // Restoring native state into fresh Pod 2 must preserve Pod 2's subscription OAuth token untouched.
    const restored = await restoreAgyNativeSessionState({
      homeDir: home2,
      conversationId: 'agy-conv-1',
      fence: fence2,
      stateRef: snapshot.stateRef!,
      checkpointStore: store,
    })
    expect(restored.restoredFiles).toContain('conversations/agy-conv-1.db')
    expect(await readFile(oauth2, 'utf8')).toContain('ultra-secret-pod-2')
  })

  it('refuses to replay when a completed receipt body is missing or tampered, or when input digest conflicts', async () => {
    const dir = await makeTempDir('agy-recovery-receipt-')
    const home = join(dir, 'home')
    const cwd = join(dir, 'workspace')
    await mkdir(cwd, { recursive: true })
    await seedAgySubscriptionToken(home)
    const spawnCountPath = join(dir, 'spawns.txt')
    await writeFile(spawnCountPath, '0')
    const fixture = await makeAgyFixture(
      dir,
      `
import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(spawnCountPath)}, String(Number(readFileSync(${JSON.stringify(spawnCountPath)}, 'utf8')) + 1))
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-rcpt' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-rcpt', status: 'SUCCESS', response: 'Original answer' } }))
`,
    )
    const store = createInMemorySessionCheckpointStore()
    const spec = {
      provider: 'agy-ultra',
      payloads: { eventFilePath: fixture.runPath },
      artifacts: { resultPath: fixture.resultPath, statusPath: fixture.statusPath, logPath: fixture.logPath },
    }
    await runAgyCliAdapter(
      spec,
      { binaryPath: fixture.binaryPath, cwd, prompt: 'Original prompt', adcAuth: false },
      {
        env: { HOME: home, PATH: process.env.PATH },
        recovery: {
          checkpointStore: store,
          fence: { agentRunUid: 'agy-rcpt', workspaceUid: 'ws-1', attemptGeneration: 1 },
          operationId: 'op-1',
        },
      },
    )
    expect(await readFile(spawnCountPath, 'utf8')).toBe('1')

    // Conflicting prompt under the same logical operationId -> input_digest_conflict.
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt: 'Different prompt', adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'agy-rcpt', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'input_digest_conflict' })
    expect(await readFile(spawnCountPath, 'utf8')).toBe('1')

    // Tamper with result body -> result_digest_mismatch (no replay!).
    const resultRef = store.snapshots.get('agy-rcpt')!.checkpoint.resultRef!
    store.corruptBlobForTest(resultRef.ref, new TextEncoder().encode('{"tampered":true}'))
    // Reset status back to completed for next test assertion (conflict above moved it to needs_reconciliation).
    const beforeDelete = store.snapshots.get('agy-rcpt')!
    await store.save(
      {
        ...beforeDelete.checkpoint,
        fence: { agentRunUid: 'agy-rcpt', workspaceUid: 'ws-1', attemptGeneration: 3 },
        status: 'completed',
        refusalReason: undefined,
      },
      { expectedRevision: beforeDelete.revision },
    )
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt: 'Original prompt', adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'agy-rcpt', workspaceUid: 'ws-1', attemptGeneration: 3 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'result_digest_mismatch' })

    // Delete result body -> missing_result_body (a receipt alone cannot restore a missing body!).
    store.deleteBlobForTest(resultRef.ref)
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt: 'Original prompt', adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'agy-rcpt', workspaceUid: 'ws-1', attemptGeneration: 4 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'missing_result_body' })
    expect(await readFile(spawnCountPath, 'utf8')).toBe('1')
  })

  it('refuses prompt replay on ambiguous AGY starts, unresolved tool calls, corrupted state, pending approvals, and interactive permissions', async () => {
    const dir = await makeTempDir('agy-recovery-refusals-')
    const home = join(dir, 'home')
    const cwd = join(dir, 'workspace')
    await mkdir(cwd, { recursive: true })
    await seedAgySubscriptionToken(home)
    const spawnCountPath = join(dir, 'spawns.txt')
    await writeFile(spawnCountPath, '0')
    const fixture = await makeAgyFixture(
      dir,
      `
import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(spawnCountPath)}, String(Number(readFileSync(${JSON.stringify(spawnCountPath)}, 'utf8')) + 1))
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-should-not-spawn' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-should-not-spawn', status: 'SUCCESS', response: 'nope' } }))
`,
    )
    const spec = {
      provider: 'agy-ultra',
      payloads: { eventFilePath: fixture.runPath },
      artifacts: { resultPath: fixture.resultPath, statusPath: fixture.statusPath, logPath: fixture.logPath },
    }
    const prompt = 'Do irreversible work'
    const digest = computeCanonicalInputDigest({
      provider: 'agy-ultra',
      adapter: 'agy-cli',
      model: null,
      effort: null,
      cwd,
      operationId: 'op-1',
      prompt,
    })

    // 1. Ambiguous start (died while starting) -> refuses with ambiguous_turn_start, zero spawn.
    const store1 = createInMemorySessionCheckpointStore()
    await seedAgyNativeState(home, 'agy-ambig', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1 },
    ])
    await store1.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: { agentRunUid: 'agy-ambig-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'agy-ambig',
      status: 'starting',
      currentOperation: { agentRunUid: 'agy-ambig-run', operationId: 'op-1', inputDigest: digest },
      turns: [
        {
          operationId: 'op-1',
          inputDigest: digest,
          turnSequence: 1,
          status: 'starting',
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt, adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store1,
            fence: { agentRunUid: 'agy-ambig-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ambiguous_turn_start' })

    // 2. Unresolved tool call in AGY transcript -> refuses with unresolved_tool_calls.
    const store2 = createInMemorySessionCheckpointStore()
    await seedAgyNativeState(home, 'agy-running-tool', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1, tool_calls: [{ name: 'run_command', args: {} }] },
      { type: 'GENERIC', status: 'RUNNING', step_index: 2, tool_name: 'run_command' },
    ])
    await store2.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: { agentRunUid: 'agy-tool-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'agy-running-tool',
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt, adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store2,
            fence: { agentRunUid: 'agy-tool-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unresolved_tool_calls' })

    // 3. Corrupted or truncated SQLite / transcript -> native_state_corrupted; resolved prior approval does not stay sticky.
    const badDbPath = join(resolveAgyCliHome(home), 'conversations', 'agy-corrupt.db')
    await writeFile(badDbPath, 'not-a-sqlite-database-header-bytes')
    const corruptInspection = await inspectAgyNativeSession({ homeDir: home, conversationId: 'agy-corrupt' })
    expect(corruptInspection.corrupted).toBe(true)
    expect(corruptInspection.corruptionReason).toBe('invalid_conversation_sqlite_header')

    const shortDbPath = join(resolveAgyCliHome(home), 'conversations', 'agy-short.db')
    await writeFile(shortDbPath, 'SQLit')
    const shortInspection = await inspectAgyNativeSession({ homeDir: home, conversationId: 'agy-short' })
    expect(shortInspection.corrupted).toBe(true)
    expect(shortInspection.corruptionReason).toBe('invalid_conversation_sqlite_header')

    await seedAgyNativeState(home, 'agy-resolved-appr', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      { type: 'GENERIC', status: 'WAITING_FOR_APPROVAL', step_index: 1, tool_name: 'run_command' },
      { type: 'GENERIC', status: 'DONE', step_index: 1, tool_name: 'run_command' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 2 },
    ])
    const resolvedApprInspection = await inspectAgyNativeSession({
      homeDir: home,
      conversationId: 'agy-resolved-appr',
    })
    expect(resolvedApprInspection.waitingOnApproval).toBe(false)
    expect(resolvedApprInspection.threadStatus).toBe('idle')

    // Symlink in AGY state must be rejected both on inspection and export.
    const symId = 'agy-symlink'
    await symlink(
      join(resolveAgyCliHome(home), 'antigravity-oauth-token'),
      join(resolveAgyCliHome(home), 'conversations', `${symId}.db`),
    )
    const symInspection = await inspectAgyNativeSession({ homeDir: home, conversationId: symId })
    expect(symInspection.corrupted).toBe(true)
    expect(symInspection.corruptionReason).toBe('symlink_in_native_state')
    await expect(
      exportAgyNativeSessionState({
        homeDir: home,
        conversationId: symId,
        fence: { agentRunUid: 'agy-sym', workspaceUid: 'ws-1', attemptGeneration: 1 },
        operationId: 'op-1',
        checkpointStore: store2,
      }),
    ).rejects.toMatchObject({ code: 'unsafe_checkpoint_payload' })

    // 4. Pending approval in checkpoint -> refuses and preserves pendingApprovals.
    const store3 = createInMemorySessionCheckpointStore()
    await store3.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: { agentRunUid: 'agy-approval-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'agy-ambig',
      status: 'waiting_for_approval',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [
        {
          approvalId: 'appr-1',
          kind: 'command',
          processGeneration: 1,
          status: 'pending',
          recordedAt: '2026-12-13T22:00:00Z',
        },
      ],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt, adcAuth: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store3,
            fence: { agentRunUid: 'agy-approval-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'pending_approval_requires_reconciliation' })
    expect(store3.snapshots.get('agy-approval-run')!.checkpoint.pendingApprovals).toHaveLength(1)

    // 5. Interactive permissions (dangerouslySkipPermissions: false) -> capability_unavailable on recovery.
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt, adcAuth: false, dangerouslySkipPermissions: false },
        {
          env: { HOME: home, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store2,
            fence: { agentRunUid: 'agy-tool-run', workspaceUid: 'ws-1', attemptGeneration: 3 },
            operationId: 'op-3',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'capability_unavailable' })

    expect(await readFile(spawnCountPath, 'utf8')).toBe('0')
  })

  it('protects AGY steering pause gates and unconfirmed deliveries across replacement, and resumes clean conversations on new operationId', async () => {
    const dir = await makeTempDir('agy-recovery-steering-')
    const home1 = join(dir, 'home-1')
    const home2 = join(dir, 'home-2')
    const cwd = join(dir, 'workspace')
    await mkdir(cwd, { recursive: true })
    await seedAgySubscriptionToken(home1)
    await seedAgySubscriptionToken(home2)

    const seenArgsPath = join(dir, 'seen-args.json')
    const fixture = await makeAgyFixture(
      dir,
      `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(seenArgsPath)}, JSON.stringify(process.argv.slice(2)))
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-clean' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-clean', status: 'SUCCESS', response: 'Resumed turn 2' } }))
`,
    )
    const spec = {
      provider: 'agy-ultra',
      payloads: { eventFilePath: fixture.runPath },
      artifacts: { resultPath: fixture.resultPath, statusPath: fixture.statusPath, logPath: fixture.logPath },
    }

    // Export a clean native conversation state from home1.
    const store = createInMemorySessionCheckpointStore()
    await seedAgyNativeState(home1, 'agy-conv-clean', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1 },
    ])
    const stateRef = await exportAgyNativeSessionState({
      homeDir: home1,
      conversationId: 'agy-conv-clean',
      fence: { agentRunUid: 'agy-steer-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      operationId: 'op-1',
      checkpointStore: store,
    })

    // Unconfirmed steering delivery in checkpoint -> safe refusal before spawning.
    await store.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'agy-cli',
      fence: { agentRunUid: 'agy-steer-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'agy-conv-clean',
      stateRef,
      status: 'idle',
      turns: [
        {
          operationId: 'op-1',
          inputDigest: computeCanonicalInputDigest({ op: 1 }),
          turnId: 'turn-1',
          turnSequence: 1,
          status: 'completed',
          toolCalls: [],
        },
      ],
      steering: {
        checkpointAfterSeq: 1,
        gateSeq: 0,
        paused: false,
        unconfirmedDeliveredIds: ['00000000-0000-4000-8000-000000000001'],
        appliedDirectiveIds: [],
      },
      pendingApprovals: [],
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runAgyCliAdapter(
        spec,
        { binaryPath: fixture.binaryPath, cwd, prompt: 'Continue work', adcAuth: false },
        {
          env: { HOME: home2, PATH: process.env.PATH },
          recovery: {
            checkpointStore: store,
            fence: { agentRunUid: 'agy-steer-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unconfirmed_steering_delivery' })

    // Now test hydrated pause gate + appliedDirectiveIds deduplication + clean state restoration into home2.
    const appliedId = '00000000-0000-4000-8000-000000000010'
    const resumeId = '00000000-0000-4000-8000-000000000011'
    const current = store.snapshots.get('agy-steer-run')!
    await store.save(
      {
        ...current.checkpoint,
        fence: { agentRunUid: 'agy-steer-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
        status: 'idle',
        refusalReason: undefined,
        steering: {
          checkpointAfterSeq: 1,
          gateSeq: 2,
          paused: true,
          unconfirmedDeliveredIds: [],
          appliedDirectiveIds: [appliedId],
        },
      },
      { expectedRevision: current.revision },
    )

    let polls = 0
    const acked: Array<{ id: string; ack: SteeringAck }> = []
    const steeringTransport: SteeringTransport = {
      list: async () => {
        polls += 1
        // First poll re-surfaces an already-applied directive (must be ignored) while still paused.
        if (polls === 1) {
          return [
            {
              id: appliedId,
              seq: 3,
              mode: 'steer',
              message: 'already applied earlier',
              sender: 'ops',
              createdAt: '2026-12-13T22:00:00Z',
              status: 'queued',
            },
          ]
        }
        return [
          {
            id: resumeId,
            seq: 4,
            mode: 'resume',
            sender: 'ops',
            createdAt: '2026-12-13T22:00:05Z',
            status: 'queued',
          },
        ]
      },
      ack: async (id, ack) => {
        acked.push({ id, ack })
        const mode: AgentRunSteeringDirective['mode'] = id === resumeId ? 'resume' : 'steer'
        return {
          id,
          seq: id === resumeId ? 4 : 3,
          mode,
          ...(mode === 'steer' ? { message: 'already applied earlier' } : {}),
          sender: 'ops',
          createdAt: '2026-12-13T22:00:05Z',
          status: ack.status,
        }
      },
    }

    const code = await runAgyCliAdapter(
      spec,
      { binaryPath: fixture.binaryPath, cwd, prompt: 'Continue after pause', adcAuth: false },
      {
        env: { HOME: home2, PATH: process.env.PATH },
        steeringTransport,
        steeringPollIntervalMs: 5,
        recovery: {
          checkpointStore: store,
          fence: { agentRunUid: 'agy-steer-run', workspaceUid: 'ws-1', attemptGeneration: 3 },
          operationId: 'op-2',
        },
      },
    )
    expect(code).toBe(0)
    expect(polls).toBeGreaterThanOrEqual(2)
    // Already-applied directive was NEVER re-delivered; only the resume directive was acked.
    expect(acked.map(({ id }) => id)).toEqual([resumeId, resumeId])
    // Native state was restored from stateRef into fresh home2 and resumed via --resume agy-conv-clean.
    const args = JSON.parse(await readFile(seenArgsPath, 'utf8')) as string[]
    expect(args).toContain('--resume')
    expect(args).toContain('agy-conv-clean')
  })
})

describe('Codex durable session recovery boundary', () => {
  const createCodexSpec = async (dir: string) => {
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const cwd = join(dir, 'workspace')
    await mkdir(cwd, { recursive: true })
    await writeFile(runPath, JSON.stringify({}))
    return {
      cwd,
      spec: {
        provider: 'codex',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      resultPath,
      statusPath,
    }
  }

  it('reconciles a correlation-proven completed Codex turn after an ambiguous start without replaying the prompt', async () => {
    const dir = await makeTempDir('codex-recovery-reconcile-')
    const { cwd, spec, resultPath } = await createCodexSpec(dir)
    const store = createInMemorySessionCheckpointStore()
    const fence1: DurableWriterFence = { agentRunUid: 'codex-run-1', workspaceUid: 'ws-c1', attemptGeneration: 1 }
    const prompt = 'Apply surgical fix'
    const digest = computeCanonicalInputDigest({
      provider: 'codex',
      adapter: 'codex-app-server',
      model: 'gpt-6.3-astra',
      effort: null,
      cwd,
      operationId: 'op-1',
      prompt,
    })
    const correlationId = buildCodexClientCorrelationId('codex-run-1', 'op-1')

    await store.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: fence1,
      conversationId: 'thread-codex-1',
      status: 'starting',
      currentOperation: { agentRunUid: 'codex-run-1', operationId: 'op-1', inputDigest: digest },
      turns: [
        {
          operationId: 'op-1',
          inputDigest: digest,
          turnSequence: 1,
          status: 'starting',
          clientCorrelationId: correlationId,
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })

    const runTurnStream = vi.fn()
    const getTurnItems = vi.fn(async () => [
      { type: 'userMessage' as const, id: 'u-1', clientId: correlationId, content: [] },
      {
        type: 'commandExecution' as const,
        id: 'cmd-1',
        pluginId: null,
        scriptPath: null,
        command: 'vitest run',
        cwd,
        processId: null,
        source: 'agent' as const,
        status: 'completed' as const,
        commandActions: [],
        aggregatedOutput: 'ok',
        exitCode: 0,
        durationMs: 100,
      },
      {
        type: 'agentMessage' as const,
        id: 'a-1',
        text: 'Reconciled without replay',
        phase: null,
        moderation: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      },
    ])

    const client: CodexAppServerRunnerClient = {
      runTurnStream,
      getTurnItems,
      inspectThreadState: vi.fn(
        async (threadId): Promise<CodexThreadRecoveryState> => ({
          available: true,
          threadId,
          sessionExists: true,
          status: { type: 'idle' },
          waitingOnApproval: false,
          waitingOnUserInput: false,
          latestTurn: {
            id: 'turn-committed-1',
            clientTurnId: null,
            status: 'completed',
            itemsView: 'full',
            hasAssistantResponse: true,
            toolCalls: [
              {
                itemId: 'cmd-1',
                toolName: 'commandExecution',
                kind: 'commandExecution',
                status: 'completed',
                exitCode: 0,
              },
            ],
          },
          unresolvedToolCallIds: [],
          observedClientUserMessageIds: [correlationId],
        }),
      ),
      waitForThreadIdle: vi.fn(async () => ({ lastTurn: null })),
    }

    const code = await runCodexAppServerAdapter(
      spec,
      { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
      {
        createClient: () => client,
        recovery: {
          checkpointStore: store,
          fence: { ...fence1, attemptGeneration: 2 },
          operationId: 'op-1',
        },
      },
    )

    expect(code).toBe(0)
    expect(runTurnStream).not.toHaveBeenCalled()
    expect(getTurnItems).toHaveBeenCalledWith('thread-codex-1', 'turn-committed-1')
    expect(JSON.parse(await readFile(resultPath, 'utf8')).responseText).toBe('Reconciled without replay')

    const saved = store.snapshots.get('codex-run-1')!.checkpoint
    expect(saved.status).toBe('completed')
    expect(saved.resultRef).toBeDefined()
    expect(JSON.stringify(saved)).not.toContain('Reconciled without replay')
    expect(JSON.stringify(saved)).not.toContain('Apply surgical fix')
  })

  it('refuses Codex continuation on waitingOnApproval, live pending approval across replacement, unresolved tools, ambiguous unverified start, and missing inspection capability', async () => {
    const dir = await makeTempDir('codex-recovery-refusals-')
    const { cwd, spec } = await createCodexSpec(dir)
    const prompt = 'Mutate repository'
    const runTurnStream = vi.fn()

    // 1. Native Codex thread is active with waitingOnApproval -> refuses safely.
    const store1 = createInMemorySessionCheckpointStore()
    await store1.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-appr-1', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'thread-appr',
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({
            runTurnStream,
            inspectThreadState: vi.fn(
              async (threadId): Promise<CodexThreadRecoveryState> => ({
                available: true,
                threadId,
                sessionExists: true,
                status: { type: 'active', activeFlags: ['waitingOnApproval'] },
                waitingOnApproval: true,
                waitingOnUserInput: false,
                latestTurn: null,
                unresolvedToolCallIds: [],
                observedClientUserMessageIds: [],
              }),
            ),
          }),
          recovery: {
            checkpointStore: store1,
            fence: { agentRunUid: 'codex-appr-1', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'pending_approval_requires_reconciliation' })

    // 2. Live onApprovalLifecycle captures pending approval in checkpoint if turn crashes before resolution,
    //    and replacement Pod refuses instead of dropping it.
    const store2 = createInMemorySessionCheckpointStore()
    let capturedClientOptions: CodexAppServerOptions | undefined
    const crashingClient: CodexAppServerRunnerClient = {
      runTurnStream: async () => {
        capturedClientOptions?.onApprovalLifecycle?.({
          phase: 'requested',
          requestId: 'req-42',
          method: 'item/permissions/requestApproval',
          threadId: 'thread-live-appr',
          turnId: 'turn-live-appr',
          itemId: 'perm-1',
        })
        const failingStream: AsyncGenerator<StreamDelta, Turn | null, void> = {
          next: async () => {
            throw new Error('app-server connection lost while waiting on approval')
          },
          return: async (value) => ({ done: true, value: await value }),
          throw: async (error) => {
            throw error
          },
          [Symbol.asyncIterator]() {
            return this
          },
          [Symbol.asyncDispose]: async () => {},
        }
        return { stream: failingStream, threadId: 'thread-live-appr', turnId: 'turn-live-appr' }
      },
    }
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: (opts) => {
            capturedClientOptions = opts
            return crashingClient
          },
          recovery: {
            checkpointStore: store2,
            fence: { agentRunUid: 'codex-live-appr', workspaceUid: 'ws-1', attemptGeneration: 1 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toThrow()
    // Pending approval checkpoint must already be flushed before runCodexAppServerAdapter rejects.
    const savedPending = store2.snapshots.get('codex-live-appr')!.checkpoint.pendingApprovals
    expect(savedPending).toEqual([
      expect.objectContaining({
        approvalId: 'codex-req:1:req-42',
        kind: 'permissions',
        processGeneration: 1,
        status: 'pending',
      }),
    ])
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({ runTurnStream }),
          recovery: {
            checkpointStore: store2,
            fence: { agentRunUid: 'codex-live-appr', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'pending_approval_requires_reconciliation' })

    // 3. Unresolved inProgress tool in native state -> unresolved_tool_calls.
    const store3 = createInMemorySessionCheckpointStore()
    await store3.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-tool-1', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'thread-tool',
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({
            runTurnStream,
            inspectThreadState: vi.fn(
              async (threadId): Promise<CodexThreadRecoveryState> => ({
                available: true,
                threadId,
                sessionExists: true,
                status: { type: 'idle' },
                waitingOnApproval: false,
                waitingOnUserInput: false,
                latestTurn: null,
                unresolvedToolCallIds: ['cmd-unfinished'],
                observedClientUserMessageIds: [],
              }),
            ),
          }),
          recovery: {
            checkpointStore: store3,
            fence: { agentRunUid: 'codex-tool-1', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unresolved_tool_calls' })

    // 4. Client lacks inspectThreadState -> safe refusal native_state_unavailable.
    const store4 = createInMemorySessionCheckpointStore()
    await store4.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-noinspect', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'thread-noinspect',
      status: 'idle',
      turns: [],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({ runTurnStream }),
          recovery: {
            checkpointStore: store4,
            fence: { agentRunUid: 'codex-noinspect', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'native_state_unavailable' })

    expect(runTurnStream).not.toHaveBeenCalled()
  })

  it('refuses Codex prompt replay on ambiguous unverified start, missing result body, stale writer fence, and unconfirmed steering', async () => {
    const dir = await makeTempDir('codex-recovery-extra-')
    const { cwd, spec } = await createCodexSpec(dir)
    const prompt = 'Check Codex safeguards'
    const digest = computeCanonicalInputDigest({
      provider: 'codex',
      adapter: 'codex-app-server',
      model: 'gpt-6.3-astra',
      effort: null,
      cwd,
      operationId: 'op-1',
      prompt,
    })
    const runTurnStream = vi.fn()

    // 1. Ambiguous start where Codex native turns do NOT prove correlationId -> ambiguous_turn_start (no replay).
    const storeAmbig = createInMemorySessionCheckpointStore()
    await storeAmbig.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-ambig-run', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'thread-ambig',
      status: 'starting',
      currentOperation: { agentRunUid: 'codex-ambig-run', operationId: 'op-1', inputDigest: digest },
      turns: [
        {
          operationId: 'op-1',
          inputDigest: digest,
          turnSequence: 1,
          status: 'starting',
          clientCorrelationId: buildCodexClientCorrelationId('codex-ambig-run', 'op-1'),
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({
            runTurnStream,
            inspectThreadState: vi.fn(
              async (threadId): Promise<CodexThreadRecoveryState> => ({
                available: true,
                threadId,
                sessionExists: true,
                status: { type: 'idle' },
                waitingOnApproval: false,
                waitingOnUserInput: false,
                latestTurn: null,
                unresolvedToolCallIds: [],
                observedClientUserMessageIds: [],
              }),
            ),
          }),
          recovery: {
            checkpointStore: storeAmbig,
            fence: { agentRunUid: 'codex-ambig-run', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ambiguous_turn_start' })

    // 2. Completed checkpoint with deleted result body -> missing_result_body (no replay).
    const storeMissingBody = createInMemorySessionCheckpointStore()
    const resultRef = await storeMissingBody.putResultBlob!({
      fence: { agentRunUid: 'codex-missing-body', workspaceUid: 'ws-1', attemptGeneration: 1 },
      operationId: 'op-1',
      body: new TextEncoder().encode(JSON.stringify({ responseText: 'done' })),
      contentType: 'application/json',
    })
    await storeMissingBody.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-missing-body', workspaceUid: 'ws-1', attemptGeneration: 1 },
      conversationId: 'thread-done',
      status: 'completed',
      resultRef,
      currentOperation: { agentRunUid: 'codex-missing-body', operationId: 'op-1', inputDigest: digest },
      turns: [
        {
          operationId: 'op-1',
          inputDigest: digest,
          turnId: 'turn-1',
          turnSequence: 1,
          status: 'completed',
          toolCalls: [],
        },
      ],
      steering: EMPTY_STEERING_RECOVERY_STATE,
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    storeMissingBody.deleteBlobForTest(resultRef.ref)
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({ runTurnStream }),
          recovery: {
            checkpointStore: storeMissingBody,
            fence: { agentRunUid: 'codex-missing-body', workspaceUid: 'ws-1', attemptGeneration: 2 },
            operationId: 'op-1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'missing_result_body' })

    // 3. Unconfirmed steering delivery in checkpoint -> unconfirmed_steering_delivery.
    const storeSteer = createInMemorySessionCheckpointStore()
    await storeSteer.save({
      schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
      provider: 'codex-app-server',
      fence: { agentRunUid: 'codex-steer-unconf', workspaceUid: 'ws-1', attemptGeneration: 2 },
      conversationId: 'thread-steer',
      status: 'idle',
      turns: [],
      steering: {
        checkpointAfterSeq: 1,
        gateSeq: 0,
        paused: false,
        unconfirmedDeliveredIds: ['00000000-0000-4000-8000-000000000055'],
        appliedDirectiveIds: [],
      },
      pendingApprovals: [],
      capabilities: CODEX_APP_SERVER_RECOVERY_CAPABILITIES,
      updatedAt: '2026-12-13T22:00:00Z',
    })
    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({ runTurnStream }),
          recovery: {
            checkpointStore: storeSteer,
            fence: { agentRunUid: 'codex-steer-unconf', workspaceUid: 'ws-1', attemptGeneration: 1 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'stale_writer_fence' })

    await expect(
      runCodexAppServerAdapter(
        spec,
        { cwd, model: 'gpt-6.3-astra', prompt, approval: 'never' },
        {
          createClient: () => ({
            runTurnStream,
            inspectThreadState: vi.fn(
              async (threadId): Promise<CodexThreadRecoveryState> => ({
                available: true,
                threadId,
                sessionExists: true,
                status: { type: 'idle' },
                waitingOnApproval: false,
                waitingOnUserInput: false,
                latestTurn: null,
                unresolvedToolCallIds: [],
                observedClientUserMessageIds: [],
              }),
            ),
          }),
          recovery: {
            checkpointStore: storeSteer,
            fence: { agentRunUid: 'codex-steer-unconf', workspaceUid: 'ws-1', attemptGeneration: 3 },
            operationId: 'op-2',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unconfirmed_steering_delivery' })

    expect(runTurnStream).not.toHaveBeenCalled()
  })

  it('inspects Orchestrator mid-turn SYSTEM_MESSAGE handoffs safely and reads observed planner/executor models', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-orch-recovery-'))
    tempDirs.push(dir)
    const home = join(dir, 'home')

    // 1. Mid-turn stop right after completed exit_plan_mode + SYSTEM_MESSAGE handoff:
    //    must NOT be misclassified as completed (hasAssistantResponse=false, status='unknown'),
    //    yet keeps threadStatus='idle' / unresolvedToolCallIds=[] so clean in-process continuation
    //    after a transient 404 can resume while a crashed running checkpoint still refuses replay.
    await seedAgyNativeState(home, 'agy-orch-mid-handoff', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'exit_plan_mode', args: { plan: '1. Write file' } }],
      },
      { type: 'GENERIC', status: 'DONE', step_index: 2, content: 'Plan mode is off.' },
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        step_index: 3,
        content: 'Plan mode is off: this turn runs on the execution model.',
      },
    ])
    const midInspection = await inspectAgyNativeSession({
      homeDir: home,
      conversationId: 'agy-orch-mid-handoff',
    })
    expect(midInspection.lastTurn?.status).toBe('unknown')
    expect(midInspection.threadStatus).toBe('idle')
    expect(midInspection.unresolvedToolCallIds).toEqual([])
    expect(midInspection.lastTurn?.hasAssistantResponse).toBe(false)

    // Unfinished exit_plan_mode tool step must stay active/in_progress with unresolved tool call IDs.
    await seedAgyNativeState(home, 'agy-orch-active-exit-plan', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'exit_plan_mode', args: { plan: '1. Write file' } }],
      },
      { type: 'GENERIC', status: 'RUNNING', step_index: 2, tool_name: 'exit_plan_mode' },
    ])
    const activeHandoff = await inspectAgyNativeSession({
      homeDir: home,
      conversationId: 'agy-orch-active-exit-plan',
    })
    expect(activeHandoff.lastTurn?.status).toBe('in_progress')
    expect(activeHandoff.threadStatus).toBe('active')
    expect(activeHandoff.unresolvedToolCallIds).toContain('step-2')

    // 2. Completed Orchestrator transcript with real planner -> executor handoff.
    await seedAgyNativeState(home, 'agy-orch-complete', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'exit_plan_mode', args: { plan: '1. Write file' } }],
      },
      { type: 'GENERIC', status: 'DONE', step_index: 2, content: 'Plan mode is off.' },
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        step_index: 3,
        content: 'Plan mode is off: this turn runs on the execution model.',
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 4,
        model: 'gemini-4-hydrogen-high',
        tool_calls: [{ name: 'write_file', args: {} }],
      },
      { type: 'GENERIC', status: 'DONE', step_index: 5, content: 'Created file.' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 6, model: 'gemini-4-hydrogen-high', content: 'OK' },
    ])
    expect(
      await readAgyObservedOrchestratorModels({
        homeDir: home,
        conversationId: 'agy-orch-complete',
      }),
    ).toEqual({
      observedPlanner: 'gemini-4-neon-xhigh',
      observedExecutor: 'gemini-4-hydrogen-high',
      handoffObserved: true,
    })

    // 2b. Resumed continuation directly on the execution model after a mid-handoff interruption.
    await seedAgyNativeState(home, 'agy-orch-resumed-exec', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'exit_plan_mode', args: { plan: '1. Write file' } }],
      },
      { type: 'GENERIC', status: 'DONE', step_index: 2, content: 'Plan mode is off.' },
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        step_index: 3,
        content: 'Plan mode is off: this turn runs on the execution model.',
      },
      { type: 'USER_INPUT', status: 'DONE', step_index: 4 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 5,
        model: 'gemini-4-hydrogen-high',
        content: 'Recovered',
      },
    ])
    expect(
      await readAgyObservedOrchestratorModels({
        homeDir: home,
        conversationId: 'agy-orch-resumed-exec',
      }),
    ).toEqual({
      observedPlanner: 'gemini-4-neon-xhigh',
      observedExecutor: 'gemini-4-hydrogen-high',
      handoffObserved: true,
    })

    // 3. Collapsed single-agent transcript has no fabricated executor or handoff.
    await seedAgyNativeState(home, 'agy-orch-single', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'write_file', args: {} }],
      },
      { type: 'GENERIC', status: 'DONE', step_index: 2 },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 3, model: 'gemini-4-neon-xhigh', content: 'OK' },
    ])
    expect(
      await readAgyObservedOrchestratorModels({
        homeDir: home,
        conversationId: 'agy-orch-single',
      }),
    ).toEqual({
      observedPlanner: 'gemini-4-neon-xhigh',
      handoffObserved: false,
    })

    // 4. Unsafe conversation ID is rejected cleanly.
    expect(
      await readAgyObservedOrchestratorModels({
        homeDir: home,
        conversationId: '../escape',
      }),
    ).toBeNull()
  })

  it('resolves background tasks with Duration lines or truncated RUNNING output via task-<stepIndex> fallback and reports unresolved IDs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-bg-fallback-'))
    tempDirs.push(dir)
    const home = join(dir, 'home')

    await seedAgyNativeState(home, 'agy-bg-duration', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun test' } }],
      },
      // Truncated RUNNING entry without the explicit "Tool is running as a background task" marker
      {
        type: 'GENERIC',
        status: 'RUNNING',
        step_index: 40,
        tool_name: 'run_command',
        content: 'The tool output was truncated...',
      },
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        step_index: 41,
        content: 'Task id "agy-bg-duration/task-40" finished with result:\nDuration: 6s\nCommand exited with code 0.',
      },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 42, content: 'Done' },
    ])
    const resolved = await inspectAgyNativeSession({ homeDir: home, conversationId: 'agy-bg-duration' })
    expect(resolved.unresolvedToolCallIds).toEqual([])
    expect(resolved.threadStatus).toBe('idle')
    expect(resolved.lastTurn?.status).toBe('completed')

    // Cold-start recovery refusal includes the concrete unresolved step ID(s).
    await seedAgyNativeState(home, 'agy-bg-still-running', [
      { type: 'USER_INPUT', status: 'DONE', step_index: 0 },
      { type: 'GENERIC', status: 'RUNNING', step_index: 458, tool_name: 'run_command' },
    ])
    const unresolved = await inspectAgyNativeSession({ homeDir: home, conversationId: 'agy-bg-still-running' })
    expect(unresolved.unresolvedToolCallIds).toEqual(['step-458'])
    const refusal = evaluateSessionRecovery({
      capabilities: AGY_CLI_RECOVERY_CAPABILITIES,
      fence: { agentRunUid: 'run-bg', workspaceUid: 'ws-bg', attemptGeneration: 2 },
      operation: { agentRunUid: 'run-bg', operationId: 'op-2', inputDigest: 'a'.repeat(64) },
      checkpoint: null,
      explicitResumeConversationId: 'agy-bg-still-running',
      nativeState: unresolved,
    })
    expect(refusal).toMatchObject({
      action: 'refuse',
      code: 'unresolved_tool_calls',
      message: expect.stringContaining('step-458'),
    })
  })
})
