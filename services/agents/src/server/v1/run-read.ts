import { Context, Data, Effect, Layer } from 'effect'

import { projectAgentRun, terminalPhase } from '../agent-run-projection'
import { errorResponse, okResponse } from '../http'
import { withRunnerTelemetry } from '../runner-telemetry'
import { createKubernetesClient, type KubernetesClient, RESOURCE_MAP } from '../kube-types'
import { asRecord, asString, normalizeNamespace, readNested } from '../primitives'

import type { AgentRunRecord } from './agent-run-store'

type Timestamp = string | Date

export type OrchestrationRunRecord = {
  id: string
  orchestrationName: string
  deliveryId: string
  provider: string
  status: string
  externalRunId: string | null
  payload: Record<string, unknown>
  createdAt?: Timestamp
  updatedAt?: Timestamp
}

export type AgentRunDetailsUpdate = {
  id: string
  status: string
  externalRunId?: string | null
  payload?: Record<string, unknown>
}

export type RunLookupRecord =
  | { kind: 'agent'; record: AgentRunRecord }
  | { kind: 'orchestration'; record: OrchestrationRunRecord }

export type RunReadApiStore = {
  ready: Promise<unknown>
  close: () => Promise<unknown>
  getAgentRunById: (id: string) => Promise<AgentRunRecord | null>
  updateAgentRunDetails: (input: AgentRunDetailsUpdate) => Promise<AgentRunRecord | null>
  getRunById: (id: string) => Promise<RunLookupRecord | null>
  updateOrchestrationRunDetails: (input: AgentRunDetailsUpdate) => Promise<OrchestrationRunRecord | null>
}

export type RunReadApiDependencies = {
  storeFactory: () => RunReadApiStore
  kubeClient?: KubernetesClient
  kubeClientFactory?: () => KubernetesClient
  defaultNamespace?: string
  requireLeaderForMutation?: () => Response | null
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
}

type RunReadStorageOperation =
  | 'open-store'
  | 'store-ready'
  | 'read-agent-run'
  | 'read-run'
  | 'update-agent-run'
  | 'update-orchestration-run'

type RunReadKubeOperation = 'create-client' | 'get-resource' | 'delete-resource' | 'read-telemetry'

type RunReadResourceKind = 'AgentRun' | 'OrchestrationRun'

export class RunReadStorageError extends Data.TaggedError('RunReadStorageError')<{
  readonly operation: RunReadStorageOperation
  readonly cause: unknown
}> {}

export class RunReadKubeError extends Data.TaggedError('RunReadKubeError')<{
  readonly operation: RunReadKubeOperation
  readonly resource: string
  readonly name?: string
  readonly namespace: string
  readonly cause: unknown
}> {}

export class RunReadNotFoundError extends Data.TaggedError('RunReadNotFoundError')<{
  readonly kind: 'AgentRun' | 'Run'
  readonly id: string
}> {}

export class RunReadConflictError extends Data.TaggedError('RunReadConflictError')<{
  readonly message: string
}> {}

export type RunReadError = RunReadStorageError | RunReadKubeError | RunReadNotFoundError | RunReadConflictError

type RunReadStoreServiceDefinition = {
  readonly open: Effect.Effect<RunReadApiStore, RunReadStorageError>
  readonly ready: (store: RunReadApiStore) => Effect.Effect<void, RunReadStorageError>
  readonly getAgentRunById: (
    store: RunReadApiStore,
    id: string,
  ) => Effect.Effect<AgentRunRecord | null, RunReadStorageError>
  readonly getRunById: (
    store: RunReadApiStore,
    id: string,
  ) => Effect.Effect<RunLookupRecord | null, RunReadStorageError>
  readonly updateAgentRunDetails: (
    store: RunReadApiStore,
    input: AgentRunDetailsUpdate,
  ) => Effect.Effect<AgentRunRecord | null, RunReadStorageError>
  readonly updateOrchestrationRunDetails: (
    store: RunReadApiStore,
    input: AgentRunDetailsUpdate,
  ) => Effect.Effect<OrchestrationRunRecord | null, RunReadStorageError>
  readonly close: (store: RunReadApiStore) => Effect.Effect<void>
}

