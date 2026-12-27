import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

import { STEERING_AUDIENCE } from '../../../steering/schema'
import { limitAgentRunStatusArtifacts } from '../../agents-controller/agentrun-artifacts'
import { sha256Hex, stableJsonStringifyForHash } from '../../agents-controller/template-hash'
import { readRetainedRunLogs } from '../../retained-run-logs'
import { verifySteeringRunner } from '../../v1/steering-auth'
import * as launchModule from '../launch'
import * as reconcileModule from '../reconcile'
import * as workflowModule from '../workflow'
import {
  ACCEPTANCE_ARTIFACTS_BUCKET,
  ACCEPTANCE_ARTIFACTS_ENDPOINT,
  ACCEPTANCE_NAMESPACE,
  createAcceptanceArtifactStoreFixture,
  createAcceptanceKubeFixture,
  RUN_API_VERSION,
} from './harness'

export type DurableOperationIdentity = {
  agentRunUid: string
  logicalOperationId: string
  canonicalInputDigest: string
}

export type DurableWriterFence = {
  workspaceUid: string
  attemptGeneration: number
  podUid: string
}

export type DurableStepResultRef = {
  opaqueRef: string
  sha256: string
  bytes: number
  accessControlled: true
}

export const computeCanonicalInputDigest = (input: unknown): string => sha256Hex(stableJsonStringifyForHash(input))

export const buildReplayIdentityKey = (agentRunUid: string, logicalOperationId: string): string => {
  const uid = agentRunUid.trim()
  const opId = logicalOperationId.trim()
  if (!uid || !opId) {
    throw new Error('Replay identity requires non-empty agentRunUid and logicalOperationId')
  }
  return `${uid}:${opId}`
}

export type IntegrationHookId =
  | 'logical-step-operation-replay-identity'
  | 'writer-attempt-generation-and-workspace-fencing'
  | 'retained-result-readback-digest-verification'
  | 'provider-step-indeterminate-write-guard'
  | 'exec-adapter-durable-workspace-and-steering'
  | 'runtime-ref-attempt-generation'

export type IntegrationHookProbeResult = {
  id: IntegrationHookId
  status: 'implemented' | 'missing'
  owningBoundary: string
  requirement: string
  observableEvidence: string
}

export type DurableIntegrationReport = {
  hooks: IntegrationHookProbeResult[]
  missing: IntegrationHookProbeResult[]
  readyForIntegration: boolean
}

export class DurableIntegrationGateError extends Error {
  readonly missingHooks: readonly IntegrationHookProbeResult[]

  constructor(missingHooks: readonly IntegrationHookProbeResult[]) {
    const details = missingHooks
      .map((hook) => `  - [${hook.id}] (${hook.owningBoundary}): ${hook.observableEvidence}`)
      .join('\n')
    super(`Durable AgentRun integration gate failed: ${missingHooks.length} required hook(s) missing:\n${details}`)
    this.name = 'DurableIntegrationGateError'
    this.missingHooks = missingHooks
  }
}

export const isStrictIntegrationGateEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.AGENTS_DURABLE_INTEGRATION_STRICT === '1' || env.AGENTS_DURABLE_INTEGRATION_STRICT === 'true'

export const assertIntegrationGateReady = (report: DurableIntegrationReport): void => {
  if (!report.readyForIntegration || report.missing.length > 0) {
    throw new DurableIntegrationGateError(report.missing)
  }
}

const hasAnyExport = (mod: Record<string, unknown>, names: readonly string[]) =>
  names.some((name) => typeof mod[name] === 'function' || typeof mod[name] === 'object')

