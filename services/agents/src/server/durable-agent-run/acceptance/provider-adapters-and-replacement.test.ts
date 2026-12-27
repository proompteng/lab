import { randomUUID } from 'node:crypto'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { StreamDelta, Turn } from '@proompteng/codex'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { runAgyCliAdapter } from '../../../runner/agy-cli'
import {
  prepareRunnerWorkspace,
  runCodexAppServerAdapter,
  type CodexAppServerRunnerClient,
} from '../../../runner/codex-app-server'
import { observeJobRunner } from '../../agents-controller/runner-status'
import { asRecord, readNested } from '../../primitives'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  DURABLE_WORKSPACE_ENV,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from '../launch'
import { DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH, runWorkspaceClaimName } from '../workspace'
import {
  ACCEPTANCE_NAMESPACE,
  ACCEPTANCE_RESTATE_INGRESS,
  createAcceptanceGitFixture,
  createAcceptanceKubeFixture,
  createAcceptanceRestateFixture,
  snapshotAndClearRunnerEnv,
} from './harness'

let restoreEnv: (() => void) | null = null

beforeEach(() => {
  restoreEnv = snapshotAndClearRunnerEnv()
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreEnv?.()
  restoreEnv = null
})

const writeMockAgyBinary = async (scriptPath: string) => {
  const script = [
    '#!/usr/bin/env bun',
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'const emit = (value) => console.log(JSON.stringify(value))',
    'const raw = (await Bun.stdin.text()).trim()',
    'const prompt = JSON.parse(raw).message.content',
    'const cwd = process.cwd()',
    'const markerFile = join(cwd, "local-progress.txt")',
    'const isReplacement = existsSync(markerFile)',
    'appendFileSync(join(cwd, ".agy-invocations.ndjson"), JSON.stringify({ isReplacement, promptLen: prompt.length }) + "\\n")',
    "emit({ event: 'init', conversation_id: isReplacement ? 'agy-conv-pod2' : 'agy-conv-pod1' })",
    'if (!isReplacement) {',
    '  writeFileSync(markerFile, "pod-1-work-preserved\\n")',
    "  emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'pod-1 partial progress' } })",
    '  process.exit(143)',
    '}',
    'const preserved = readFileSync(markerFile, "utf8").trim()',
    'if (preserved !== "pod-1-work-preserved") process.exit(9)',
    'writeFileSync(join(cwd, "pod-2-finished.txt"), "done\\n")',
    "emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'replacement runner completed from preserved checkout' } })",
    "emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-conv-pod2' } })",
  ].join('\n')
  await writeFile(scriptPath, script, { mode: 0o700 })
}