type RunReadKubernetesServiceDefinition = {
  readonly readTelemetry: (
    kube: KubernetesClient,
    resource: Record<string, unknown>,
    namespace: string,
  ) => Effect.Effect<Record<string, unknown>, RunReadKubeError>
  readonly client: (namespace: string) => Effect.Effect<KubernetesClient, RunReadKubeError>
  readonly getResource: (
    kube: KubernetesClient,
    kind: RunReadResourceKind,
    name: string,
    namespace: string,
  ) => Effect.Effect<Record<string, unknown> | null, RunReadKubeError>
  readonly deleteAgentRun: (
    kube: KubernetesClient,
    name: string,
    namespace: string,
    uid: string,
  ) => Effect.Effect<Record<string, unknown> | null, RunReadKubeError>
}

export class RunReadStoreService extends Context.Service<RunReadStoreService, RunReadStoreServiceDefinition>()(
  'agents/RunReadStoreService',
) {}

export class RunReadKubernetesService extends Context.Service<
  RunReadKubernetesService,
  RunReadKubernetesServiceDefinition
>()('agents/RunReadKubernetesService') {}

type RunReadServices = RunReadStoreService | RunReadKubernetesService

const extractStatusPhase = (resource: Record<string, unknown>) => {
  const status = asRecord(resource.status)
  return asString(status?.phase)
}

const toErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const describeRunReadError = (error: RunReadError) => {
  if (error instanceof RunReadConflictError) return error.message
  if (error instanceof RunReadNotFoundError) return `${error.kind} not found`
  if (error instanceof RunReadStorageError)
    return `run read storage ${error.operation} failed: ${toErrorMessage(error.cause)}`
  if (error instanceof RunReadKubeError) {
    return `kubernetes ${error.operation} failed for ${error.resource}${
      error.name ? `/${error.name}` : ''
    } in namespace ${error.namespace}: ${toErrorMessage(error.cause)}`
  }
  return toErrorMessage(error)
}

export const runReadStatus = (error: RunReadError) => {
  if (error instanceof RunReadConflictError) return 409
  if (error instanceof RunReadNotFoundError) return 404
  if (error instanceof RunReadStorageError && toErrorMessage(error.cause).includes('DATABASE_URL')) return 503
  return 500
}

const resolveResourceNamespace = (payload: Record<string, unknown>, fallbackNamespace: string) =>
  asString(readNested(payload, ['resource', 'metadata', 'namespace'])) ??
  asString(readNested(payload, ['request', 'namespace'])) ??
  fallbackNamespace

const getKubeClient = (deps: Pick<RunReadApiDependencies, 'kubeClient' | 'kubeClientFactory'>) =>
  deps.kubeClient ?? deps.kubeClientFactory?.() ?? createKubernetesClient()

const storeEffect = <A>(
  operation: RunReadStorageOperation,
  run: () => Promise<A>,
): Effect.Effect<A, RunReadStorageError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RunReadStorageError({ operation, cause }),
  })

const kubeEffect = <A>(
  operation: RunReadKubeOperation,
  resource: string,
  namespace: string,
  run: () => Promise<A>,
  name?: string,
): Effect.Effect<A, RunReadKubeError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RunReadKubeError({ operation, resource, name, namespace, cause }),
  })

const closeStoreEffect = (store: RunReadApiStore) =>
  Effect.tryPromise({
    try: () => store.close(),
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.void))

