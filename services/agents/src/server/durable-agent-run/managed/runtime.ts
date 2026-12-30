import { hashAgentRunImmutableSpec } from '../../agents-controller/immutable-spec'
import { makeName } from '../../agents-controller/job-runtime'
import { buildRuntimeRef, type RuntimeRef } from '../../agents-controller/runtime-resources'
import type { Db } from '../../db'
import { type KubernetesClient } from '../../kube-types'
import { asRecord, asString, readNested } from '../../primitives'
import type { AgentProviderAuthorizer } from '../../provider-auth/ofz-client'
import { readNamespaceArtifactStorage } from '../../run-artifact-storage'
import { RESTATE_EXECUTION_MODE } from '../launch'
import { ensureRunWorkspace } from '../workspace'
import { createManagedAuthorityVerifier } from './authority'
import { createS3ManagedCheckpointStore, type ManagedCheckpointStore } from './checkpoint-store'
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_RECONCILIATION_WAIT_MS,
  deriveRunInputCheckpointRefId,
  managedExecutionLimitsSchema,
  type ManagedRunInput,
} from './contracts'
import { sendManagedExecution } from './control-client'
import {
  createKubernetesWorkspaceFenceAuthority,
  createManagedExecutionExecutor,
  type ManagedExecutionBackend,
} from './executor'
import { createKubernetesManagedProviderRegistry, type NativeManagedToolDefinition } from './native-providers'
import {
  createPostgresManagedApprovalStore,
  createPostgresManagedGenerationStore,
  createPostgresManagedOperationLedger,
} from './postgres-store'
import type { ManagedProviderAdapter, ManagedRunInputBody } from './provider-adapter'

export const MANAGED_EXECUTION_ENABLED_ENV = 'AGENTS_MANAGED_EXECUTION_ENABLED'

export const isManagedExecutionEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[MANAGED_EXECUTION_ENABLED_ENV]?.trim().toLowerCase() === 'true'

export const isManagedRestateRun = (run: Record<string, unknown>): boolean =>
  readNested(run, ['spec', 'runtime', 'type']) === 'job' &&
  readNested(run, ['spec', 'runtime', 'config', 'execution']) === RESTATE_EXECUTION_MODE &&
  readNested(run, ['spec', 'runtime', 'config', 'managed']) === true

export const createNamespaceS3ManagedCheckpointStore = ({
  kube,
  env = process.env,
  fetch: fetchImpl = fetch,
  now = () => new Date(),
}: {
  kube: Pick<KubernetesClient, 'get'>
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
}): ManagedCheckpointStore =>
  createS3ManagedCheckpointStore({
    resolveConfig: (namespace) => readNamespaceArtifactStorage(kube, namespace, env),
    fetch: fetchImpl,
    now,
  })

export type DefaultManagedExecutionBackendOptions = {
  kube: Pick<KubernetesClient, 'get'>
  db: Db
  namespaces: readonly string[]
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  now?: () => Date
  runMigrations?: boolean
  providerAuthorizer?: AgentProviderAuthorizer
  staticAdapters?: readonly ManagedProviderAdapter[]
  tools?: readonly NativeManagedToolDefinition[]
  checkpoints?: ManagedCheckpointStore
}

/**
 * Assembles the production privileged ManagedExecutionBackend backed by:
 * - PostgreSQL ManagedGenerationStore, ManagedOperationLedger, and ManagedApprovalStore
 * - SigV4 S3 run-scoped ManagedCheckpointStore with SHA-256 readback
 * - Kubernetes RWOP workspace PVC + immutable specHash fence authority
 * - Live Kubernetes + Ofz ManagedAuthorityVerifier
 * - Dynamic Kubernetes-backed native ManagedProviderRegistry
 */
export const createDefaultManagedExecutionBackend = (
  options: DefaultManagedExecutionBackendOptions,
): {
  backend: ManagedExecutionBackend
  generations: ReturnType<typeof createPostgresManagedGenerationStore>
  ledger: ReturnType<typeof createPostgresManagedOperationLedger>
  approvals: ReturnType<typeof createPostgresManagedApprovalStore>
  checkpoints: ManagedCheckpointStore
} => {
  const storeOpts = { runMigrations: options.runMigrations ?? true, now: options.now }
  const generations = createPostgresManagedGenerationStore(options.db, storeOpts)
  const ledger = createPostgresManagedOperationLedger(options.db, storeOpts)
  const approvals = createPostgresManagedApprovalStore(options.db, storeOpts)
  const checkpoints =
    options.checkpoints ??
    createNamespaceS3ManagedCheckpointStore({
      kube: options.kube,
      env: options.env,
      fetch: options.fetch,
      now: options.now,
    })
  const fence = createKubernetesWorkspaceFenceAuthority({
    kube: options.kube,
    namespaces: options.namespaces,
    generations,
  })
  const authority = createManagedAuthorityVerifier({
    kube: options.kube,
    namespaces: options.namespaces,
    providerAuthorizer: options.providerAuthorizer,
    approvalStore: approvals,
    now: options.now,
  })
  const providers = createKubernetesManagedProviderRegistry({
    kube: options.kube,
    namespaces: options.namespaces,
    staticAdapters: options.staticAdapters,
    tools: options.tools,
    fetch: options.fetch,
  })
  const backend = createManagedExecutionExecutor({
    checkpoints,
    ledger,
    providers,
    fence,
    authority,
    approvals,
  })
  return { backend, generations, ledger, approvals, checkpoints }
}

