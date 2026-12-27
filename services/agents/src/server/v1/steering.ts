import {
  STEERING_AUDIENCE,
  steeringAckSchema,
  steeringDirectiveIdSchema,
  steeringInputSchema,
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
import { AGENT_RUN_TOOLS_OPERATIONS_PATH } from '../agent-run-tools/http'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, isKubeConflict, type KubernetesClient } from '../kube-types'
import { runnerArtifactHandlers } from './runner-artifacts'
import { runnerCheckpointHandlers, type RunnerCheckpointBlobKind } from './runner-checkpoints'
import { runnerToolsHandler } from './runner-tools'
import {
  authorizeSteeringOperator,
  createSteeringAuthenticator,
  extractRunnerFenceHeaders,
  parseBoundedContentLength,
  type ReviewAccess,
  rejectRunnerOperator,
  steeringBearer,
  steeringTarget,
  verifySteeringRunner,
} from './steering-auth'

export { steeringTarget }
export const RUNNER_STEERING_MAX_BODY_BYTES = 4096

type Dependencies = {
  kube: Pick<KubernetesClient, 'get' | 'list' | 'logs' | 'createManifest' | 'patch'>
  review: ReturnType<typeof createKubernetesTokenReviewer>
  checkAccess: ReviewAccess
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
  parseBoundedContentLength(request, maxBytes, 'Steering request body is too large')
  const reader = request.body?.getReader()
  if (!reader) throw new SteeringError(400, 'A JSON body is required')
  const chunks: Uint8Array[] = []
  let size = 0
  let ended = false
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3_000)])
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const part = await reader.read()
      if (part.done) {
        ended = true
        break
      }
      size += part.value.length
      if (size > maxBytes) throw new SteeringError(413, 'Steering request body is too large')
      chunks.push(part.value)
    }
    signal.throwIfAborted()
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } catch (error) {
    if (error instanceof SteeringError) throw error
    throw new SteeringError(400, 'Invalid steering JSON body')
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

export const createSteeringHandlers = (dependencies: Dependencies) => {
  const { kube, review, checkAccess } = dependencies
  const { store, readRun, enqueue, inspect } = createSteeringOperations(kube)
  const withError = async (request: Request, run: () => Promise<Response>) => {
    let response: Response
    try {
      response = await run()
    } catch (error) {
      void request.body?.cancel().catch(() => undefined)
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
    const podUid = await verifySteeringRunner(
      caller,
      kube,
      run,
      request.headers.get('x-agent-run-uid'),
      extractRunnerFenceHeaders(request.headers),
    )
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
      withError(request, async () => {
        const target = steeringTarget(name, new URL(request.url).searchParams.get('namespace'))
        const sender = await identifyOperator(request, target, true)
        const input = await boundedJson(request, 100 * 1024)
        return okResponse({ ok: true, directive: await enqueue(target, input, sender) }, 201)
      }),
    get: (request: Request, name: string) =>
      withError(request, async () => {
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
      withError(request, async () => {
        parseBoundedContentLength(request, RUNNER_STEERING_MAX_BODY_BYTES, 'Steering request body is too large')
        const target = steeringTarget(name, new URL(request.url).searchParams.get('namespace'))
        if (!steeringDirectiveIdSchema.safeParse(id).success)
          throw new SteeringError(400, 'Invalid steering directive id')
        const { run, podUid } = await identifyRunner(request, target)
        const ack = steeringAckSchema.safeParse(await boundedJson(request, RUNNER_STEERING_MAX_BODY_BYTES))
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

export const createRunnerListenerHandler = (dependencies: {
  steering: () => Pick<ReturnType<typeof createSteeringHandlers>, 'get' | 'ack'>
  artifacts: () => Pick<ReturnType<typeof runnerArtifactHandlers>, 'upload'>
  checkpoints?: () => Pick<
    ReturnType<typeof runnerCheckpointHandlers>,
    'getCheckpoint' | 'saveCheckpoint' | 'putBlob' | 'getBlob'
  >
  tools?: () => (request: Request) => Promise<Response>
}) => {
  const finalize = (response: Response) => {
    response.headers.set('cache-control', 'no-store')
    response.headers.set('x-content-type-options', 'nosniff')
    return response
  }

  return (request: Request): Response | Promise<Response> => {
    const url = new URL(request.url)
    const artifactRoute = /^\/v1\/agent-runs\/([^/]+)\/artifacts\/([^/]+)$/.exec(url.pathname)
    if (artifactRoute?.[1] && artifactRoute[2] && request.method === 'PUT') {
      return dependencies.artifacts().upload(request, artifactRoute[1], artifactRoute[2])
    }

    if (
      dependencies.tools &&
      (url.pathname === AGENT_RUN_TOOLS_OPERATIONS_PATH ||
        url.pathname.startsWith(`${AGENT_RUN_TOOLS_OPERATIONS_PATH}/`))
    ) {
      return dependencies.tools()(request)
    }

    if (dependencies.checkpoints) {
      const checkpointRoute = /^\/v1\/agent-runs\/([^/]+)\/durable\/checkpoint$/.exec(url.pathname)
      if (checkpointRoute?.[1]) {
        if (request.method === 'GET') {
          return dependencies.checkpoints().getCheckpoint(request, checkpointRoute[1])
        }
        if (request.method === 'PUT') {
          return dependencies.checkpoints().saveCheckpoint(request, checkpointRoute[1])
        }
      }
      const putBlobRoute = /^\/v1\/agent-runs\/([^/]+)\/durable\/blobs\/(state|result)$/.exec(url.pathname)
      if (putBlobRoute?.[1] && putBlobRoute[2] && request.method === 'PUT') {
        return dependencies.checkpoints().putBlob(request, putBlobRoute[1], putBlobRoute[2] as RunnerCheckpointBlobKind)
      }
      const getBlobRoute = /^\/v1\/agent-runs\/([^/]+)\/durable\/blob$/.exec(url.pathname)
      if (getBlobRoute?.[1] && request.method === 'GET') {
        return dependencies.checkpoints().getBlob(request, getBlobRoute[1])
      }
    }

    let contentLength: number | null
    try {
      contentLength = parseBoundedContentLength(
        request,
        RUNNER_STEERING_MAX_BODY_BYTES,
        'Steering request body is too large',
      )
    } catch (error) {
      const status = error instanceof SteeringError ? error.status : 400
      const message = error instanceof SteeringError ? error.message : 'Invalid Content-Length header'
      return finalize(errorResponse(message, status))
    }

    const route = /^\/v1\/agent-runs\/([^/]+)\/steering(?:\/([^/]+)\/ack)?$/.exec(url.pathname)
    if (route?.[1]) {
      const [, name, id] = route
      if (request.method === 'GET' && !id && url.searchParams.get('runner') === 'true') {
        if ((contentLength !== null && contentLength > 0) || request.headers.has('transfer-encoding') || request.body) {
          void request.body?.cancel().catch(() => undefined)
          return finalize(
            errorResponse(
              request.headers.has('transfer-encoding')
                ? 'Steering request body is too large'
                : 'Steering GET request must not include a body',
              request.headers.has('transfer-encoding') ? 413 : 400,
            ),
          )
        }
        return dependencies.steering().get(request, name!)
      }
      if (request.method === 'POST' && id) {
        return dependencies.steering().ack(request, name!, id)
      }
    }

    void request.body?.cancel().catch(() => undefined)
    if (request.headers.has('transfer-encoding')) {
      return finalize(errorResponse('Steering request body is too large', 413))
    }
    return finalize(errorResponse('Runner steering route not found', 404))
  }
}

export const handleRunnerSteering = createRunnerListenerHandler({
  steering: steeringHandlers,
  artifacts: runnerArtifactHandlers,
  checkpoints: runnerCheckpointHandlers,
  tools: runnerToolsHandler,
})