export const makeRunReadStoreService = (
  storeFactory: RunReadApiDependencies['storeFactory'],
): RunReadStoreServiceDefinition => ({
  open: Effect.try({
    try: () => storeFactory(),
    catch: (cause) => new RunReadStorageError({ operation: 'open-store', cause }),
  }),
  ready: (store) => storeEffect('store-ready', () => Promise.resolve(store.ready).then(() => undefined)),
  getAgentRunById: (store, id) => storeEffect('read-agent-run', () => store.getAgentRunById(id)),
  getRunById: (store, id) => storeEffect('read-run', () => store.getRunById(id)),
  updateAgentRunDetails: (store, input) => storeEffect('update-agent-run', () => store.updateAgentRunDetails(input)),
  updateOrchestrationRunDetails: (store, input) =>
    storeEffect('update-orchestration-run', () => store.updateOrchestrationRunDetails(input)),
  close: closeStoreEffect,
})

export const makeRunReadLayer = (deps: RunReadApiDependencies) =>
  Layer.mergeAll(
    Layer.succeed(RunReadStoreService, makeRunReadStoreService(deps.storeFactory)),
    Layer.succeed(RunReadKubernetesService, {
      readTelemetry: (kube, resource, namespace) =>
        kubeEffect('read-telemetry', 'runner-telemetry', namespace, () =>
          withRunnerTelemetry(kube, resource, namespace, { env: deps.env, fetch: deps.fetch }),
        ),
      client: (namespace) =>
        Effect.try({
          try: () => getKubeClient(deps),
          catch: (cause) =>
            new RunReadKubeError({
              operation: 'create-client',
              resource: 'kubernetes-client',
              namespace,
              cause,
            }),
        }),
      getResource: (kube, kind, name, namespace) =>
        kubeEffect(
          'get-resource',
          RESOURCE_MAP[kind],
          namespace,
          () => kube.get(RESOURCE_MAP[kind], name, namespace),
          name,
        ),
      deleteAgentRun: (kube, name, namespace, uid) =>
        kubeEffect(
          'delete-resource',
          RESOURCE_MAP.AgentRun,
          namespace,
          () => kube.delete(RESOURCE_MAP.AgentRun, name, namespace, { uid }),
          name,
        ),
    }),
  )

const refreshAgentRecordFromResourceEffect = (
  stores: RunReadStoreServiceDefinition,
  store: RunReadApiStore,
  record: AgentRunRecord,
  resource: Record<string, unknown> | null,
  telemetry?: { kube: KubernetesClient; namespace: string },
) =>
  Effect.gen(function* () {
    const decision = projectAgentRun(record, resource ? { kind: 'Observed', resource } : { kind: 'Missing' })
    if (decision.kind === 'Conflict') return yield* Effect.fail(new RunReadConflictError({ message: decision.message }))
    if (decision.kind === 'Retain') return { agentRun: record, resource }
    const kubernetes = yield* RunReadKubernetesService
    const observed =
      decision.kind === 'StatusOnly'
        ? null
        : resource && telemetry
          ? yield* kubernetes.readTelemetry(telemetry.kube, resource, telemetry.namespace)
          : resource
    const phase = decision.status
    const payload = observed ? { ...record.payload, resource: observed } : record.payload
    if (phase === record.status && JSON.stringify(payload) === JSON.stringify(record.payload))
      return { agentRun: record, resource: observed }

    const updated = yield* stores.updateAgentRunDetails(store, {
      id: record.id,
      status: phase,
      externalRunId: record.externalRunId,
      payload: observed ? payload : undefined,
    })
    if (!updated) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'AgentRun', id: record.id }))
    if (terminalPhase(phase) && terminalPhase(updated.status) && updated.status !== phase) {
      return yield* Effect.fail(new RunReadConflictError({ message: 'AgentRun terminal outcomes disagree' }))
    }
    return { agentRun: updated, resource: observed }
  })

const readAgentRun = (store: RunReadApiStore, record: AgentRunRecord, namespace: string) =>
  Effect.gen(function* () {
    const stores = yield* RunReadStoreService
    const kubernetes = yield* RunReadKubernetesService
    if (!record.externalRunId) return { agentRun: record, resource: null }
    const target = resolveResourceNamespace(record.payload, namespace)
    const kube = yield* kubernetes.client(target)
    const resource = yield* kubernetes.getResource(kube, 'AgentRun', record.externalRunId, target)
    return yield* refreshAgentRecordFromResourceEffect(stores, store, record, resource, { kube, namespace: target })
  })