export const probeDurableIntegrationHooks = async (): Promise<DurableIntegrationReport> => {
  const hooks: IntegrationHookProbeResult[] = []

  // 1. Logical step/operation replay identity beyond whole-run AgentRunExecution/<uid>
  const hasStepReplayExport =
    hasAnyExport(workflowModule as Record<string, unknown>, [
      'durableOperationIdentitySchema',
      'executeDurableStep',
      'buildDurableOperationKey',
    ]) ||
    hasAnyExport(reconcileModule as Record<string, unknown>, ['reconcileOperation', 'recordStepOperation']) ||
    hasAnyExport(launchModule as Record<string, unknown>, ['buildOperationReplayIdentity'])
  hooks.push({
    id: 'logical-step-operation-replay-identity',
    status: hasStepReplayExport ? 'implemented' : 'missing',
    owningBoundary: 'services/agents/src/server/durable-agent-run/{workflow,reconcile,launch}.ts',
    requirement:
      'Use AgentRun UID + logical step/operation ID for replay identity and bind canonical input digest for conflict detection.',
    observableEvidence: hasStepReplayExport
      ? 'Durable step/operation replay exports are present on durable-agent-run.'
      : `AgentRunExecution currently keys only whole-run activation by AgentRun UID (ctx.key) + Restate invocationId; exported symbols (${Object.keys(workflowModule).join(', ')}) do not include a logical step/operation replay identity or per-step canonical input digest hook.`,
  })

  // 2. Live writer fencing by workspace UID and attempt generation (empirical test against verifySteeringRunner)
  {
    const fixture = createAcceptanceKubeFixture()
    const runUid = randomUUID()
    const jobUid = 'job-fence-probe-uid'
    const jobName = 'fence-probe-job'
    fixture.seed({
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: ACCEPTANCE_NAMESPACE,
        uid: jobUid,
        ownerReferences: [{ apiVersion: RUN_API_VERSION, kind: 'AgentRun', name: 'fence-probe', uid: runUid }],
      },
    })
    fixture.seedJobPod({
      podName: 'fence-probe-pod-1',
      podUid: 'pod-1-uid',
      jobName,
      jobUid,
      serviceAccountName: 'runner',
      phase: 'Running',
    })
    fixture.seedJobPod({
      podName: 'fence-probe-pod-2',
      podUid: 'pod-2-uid',
      jobName,
      jobUid,
      serviceAccountName: 'runner',
      phase: 'Running',
    })

    const run = {
      identity: { name: 'fence-probe', namespace: ACCEPTANCE_NAMESPACE, uid: runUid },
      status: {
        phase: 'Running',
        runtimeRef: {
          type: 'job',
          name: jobName,
          namespace: ACCEPTANCE_NAMESPACE,
          uid: jobUid,
          workspaceUid: 'pvc-uid-expected',
          attemptGeneration: 2,
        },
      },
    }
    const makeReview = (podName: string, podUid: string) => ({
      authenticated: true,
      error: null,
      username: `system:serviceaccount:${ACCEPTANCE_NAMESPACE}:runner`,
      groups: [`system:serviceaccounts:${ACCEPTANCE_NAMESPACE}`],
      audiences: [STEERING_AUDIENCE],
      extra: {
        'authentication.kubernetes.io/pod-name': [podName],
        'authentication.kubernetes.io/pod-uid': [podUid],
      },
    })

    let bothConcurrentPodsAccepted = false
    try {
      const pod1 = await verifySteeringRunner(makeReview('fence-probe-pod-1', 'pod-1-uid'), fixture.kube, run, runUid)
      const pod2 = await verifySteeringRunner(makeReview('fence-probe-pod-2', 'pod-2-uid'), fixture.kube, run, runUid)
      bothConcurrentPodsAccepted = pod1 === 'pod-1-uid' && pod2 === 'pod-2-uid'
    } catch {
      bothConcurrentPodsAccepted = false
    }

    hooks.push({
      id: 'writer-attempt-generation-and-workspace-fencing',
      status: bothConcurrentPodsAccepted ? 'missing' : 'implemented',
      owningBoundary: 'services/agents/src/server/v1/{steering-auth,runner-artifacts}.ts',
      requirement: 'Fence live writers by workspace UID and attempt generation in addition to Job UID and Pod UID.',
      observableEvidence: bothConcurrentPodsAccepted
        ? 'verifySteeringRunner accepted two concurrently Running Pods (pod-1-uid and pod-2-uid) under the same Job UID without validating workspaceUid or attemptGeneration.'
        : 'verifySteeringRunner fenced concurrent or unpinned writer pods using workspaceUid/attemptGeneration.',
    })
  }

  // 3. Retained result/log readback digest verification & status artifact digest retention
  {
    const kubeFixture = createAcceptanceKubeFixture()
    const s3 = createAcceptanceArtifactStoreFixture({
      accessKey: kubeFixture.artifactAccessKey,
      bucket: ACCEPTANCE_ARTIFACTS_BUCKET,
      endpoint: ACCEPTANCE_ARTIFACTS_ENDPOINT,
    })
    const runUid = randomUUID()
    const key = `agentruns/${ACCEPTANCE_NAMESPACE}/digest-probe/${runUid}/runner.log`
    const originalBody = 'line 1\nverified runner output\n'
    const originalSha = sha256Hex(originalBody)
    s3.objects.set(key, Buffer.from(originalBody, 'utf8'))
    s3.corruptNextReadOnce()

    const statusArtifactsAfterLimit = limitAgentRunStatusArtifacts(
      [
        {
          name: 'runner-log',
          key,
          url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${key}`,
          sha256: originalSha,
          bytes: Buffer.byteLength(originalBody),
          verifiedReadback: true,
        },
      ],
      { maxEntries: 50, strict: true, urlMaxLength: 2048 },
    )
    const statusPreservesDigest = statusArtifactsAfterLimit.artifacts[0]?.sha256 === originalSha

    let readbackDetectedCorruption = false
    try {
      await readRetainedRunLogs({
        record: {
          id: randomUUID(),
          agentName: 'codex-agent',
          deliveryId: randomUUID(),
          provider: 'job',
          status: 'Succeeded',
          externalRunId: 'digest-probe',
          payload: {
            request: { namespace: ACCEPTANCE_NAMESPACE },
            resource: {
              metadata: { name: 'digest-probe', namespace: ACCEPTANCE_NAMESPACE, uid: runUid },
              status: {
                artifacts: [{ name: 'runner-log', key, url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${key}` }],
                runner: {
                  telemetry: { podName: 'digest-probe-pod' },
                  artifacts: {
                    outputArtifacts: [
                      {
                        name: 'runner-log',
                        key,
                        url: `s3://${ACCEPTANCE_ARTIFACTS_BUCKET}/${key}`,
                        sha256: originalSha,
                        bytes: Buffer.byteLength(originalBody),
                        verifiedReadback: true,
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        name: 'digest-probe',
        namespace: ACCEPTANCE_NAMESPACE,
        kube: kubeFixture.kube,
        env: {
          AGENTS_ARTIFACTS_ENDPOINT: ACCEPTANCE_ARTIFACTS_ENDPOINT,
          AGENTS_ARTIFACTS_BUCKET: ACCEPTANCE_ARTIFACTS_BUCKET,
          AGENTS_CONTROLLER_NAMESPACES: ACCEPTANCE_NAMESPACE,
        },
        fetch: s3.fetchImpl,
        tailLines: 50,
        pod: null,
        container: null,
      })
      readbackDetectedCorruption = false
    } catch {
      readbackDetectedCorruption = true
    }

    const fullyImplemented = readbackDetectedCorruption && statusPreservesDigest
    hooks.push({
      id: 'retained-result-readback-digest-verification',
      status: fullyImplemented ? 'implemented' : 'missing',
      owningBoundary:
        'services/agents/src/server/{retained-run-logs,relay/service,agents-controller/agentrun-artifacts}.ts',
      requirement:
        'Retain SHA-256 digests on result references and verify readback digest on recovery (fail closed on corruption).',
      observableEvidence: fullyImplemented
        ? 'readRetainedRunLogs rejected corrupted bytes against receipt.sha256 and limitAgentRunStatusArtifacts retained digest metadata.'
        : `readRetainedRunLogs returned corrupted S3 bytes without checking receipt.sha256 (detected=${String(readbackDetectedCorruption)}); limitAgentRunStatusArtifacts stripped sha256 from status.artifacts (preserved=${String(statusPreservesDigest)}).`,
    })
  }

  // 4. Provider step indeterminate-outcome write guard
  {
    const hasWriteGuard =
      hasAnyExport(workflowModule as Record<string, unknown>, [
        'reserveWriteOperation',
        'reconcileIndeterminateWrite',
      ]) ||
      hasAnyExport(reconcileModule as Record<string, unknown>, ['reserveWriteOperation', 'reconcileIndeterminateWrite'])
    hooks.push({
      id: 'provider-step-indeterminate-write-guard',
      status: hasWriteGuard ? 'implemented' : 'missing',
      owningBoundary: 'services/agents/src/server/durable-agent-run/ + services/agents/src/runner/',
      requirement:
        'Never blindly repeat a side-effecting provider step or external write after an unknown outcome across replacement runners.',
      observableEvidence: hasWriteGuard
        ? 'Pre-write reservation and unknown-outcome reconciliation hooks are exported.'
        : 'Job-unsuspend CAS (reconcileExecution) and Relay start_run (SubmissionStore) guard control-plane writes, but no durable pre-write step reservation hook exists for provider-level external writes across Pod evictions.',
    })
  }

  // 5. Exec adapter durable checkout & steering parity
  {
    const runnerEntrypointSource = await readFile(
      new URL('../../../../scripts/codex/agent-runner.ts', import.meta.url),
      'utf8',
    )
    const execHasDurableWorkspace = runnerEntrypointSource.includes('prepareRunnerWorkspace')
    const execHasSteering = runnerEntrypointSource.includes('createRunnerSteering')
    const ready = execHasDurableWorkspace && execHasSteering
    hooks.push({
      id: 'exec-adapter-durable-workspace-and-steering',
      status: ready ? 'implemented' : 'missing',
      owningBoundary: 'services/agents/scripts/codex/agent-runner.ts',
      requirement:
        'Provider-agnostic durable workspace verification and steering across codex-app-server, agy-cli, and exec adapters.',
      observableEvidence: ready
        ? 'scripts/codex/agent-runner.ts integrates both prepareRunnerWorkspace and createRunnerSteering for exec adapters.'
        : `codex-app-server and agy-cli share prepareRunnerWorkspace (AGENTS_DURABLE_WORKSPACE) and createRunnerSteering, whereas runExecAdapter in scripts/codex/agent-runner.ts does not invoke prepareRunnerWorkspace (${String(execHasDurableWorkspace)}) or createRunnerSteering (${String(execHasSteering)}).`,
    })
  }

  // 6. Attempt generation on Job annotations and AgentRun status.runtimeRef
  {
    const sampleRef = launchModule.durableJobReference({
      metadata: {
        annotations: {
          [launchModule.RESTATE_INVOCATION]: 'inv_probe',
          [launchModule.WORKSPACE_UID]: 'pvc-uid-probe',
          'agents.proompteng.ai/attempt-generation': '2',
        },
      },
    }) as Record<string, unknown>
    const carriesAttemptGeneration = typeof sampleRef.attemptGeneration === 'number'
    hooks.push({
      id: 'runtime-ref-attempt-generation',
      status: carriesAttemptGeneration ? 'implemented' : 'missing',
      owningBoundary: 'services/agents/src/server/durable-agent-run/{launch,reconcile}.ts',
      requirement: 'Carry monotonic attempt generation in durable Job metadata and AgentRun status.runtimeRef.',
      observableEvidence: carriesAttemptGeneration
        ? 'durableJobReference extracts attemptGeneration alongside restateInvocationId and workspaceUid.'
        : `durableJobReference returned keys [${Object.keys(sampleRef).join(', ')}] and omitted attemptGeneration.`,
    })
  }

  const missing = hooks.filter((hook) => hook.status === 'missing')
  return {
    hooks,
    missing,
    readyForIntegration: missing.length === 0,
  }
}
