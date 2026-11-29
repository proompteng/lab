import {
  STEERING_AUDIENCE,
  steeringAckSchema,
  steeringDirectiveIdSchema,
  steeringInputSchema,
  steeringNamespaceSchema,
  steeringRunNameSchema,
  steeringSenderSchema,
} from '../../steering/schema'
import type { createKubernetesTokenReviewer } from '../../linear-mcp/identity'
import { redactInspectionText } from '../../runner-redact'
import {
  createSteeringStore,
  loadSteeringRun,
  requireSteerableRun,
  STEERING_RUN_RESOURCE,
  SteeringError,
  type SteeringTarget,
} from '../../steering/store'
import { inspectRun } from '../../steering/supervision'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, isKubeConflict, type KubernetesClient } from '../kube-types'
import {
  authorizeSteeringOperator,
  createSteeringAuthenticator,
  type ReviewAccess,
  rejectRunnerOperator,
  steeringBearer,
  verifySteeringRunner,
} from './steering-auth'

type Dependencies = {
  kube: Pick<KubernetesClient, 'get' | 'list' | 'logs' | 'createManifest' | 'patch'>
  review: ReturnType<typeof createKubernetesTokenReviewer>
  checkAccess: ReviewAccess
}
export const steeringTarget = (name: unknown, namespace: unknown): SteeringTarget => {
  const parsedName = steeringRunNameSchema.safeParse(name)
  const parsedNamespace = steeringNamespaceSchema.safeParse(namespace ?? process.env.AGENTS_NAMESPACE ?? 'agents')
  if (!parsedName.success || !parsedNamespace.success)
    throw new SteeringError(400, 'Invalid AgentRun name or namespace')
  return { name: parsedName.data, namespace: parsedNamespace.data }
}

export const createSteeringOperations = (kube: Dependencies['kube'] = createKubernetesClient()) => {
  const store = createSteeringStore(
    {
      get: (name, namespace) => kube.get('configmap', name, namespace),
      create: (body, namespace) => kube.createManifest(JSON.stringify(body), namespace),
      update: (name, namespace, resourceVersion, data) =>
        kube.patch('configmap', name, namespace, {
          metadata: { resourceVersion },
          data,
        }),
    },
    isKubeConflict,
  )
  const readRun = (target: SteeringTarget) =>
    loadSteeringRun(target, (name, namespace) => kube.get(STEERING_RUN_RESOURCE, name, namespace))
  const inspectSnapshot = (run: Awaited<ReturnType<typeof readRun>>) =>
    inspectRun(run, {
      list: async (namespace, selector) => (await kube.list('pods', namespace, selector)).items,
      logs: (namespace, pod, tailLines, limitBytes) =>
        kube.logs({ namespace, pod, container: 'agent-runner', tailLines, limitBytes }),
    })
  return {
    store,
    readRun,
    inspectSnapshot,
    enqueue: async (target: SteeringTarget, value: unknown, sender: string) => {
      const input = steeringInputSchema.safeParse(value)
      if (!input.success) throw new SteeringError(400, input.error.issues[0]?.message ?? 'Invalid steering directive')
      const actor = steeringSenderSchema.safeParse(redactInspectionText(sender))
      if (!actor.success) throw new SteeringError(403, 'Invalid steering sender identity')
      const run = await readRun(target)
      requireSteerableRun(run)
      return store.enqueue(run.identity, input.data, actor.data)
    },
    inspect: async (target: SteeringTarget) => {
      const run = await readRun(target)
      const [directives, snapshot] = await Promise.all([store.list(run.identity), inspectSnapshot(run)])
      return { directives, snapshot }
    },
  }
}