export const getAgentRunWithServicesEffect = (
  id: string,
  namespace: string,
): Effect.Effect<
  { agentRun: AgentRunRecord; resource: Record<string, unknown> | null },
  RunReadError,
  RunReadServices
> =>
  Effect.gen(function* () {
    const stores = yield* RunReadStoreService

    return yield* Effect.acquireUseRelease(
      stores.open,
      (activeStore) =>
        Effect.gen(function* () {
          yield* stores.ready(activeStore)
          const record = yield* stores.getAgentRunById(activeStore, id)
          if (!record) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'AgentRun', id }))

          return yield* readAgentRun(activeStore, record, namespace)
        }),
      stores.close,
    )
  })

export const getRunWithServicesEffect = (
  id: string,
  namespace: string,
): Effect.Effect<
  {
    kind: RunLookupRecord['kind']
    run: AgentRunRecord | OrchestrationRunRecord
    resource: Record<string, unknown> | null
  },
  RunReadError,
  RunReadServices
> =>
  Effect.gen(function* () {
    const stores = yield* RunReadStoreService
    const kubernetes = yield* RunReadKubernetesService

    return yield* Effect.acquireUseRelease(
      stores.open,
      (activeStore) =>
        Effect.gen(function* () {
          yield* stores.ready(activeStore)
          const run = yield* stores.getRunById(activeStore, id)
          if (!run) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'Run', id }))

          if (run.kind === 'agent') {
            const { agentRun, resource } = yield* readAgentRun(activeStore, run.record, namespace)
            return { kind: run.kind, run: agentRun, resource }
          }

          const record = run.record
          if (!record.externalRunId) return { kind: run.kind, run: record, resource: null }
          const target = resolveResourceNamespace(record.payload, namespace)
          const kube = yield* kubernetes.client(target)
          const resource = yield* kubernetes.getResource(kube, 'OrchestrationRun', record.externalRunId, target)
          const phase = resource && extractStatusPhase(resource)
          if (!phase || phase === record.status) return { kind: run.kind, run: record, resource }
          const updated = yield* stores.updateOrchestrationRunDetails(activeStore, {
            id: record.id,
            status: phase,
            externalRunId: record.externalRunId,
            payload: { ...record.payload, resource },
          })
          if (!updated) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'Run', id }))
          return { kind: run.kind, run: updated, resource }
        }),
      stores.close,
    )
  })

export const getAgentRunEffect = (
  id: string,
  namespace: string,
  deps: RunReadApiDependencies,
): Effect.Effect<{ agentRun: AgentRunRecord; resource: Record<string, unknown> | null }, RunReadError> =>
  getAgentRunWithServicesEffect(id, namespace).pipe(Effect.provide(makeRunReadLayer(deps)))

export const getRunEffect = (
  id: string,
  namespace: string,
  deps: RunReadApiDependencies,
): Effect.Effect<
  {
    kind: RunLookupRecord['kind']
    run: AgentRunRecord | OrchestrationRunRecord
    resource: Record<string, unknown> | null
  },
  RunReadError
> => getRunWithServicesEffect(id, namespace).pipe(Effect.provide(makeRunReadLayer(deps)))