const resolveManagedTask = (implementation: Record<string, unknown>, parameters: Record<string, string>): string => {
  const candidates = [implementation.text, implementation.summary, parameters.prompt, parameters.task]
  for (const candidate of candidates) {
    const text = asString(candidate)?.trim()
    if (text) return text
  }
  return JSON.stringify(implementation)
}

/**
 * Launches a managed step-level durable AgentRun:
 * 1. Binds the single-writer RWOP workspace PVC (`ensureRunWorkspace`).
 * 2. Stores private prompt/systemPrompt/parameters strictly in access-controlled S3 (`run_input`).
 * 3. Initializes attemptGeneration=1 in PostgreSQL ManagedGenerationStore.
 * 4. Sends ONLY opaque metadata and `CheckpointRef` to `ManagedAgentRunExecution` in Restate.
 */
export const launchManagedAgentRun = async (input: {
  kube: Pick<KubernetesClient, 'get' | 'createManifest'>
  db: Db
  agentRun: Record<string, unknown>
  provider: Record<string, unknown>
  implementation: Record<string, unknown>
  namespace: string
  parameters: Record<string, string>
  runtimeConfig: Record<string, unknown>
  systemPrompt?: string | null
  specHash?: string | null
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  checkpoints?: ManagedCheckpointStore
  runMigrations?: boolean
}): Promise<RuntimeRef> => {
  const metadata = asRecord(input.agentRun.metadata) ?? {}
  const runName = asString(metadata.name)
  const runUid = asString(metadata.uid)
  const providerName = asString(readNested(input.provider, ['metadata', 'name']))
  if (!runName || !runUid || !providerName) {
    throw new Error('Managed durable execution requires AgentRun name, UID, and resolved AgentProvider')
  }

  const workspace = await ensureRunWorkspace(input.kube, input.agentRun)
  const specHash = asString(input.specHash) ?? hashAgentRunImmutableSpec(input.agentRun)
  const scope = { namespace: input.namespace, name: runName, uid: runUid }
  const checkpoints =
    input.checkpoints ??
    createNamespaceS3ManagedCheckpointStore({
      kube: input.kube,
      env: input.env,
      fetch: input.fetch,
    })

  const runInputBody: ManagedRunInputBody = {
    task: resolveManagedTask(input.implementation, input.parameters),
    ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt } : {}),
    ...(Object.keys(input.parameters).length > 0 ? { parameters: input.parameters } : {}),
  }
  const initialInputRef = await checkpoints.put(scope, {
    refId: deriveRunInputCheckpointRefId(runUid, specHash),
    kind: 'run_input',
    payload: runInputBody,
  })

  const rawLimits = asRecord(input.runtimeConfig.managedLimits) ?? {}
  const limits = managedExecutionLimitsSchema.parse({
    maxSteps: typeof rawLimits.maxSteps === 'number' ? rawLimits.maxSteps : 25,
    maxToolCalls: typeof rawLimits.maxToolCalls === 'number' ? rawLimits.maxToolCalls : 100,
    approvalTimeoutMs:
      typeof rawLimits.approvalTimeoutMs === 'number' ? rawLimits.approvalTimeoutMs : DEFAULT_APPROVAL_TIMEOUT_MS,
    reconciliationWaitMs:
      typeof rawLimits.reconciliationWaitMs === 'number'
        ? rawLimits.reconciliationWaitMs
        : DEFAULT_RECONCILIATION_WAIT_MS,
  })

  const managedInput: ManagedRunInput = {
    namespace: input.namespace,
    name: runName,
    uid: runUid,
    workspaceUid: workspace.uid,
    attemptGeneration: 1,
    provider: providerName,
    specHash,
    initialInputRef,
    limits,
  }
  const restateInvocationId = await sendManagedExecution(managedInput, {
    ingressUrl: input.env?.AGENTS_RESTATE_INGRESS_URL,
    fetch: input.fetch,
  })

  const generations = createPostgresManagedGenerationStore(input.db, {
    runMigrations: input.runMigrations ?? true,
  })
  await generations.initializeGeneration({
    agentRunUid: runUid,
    invocationId: restateInvocationId,
    generation: 1,
  })

  return buildRuntimeRef('job', makeName(runName, 'managed'), input.namespace, {
    uid: runUid,
    workspaceUid: workspace.uid,
    restateInvocationId,
    attemptGeneration: 1,
    inputDigest: specHash,
    managed: true,
    initialInputRefId: initialInputRef.refId,
  })
}