// Limit memory before decoding; message validation enforces the smaller decoded UTF-8 limit.
const boundedJson = async (request: Request, maxBytes: number) => {
  const reader = request.body?.getReader()
  if (!reader) throw new SteeringError(400, 'A JSON body is required')
  const chunks: Uint8Array[] = []
  let size = 0
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3_000)])
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > maxBytes) throw new SteeringError(413, 'Steering request body is too large')
      chunks.push(part.value)
    }
    signal.throwIfAborted()
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch (error) {
    if (error instanceof SteeringError) throw error
    throw new SteeringError(400, 'Invalid steering JSON body')
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export const createSteeringHandlers = (dependencies: Dependencies) => {
  const { kube, review, checkAccess } = dependencies
  const { store, readRun, enqueue, inspect } = createSteeringOperations(kube)
  const withError = async (run: () => Promise<Response>) => {
    let response: Response
    try {
      response = await run()
    } catch (error) {
      response =
        error instanceof SteeringError
          ? errorResponse(error.message, error.status)
          : errorResponse('Steering could not reach Kubernetes', 502)
    }
    response.headers.set('cache-control', 'no-store')
    return response
  }

  const identifyRunner = async (request: Request, target: SteeringTarget) => {
    const caller = await review(steeringBearer(request), STEERING_AUDIENCE)
    if (!caller.authenticated || caller.error || !caller.audiences.includes(STEERING_AUDIENCE)) {
      throw new SteeringError(401, 'Invalid runner token')
    }
    const run = await readRun(target)
    const podUid = await verifySteeringRunner(caller, kube, run, request.headers.get('x-agent-run-uid'))
    return { run: run.identity, podUid }
  }

  const identifyOperator = async (request: Request, target: SteeringTarget, mutation = false) => {
    const identity = await review(steeringBearer(request))
    const sender = await authorizeSteeringOperator(identity, checkAccess, target, mutation)
    await rejectRunnerOperator(identity, kube)
    return sender
  }

  return {
    steer: (request: Request, name: string) =>
      withError(async () => {
        const target = steeringTarget(name, new URL(request.url).searchParams.get('namespace'))
        const sender = await identifyOperator(request, target, true)
        const input = await boundedJson(request, 100 * 1024)
        return okResponse({ ok: true, directive: await enqueue(target, input, sender) }, 201)
      }),
    get: (request: Request, name: string) =>
      withError(async () => {
        const params = new URL(request.url).searchParams
        const target = steeringTarget(name, params.get('namespace'))
        if (params.get('runner') === 'true') {
          const after = Number(params.get('after') ?? 0)
          if (!Number.isSafeInteger(after) || after < 0)
            throw new SteeringError(400, 'Invalid steering sequence cursor')
          const { run, podUid } = await identifyRunner(request, target)
          return okResponse({ ok: true, directives: await store.list(run, { after, podUid }) })
        }
        await identifyOperator(request, target)
        if (params.get('snapshot') === 'false') {
          const run = await readRun(target)
          return okResponse({ ok: true, directives: await store.list(run.identity) })
        }
        return okResponse({ ok: true, ...(await inspect(target)) })
      }),
    ack: (request: Request, name: string, id: string) =>
      withError(async () => {
        const target = steeringTarget(name, new URL(request.url).searchParams.get('namespace'))
        if (!steeringDirectiveIdSchema.safeParse(id).success)
          throw new SteeringError(400, 'Invalid steering directive id')
        const { run, podUid } = await identifyRunner(request, target)
        const ack = steeringAckSchema.safeParse(await boundedJson(request, 4096))
        if (!ack.success) throw new SteeringError(400, 'Invalid steering acknowledgement')
        const value = { ...ack.data, ...(ack.data.note ? { note: redactInspectionText(ack.data.note) } : {}) }
        return okResponse({ ok: true, directive: await store.ack(run, podUid, id, value) })
      }),
  }
}

let handlers: ReturnType<typeof createSteeringHandlers> | undefined
export const steeringHandlers = () =>
  (handlers ??= createSteeringHandlers({
    kube: createKubernetesClient(),
    // Kubernetes clients are initialized lazily so route discovery also works without in-cluster credentials.
    review: (token, audience) => authenticator().review(token, audience),
    checkAccess: (review, target, verb) => authenticator().checkAccess(review, target, verb),
  }))
let auth: ReturnType<typeof createSteeringAuthenticator> | undefined
const authenticator = () => (auth ??= createSteeringAuthenticator())

export const handleRunnerSteering = (request: Request) => {
  const url = new URL(request.url)
  const route = /^\/v1\/agent-runs\/([^/]+)\/steering(?:\/([^/]+)\/ack)?$/.exec(url.pathname)
  if (route?.[1]) {
    const [, name, id] = route
    if (request.method === 'GET' && !id && url.searchParams.get('runner') === 'true')
      return steeringHandlers().get(request, name!)
    if (request.method === 'POST' && id) return steeringHandlers().ack(request, name!, id)
  }
  return errorResponse('Runner steering route not found', 404)
}