const cancelAgentRunWithServicesEffect = (id: string, namespace: string) =>
  Effect.gen(function* () {
    const stores = yield* RunReadStoreService
    const kubernetes = yield* RunReadKubernetesService
    return yield* Effect.acquireUseRelease(
      stores.open,
      (store) =>
        Effect.gen(function* () {
          yield* stores.ready(store)
          const record = yield* stores.getAgentRunById(store, id)
          if (!record) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'AgentRun', id }))
          const targetNamespace = resolveResourceNamespace(record.payload, namespace)
          const kube = yield* kubernetes.client(targetNamespace)
          const resource = record.externalRunId
            ? yield* kubernetes.getResource(kube, 'AgentRun', record.externalRunId, targetNamespace)
            : null
          const { agentRun: current } = yield* refreshAgentRecordFromResourceEffect(stores, store, record, resource)
          const executionPhase = resource
            ? extractStatusPhase(resource)
            : asString(readNested(current.payload, ['resource', 'status', 'phase']))
          if (
            terminalPhase(current.status) ||
            terminalPhase(executionPhase) ||
            ['needs_iteration', 'needs_human'].includes(current.status)
          ) {
            return { agentRun: current, cancellationRequested: Boolean(current.payload.cancellation) }
          }
          if (!resource) {
            return yield* Effect.fail(
              new RunReadConflictError({ message: 'Cannot cancel an AgentRun without a live resource' }),
            )
          }
          const uid = asString(readNested(resource, ['metadata', 'uid']))
          const expectedUid =
            asString(readNested(record.payload, ['cancellation', 'uid'])) ??
            asString(readNested(record.payload, ['resource', 'metadata', 'uid']))
          if (!uid || uid !== expectedUid)
            return yield* Effect.fail(
              new RunReadConflictError({
                message: 'A matching recorded AgentRun UID is required for cancellation',
              }),
            )
          const payload = {
            ...current.payload,
            cancellation: current.payload.cancellation ?? { requestedAt: new Date().toISOString(), uid },
          }
          const agentRun = { ...current, status: 'Cancelling', payload }
          const saved = yield* stores.updateAgentRunDetails(store, agentRun)
          if (!saved) return yield* Effect.fail(new RunReadNotFoundError({ kind: 'AgentRun', id: record.id }))
          if (saved.status !== 'Cancelling') {
            return { agentRun: saved, cancellationRequested: Boolean(saved.payload.cancellation) }
          }
          if (record.externalRunId) {
            yield* kubernetes.deleteAgentRun(kube, record.externalRunId, targetNamespace, uid)
          }
          return { agentRun: saved, cancellationRequested: true }
        }),
      stores.close,
    )
  })

export const cancelAgentRunHandler = async (id: string, request: Request, deps: RunReadApiDependencies) => {
  const leaderResponse = deps.requireLeaderForMutation?.() ?? null
  if (leaderResponse) return leaderResponse
  const namespace = normalizeNamespace(new URL(request.url).searchParams.get('namespace'), deps.defaultNamespace)
  const result = await Effect.runPromise(
    cancelAgentRunWithServicesEffect(id, namespace).pipe(Effect.provide(makeRunReadLayer(deps)), Effect.result),
  )
  if (result._tag === 'Success')
    return okResponse({ ok: true, ...result.success }, result.success.agentRun.status === 'Cancelling' ? 202 : 200)
  return errorResponse(describeRunReadError(result.failure), runReadStatus(result.failure))
}

export const getAgentRunHandler = async (id: string, request: Request, deps: RunReadApiDependencies) => {
  const url = new URL(request.url)
  const namespace = normalizeNamespace(url.searchParams.get('namespace'), deps.defaultNamespace)
  const result = await Effect.runPromise(getAgentRunEffect(id, namespace, deps).pipe(Effect.result))
  if (result._tag === 'Success')
    return okResponse({ ok: true, agentRun: result.success.agentRun, resource: result.success.resource })
  return errorResponse(describeRunReadError(result.failure), runReadStatus(result.failure))
}

export const getRunHandler = async (id: string, request: Request, deps: RunReadApiDependencies) => {
  const url = new URL(request.url)
  const namespace = normalizeNamespace(url.searchParams.get('namespace'), deps.defaultNamespace)
  const result = await Effect.runPromise(getRunEffect(id, namespace, deps).pipe(Effect.result))
  if (result._tag === 'Success') {
    return okResponse({
      ok: true,
      kind: result.success.kind,
      run: result.success.run,
      resource: result.success.resource,
    })
  }
  return errorResponse(describeRunReadError(result.failure), runReadStatus(result.failure))
}