describe('durable AgentRun acceptance: two provider adapters and replacement runner', () => {
  it.each([
    {
      label: 'codex-app-server',
      providerName: 'codex',
      agentName: 'codex-agent',
      adapterType: 'codex-app-server' as const,
      runName: 'durable-codex-1',
    },
    {
      label: 'agy-cli',
      providerName: 'agy-ultra',
      agentName: 'agy-ultra',
      adapterType: 'agy-cli' as const,
      runName: 'durable-agy-1',
    },
  ])(
    'launches, reconciles, unsuspends once, and keeps auth/model text out of Restate journal for $label',
    async ({ providerName, agentName, adapterType, runName }) => {
      const kubeFixture = createAcceptanceKubeFixture()
      const restateFixture = createAcceptanceRestateFixture({ kube: kubeFixture.kube })
      process.env.AGENTS_RESTATE_INGRESS_URL = ACCEPTANCE_RESTATE_INGRESS
      vi.stubGlobal('fetch', restateFixture.ingressFetch)

      const secretPrompt = `TOP_SECRET_MODEL_PROMPT_${adapterType}_${randomUUID()}`
      kubeFixture.seedProviderAndAgent({ providerName, agentName, adapterType })
      const seededRun = kubeFixture.seedDurableAgentRun({
        name: runName,
        agentName,
        prompt: secretPrompt,
      })
      const runUid = String(readNested(seededRun, ['metadata', 'uid']))
      const expectedClaimName = runWorkspaceClaimName(runUid)

      const controller = kubeFixture.createDurableControllerReconciler()
      await kubeFixture.reconcileRun(controller, runName)

      // Observable control-plane effects after submission: 1 RWOP PVC + 1 suspended Job + 1 Restate dispatch.
      expect(kubeFixture.effects.pvcCreates).toBe(1)
      expect(kubeFixture.effects.jobCreates).toBe(1)
      expect(kubeFixture.effects.jobUnsuspends).toBe(0)
      expect(restateFixture.acceptedWorkflows.size).toBe(1)

      const pvc = kubeFixture.getObject('pvc', expectedClaimName)
      expect(pvc).toBeTruthy()
      expect(readNested(pvc, ['spec', 'accessModes'])).toEqual(['ReadWriteOncePod'])
      expect(readNested(pvc, ['spec', 'resources', 'requests', 'storage'])).toBe('16Gi')

      const jobName = `${runName}-job`
      const jobBeforeDispatch = kubeFixture.getObject('job', jobName)
      expect(readNested(jobBeforeDispatch, ['spec', 'suspend'])).toBe(true)
      expect(readNested(jobBeforeDispatch, ['spec', 'backoffLimit'])).toBe(0)
      expect(readNested(jobBeforeDispatch, ['spec', 'podReplacementPolicy'])).toBe('Failed')
      expect(readNested(jobBeforeDispatch, ['spec', 'podFailurePolicy', 'rules'])).toEqual([
        { action: 'FailJob', onPodConditions: [{ type: 'DisruptionTarget', status: 'True' }] },
        { action: 'FailJob', onExitCodes: { operator: 'NotIn', values: [0] } },
      ])

      const container = (
        readNested(jobBeforeDispatch, ['spec', 'template', 'spec', 'containers']) as Record<string, unknown>[]
      )[0]!
      expect(container.volumeMounts).toEqual(
        expect.arrayContaining([
          {
            name: DURABLE_CHECKOUT_VOLUME,
            mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
            subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
          },
        ]),
      )
      expect(container.env).toEqual(
        expect.arrayContaining([{ name: DURABLE_WORKSPACE_ENV, value: DURABLE_CHECKOUT_MOUNT_PATH }]),
      )

      const runAfterSubmit = kubeFixture.getObject('agentrun', runName)
      const invocationId = String(readNested(runAfterSubmit, ['status', 'runtimeRef', 'restateInvocationId']))
      const workspaceUid = String(readNested(runAfterSubmit, ['status', 'runtimeRef', 'workspaceUid']))
      expect(invocationId).toMatch(/^inv_/)
      expect(workspaceUid).toBe(readNested(pvc, ['metadata', 'uid']))
      expect(readNested(jobBeforeDispatch, ['metadata', 'annotations', RESTATE_INVOCATION])).toBe(invocationId)
      expect(readNested(jobBeforeDispatch, ['metadata', 'annotations', WORKSPACE_UID])).toBe(workspaceUid)

      // Drive the REAL Restate AgentRunExecution workflow -> signed Ed25519 JWT -> controller-http -> reconcileExecution.
      const decision = await restateFixture.driveWorkflow(
        { namespace: ACCEPTANCE_NAMESPACE, name: runName, uid: runUid },
        {
          onAfterSleep: async (step) => {
            if (step === 1) {
              // Confirm Job was unsuspended on step 1 with exact CAS marker.
              const liveJob = kubeFixture.getObject('job', jobName)
              expect(readNested(liveJob, ['spec', 'suspend'])).toBe(false)
              expect(readNested(liveJob, ['metadata', 'annotations', DISPATCHED_BY])).toBe(invocationId)
            }
            if (step === 2) {
              // Transition Job to Complete and reconcile via controller.
              kubeFixture.updateObject('job', jobName, (job) => {
                job.status = {
                  succeeded: 1,
                  conditions: [{ type: 'Complete', status: 'True' }],
                  completionTime: '2026-12-13T21:05:00.000Z',
                }
              })
              await kubeFixture.reconcileRun(controller, runName)
            }
          },
        },
      )

      expect(decision).toEqual({ outcome: 'completed', phase: 'Succeeded' })
      expect(kubeFixture.effects.jobPatches).toBe(1)
      expect(kubeFixture.effects.jobUnsuspends).toBe(1)
      expect(restateFixture.journal.sleepsMs).toEqual([5000, 30000])

      // Verify ZERO auth material or model text entered Restate.
      restateFixture.assertJournalFreeOfSensitiveData([
        secretPrompt,
        'Acceptance system instructions',
        kubeFixture.artifactAccessKey,
        kubeFixture.artifactSecretKey,
      ])
    },
  )

  it('preserves unpushed commits and working-tree edits across Pod eviction and replacement for codex-app-server', async () => {
    const gitFixture = await createAcceptanceGitFixture()
    onTestFinished(() => gitFixture.cleanup())
    process.env.AGENTS_DURABLE_WORKSPACE = gitFixture.checkoutDir
    process.env.GIT_ASKPASS = process.execPath

    const payloadPath = join(gitFixture.rootDir, 'run-codex.json')
    const statusPath1 = join(gitFixture.rootDir, 'status-pod1.json')
    const statusPath2 = join(gitFixture.rootDir, 'status-pod2.json')
    const resultPath2 = join(gitFixture.rootDir, 'result-pod2.json')
    const logPath1 = join(gitFixture.rootDir, 'runner-pod1.log')
    const logPath2 = join(gitFixture.rootDir, 'runner-pod2.log')

    await writeFile(
      payloadPath,
      JSON.stringify({
        prompt: 'Implement durable replacement proof',
        vcs: { repository: 'proompteng/lab', headBranch: 'codex/durable-proof', writeEnabled: true },
      }),
    )

    // Pod #1: initializes durable checkout, switches branch, commits locally, leaves staged/unstaged/untracked state,
    // then gets evicted (SIGTERM / DisruptionTarget).
    const evictionAbort = new AbortController()
    let pod1CommitSha = ''
    const pod1Client: CodexAppServerRunnerClient = {
      runTurnStream: async (_prompt, opts) => {
        expect(opts?.cwd).toBe(gitFixture.checkoutDir)
        gitFixture.ok(['switch', '-c', 'codex/pod1-progress'], gitFixture.checkoutDir)
        pod1CommitSha = await gitFixture.commitFile(
          gitFixture.checkoutDir,
          'pod1-committed.txt',
          'unpushed commit from pod 1\n',
          'pod 1 local commit',
        )
        await writeFile(join(gitFixture.checkoutDir, 'staged.txt'), 'staged before eviction\n')
        gitFixture.ok(['add', 'staged.txt'], gitFixture.checkoutDir)
        await writeFile(join(gitFixture.checkoutDir, 'README.md'), '# edited before eviction\n')
        await writeFile(join(gitFixture.checkoutDir, 'untracked.txt'), 'untracked note\n')
        async function* evictedMidStream(): AsyncGenerator<StreamDelta, Turn | null, void> {
          yield { type: 'message', delta: 'pod-1 partial output before eviction' }
          evictionAbort.abort('SIGTERM')
          return null
        }
        return { stream: evictedMidStream(), turnId: 'turn-pod1', threadId: 'thread-pod1' }
      },
      stopAndWait: async () => undefined,
    }

    await expect(
      runCodexAppServerAdapter(
        {
          provider: 'codex',
          payloads: { eventFilePath: payloadPath },
          artifacts: { statusPath: statusPath1, logPath: logPath1 },
        },
        { cwd: gitFixture.checkoutDir, prompt: 'Implement durable replacement proof' },
        {
          createClient: () => pod1Client,
          runCommand: gitFixture.runner,
          sharedCachePath: gitFixture.cacheDir,
          abortSignal: evictionAbort.signal,
          publishTelemetry: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({ _tag: 'CodexRunnerCancellationError' })
    expect(JSON.parse(await readFile(statusPath1, 'utf8'))).toMatchObject({
      status: 'cancelled',
      adapter: 'codex-app-server',
    })
    expect(
      JSON.parse(await readFile(join(gitFixture.checkoutDir, '.git/.agents-durable-checkout.json'), 'utf8')),
    ).toEqual({
      version: 1,
      repository: 'proompteng/lab',
    })

    // Pod #2 (replacement runner on the same RWOP PVC): verifies durable checkout WITHOUT checkout -B reset.
    const observedByPod2: { branch: string; head: string; staged: string; readme: string; untracked: string } = {
      branch: '',
      head: '',
      staged: '',
      readme: '',
      untracked: '',
    }
    const pod2Client: CodexAppServerRunnerClient = {
      runTurnStream: async () => {
        observedByPod2.branch = gitFixture.ok(['branch', '--show-current'], gitFixture.checkoutDir)
        observedByPod2.head = gitFixture.ok(['rev-parse', 'HEAD'], gitFixture.checkoutDir)
        observedByPod2.staged = gitFixture.ok(['diff', '--cached', '--name-only'], gitFixture.checkoutDir)
        observedByPod2.readme = await readFile(join(gitFixture.checkoutDir, 'README.md'), 'utf8')
        observedByPod2.untracked = await readFile(join(gitFixture.checkoutDir, 'untracked.txt'), 'utf8')
        async function* completeStream(): AsyncGenerator<StreamDelta, Turn | null, void> {
          yield {
            type: 'message',
            delta: 'replacement codex runner finished cleanly',
          }
          return {
            id: 'turn-pod2',
            clientTurnId: null,
            rootTurnId: null,
            status: 'completed',
            items: [],
            itemsView: 'full',
            error: null,
            startedAt: 1,
            completedAt: 2,
            durationMs: 1000,
          }
        }
        return { stream: completeStream(), turnId: 'turn-pod2', threadId: 'thread-pod2' }
      },
      stopAndWait: async () => undefined,
    }

    const pod2Exit = await runCodexAppServerAdapter(
      {
        provider: 'codex',
        payloads: { eventFilePath: payloadPath },
        artifacts: { statusPath: statusPath2, resultPath: resultPath2, logPath: logPath2 },
      },
      { cwd: gitFixture.checkoutDir, prompt: 'Implement durable replacement proof' },
      {
        createClient: () => pod2Client,
        runCommand: gitFixture.runner,
        sharedCachePath: gitFixture.cacheDir,
        publishTelemetry: async () => undefined,
      },
    )

    expect(pod2Exit).toBe(0)
    expect(observedByPod2).toEqual({
      branch: 'codex/pod1-progress',
      head: pod1CommitSha,
      staged: 'staged.txt',
      readme: '# edited before eviction\n',
      untracked: 'untracked note\n',
    })
    expect(JSON.parse(await readFile(statusPath2, 'utf8'))).toMatchObject({
      status: 'succeeded',
      adapter: 'codex-app-server',
    })
    expect(JSON.parse(await readFile(resultPath2, 'utf8'))).toMatchObject({
      responseText: 'replacement codex runner finished cleanly',
    })
  })

  it('preserves durable workspace across Pod eviction and replacement for agy-cli adapter', async () => {
    const gitFixture = await createAcceptanceGitFixture()
    onTestFinished(() => gitFixture.cleanup())
    process.env.AGENTS_DURABLE_WORKSPACE = gitFixture.checkoutDir
    process.env.GIT_ASKPASS = process.execPath

    const mockAgyPath = join(gitFixture.rootDir, 'mock-agy')
    await writeMockAgyBinary(mockAgyPath)

    const payloadPath = join(gitFixture.rootDir, 'run-agy.json')
    const statusPath1 = join(gitFixture.rootDir, 'agy-status-pod1.json')
    const statusPath2 = join(gitFixture.rootDir, 'agy-status-pod2.json')
    const resultPath2 = join(gitFixture.rootDir, 'agy-result-pod2.json')
    const logPath1 = join(gitFixture.rootDir, 'agy-pod1.log')
    const logPath2 = join(gitFixture.rootDir, 'agy-pod2.log')

    await writeFile(
      payloadPath,
      JSON.stringify({
        prompt: 'Implement agy durable replacement proof',
        vcs: { repository: 'proompteng/lab', headBranch: 'codex/agy-durable', writeEnabled: true },
      }),
    )

    // Pod #1 initializes durable checkout, writes progress file, exits 143 simulating eviction.
    await expect(
      runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: payloadPath },
          artifacts: { statusPath: statusPath1, logPath: logPath1 },
        },
        { cwd: gitFixture.checkoutDir, binaryPath: mockAgyPath, adcAuth: false },
        {
          runCommand: gitFixture.runner,
          sharedCachePath: gitFixture.cacheDir,
          env: { HOME: gitFixture.rootDir, PATH: process.env.PATH },
          publishTelemetry: async () => undefined,
        },
      ),
    ).rejects.toThrow(/exited with code 143/i)
    expect(await readFile(join(gitFixture.checkoutDir, 'local-progress.txt'), 'utf8')).toBe('pod-1-work-preserved\n')

    // Pod #2 runs agy-cli on the SAME durable PVC checkout and completes without resetting the checkout.
    const exit2 = await runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: payloadPath },
        artifacts: { statusPath: statusPath2, resultPath: resultPath2, logPath: logPath2 },
      },
      { cwd: gitFixture.checkoutDir, binaryPath: mockAgyPath, adcAuth: false },
      {
        runCommand: gitFixture.runner,
        sharedCachePath: gitFixture.cacheDir,
        env: { HOME: gitFixture.rootDir, PATH: process.env.PATH },
        publishTelemetry: async () => undefined,
      },
    )
    expect(exit2).toBe(0)
    expect(await readFile(join(gitFixture.checkoutDir, 'pod-2-finished.txt'), 'utf8')).toBe('done\n')
    expect(JSON.parse(await readFile(statusPath2, 'utf8'))).toMatchObject({
      status: 'succeeded',
      adapter: 'agy-cli',
    })
    expect(JSON.parse(await readFile(resultPath2, 'utf8'))).toMatchObject({
      responseText: 'replacement runner completed from preserved checkout',
    })

    const invocations = (await readFile(join(gitFixture.checkoutDir, '.agy-invocations.ndjson'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(invocations).toHaveLength(2)
    expect(invocations[0]?.isReplacement).toBe(false)
    expect(invocations[1]?.isReplacement).toBe(true)
  })

  it('fences a tampered durable workspace on replacement and never attributes Pod #1 output to an evicted Pod #2', async () => {
    const gitFixture = await createAcceptanceGitFixture()
    onTestFinished(() => gitFixture.cleanup())
    process.env.AGENTS_DURABLE_WORKSPACE = gitFixture.checkoutDir
    process.env.GIT_ASKPASS = process.execPath

    const payload = { vcs: { repository: 'proompteng/lab', headBranch: 'codex/tamper', writeEnabled: true } }
    const reportStartupPhase = () => undefined
    await prepareRunnerWorkspace(
      { cwd: gitFixture.checkoutDir },
      payload,
      gitFixture.runner,
      gitFixture.cacheDir,
      reportStartupPhase,
    )

    // Tamper with .git by planting a symlinked ref inside .git/refs/heads.
    const outsideTarget = join(gitFixture.rootDir, 'escaped-ref')
    await writeFile(outsideTarget, 'deadbeef\n')
    await mkdir(join(gitFixture.checkoutDir, '.git/refs/heads'), { recursive: true })
    await symlink(outsideTarget, join(gitFixture.checkoutDir, '.git/refs/heads/poison'))
    await writeFile(join(gitFixture.checkoutDir, '.git/HEAD'), 'ref: refs/heads/poison\n')

    await expect(
      prepareRunnerWorkspace(
        { cwd: gitFixture.checkoutDir },
        payload,
        gitFixture.runner,
        gitFixture.cacheDir,
        reportStartupPhase,
      ),
    ).rejects.toThrow(/unsafe git metadata/i)

    // Eviction attribution: observeJobRunner never attributes Pod #1's stale status to a newer evicted Pod #2.
    const kubeFixture = createAcceptanceKubeFixture()
    const jobUid = 'job-uid-evict-attr'
    kubeFixture.seedJobPod({
      podName: 'run-job-pod-1',
      podUid: 'pod-1-uid',
      jobName: 'run-job',
      jobUid,
      serviceAccountName: 'codex-runner',
      phase: 'Failed',
      startTime: '2026-12-13T21:00:05.000Z',
      terminationMessage: JSON.stringify({ status: 'failed', error: 'pod-1 stale error' }),
    })
    kubeFixture.seedJobPod({
      podName: 'run-job-pod-2',
      podUid: 'pod-2-uid',
      jobName: 'run-job',
      jobUid,
      serviceAccountName: 'codex-runner',
      phase: 'Failed',
      startTime: '2026-12-13T21:01:05.000Z',
      evictedReason: 'Evicted',
    })

    const observed = await observeJobRunner(kubeFixture.kube, ACCEPTANCE_NAMESPACE, 'run-job', 'Failed')
    expect(observed.podFailure).toEqual({ reason: 'Evicted', message: 'Pod evicted via DisruptionTarget' })
    expect(observed.status).toBeNull()
    expect(asRecord(observed.status)?.error).toBeUndefined()
  })
})
