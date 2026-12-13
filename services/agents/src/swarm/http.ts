import type { V1ResourceAttributes } from '@kubernetes/client-node'
import { BodyTooLargeError, readBoundedText } from '../auto-ontology-mcp/body'
import type { TokenReviewIdentity } from '../linear-mcp/identity'
import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import { readNested } from '../server/primitives'
import { getProviderAuthorizer, type AgentProviderAuthorizer } from '../server/provider-auth/ofz-client'
import { rejectRunnerOperator, verifySteeringRunner } from '../server/v1/steering-auth'
import { loadSteeringRun, SteeringError } from '../steering/store'
import { STEERING_AUDIENCE } from '../steering/schema'
import { assertSwarmRunnerFence } from './durable'
import { serveSwarmMcp } from './mcp'
import { createSwarmOperations, requireMember } from './operations'
import { belongsTo, objects, readSwarm } from './resources'
import {
  boardRead,
  parseInput,
  postInput,
  SWARM_ATTEMPT_HEADER,
  SWARM_AUDIENCE,
  SWARM_NAME,
  SWARM_NAMESPACE,
  SWARM_OPERATION_ID_HEADER,
  SWARM_WORKSPACE_UID_HEADER,
  SwarmError,
  swarmAction,
  waitInput,
} from './schema'
import type { SwarmSignals } from './signals'
import type { Actor } from './state'
import type { SwarmStore } from './store'

export const SWARM_MAX_BODY_BYTES = 384 * 1024

type Dependencies = {
  kube: Pick<KubernetesClient, 'get' | 'list'>
  review: (token: string, audience?: string) => Promise<TokenReviewIdentity>
  checkResource: (review: TokenReviewIdentity, target: V1ResourceAttributes) => Promise<boolean>
  store: () => Promise<SwarmStore>
  signals: Pick<SwarmSignals, 'subscribe'>
  namespaces: readonly string[]
  authorizer?: AgentProviderAuthorizer
}

const readJson = async (request: Request) => {
  try {
    return JSON.parse(
      await readBoundedText(
        request,
        SWARM_MAX_BODY_BYTES,
        AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]),
      ),
    ) as unknown
  } catch (error) {
    throw new SwarmError(error instanceof BodyTooLargeError ? 413 : 400, 'Invalid or oversized swarm JSON body')
  }
}

export const createSwarmHttpHandler =
  ({ kube, review, checkResource, store, signals, namespaces, authorizer }: Dependencies) =>
  async (request: Request): Promise<Response> => {
    const json = (body: unknown, status = 200) =>
      Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
    try {
      const { pathname, searchParams } = new URL(request.url)
      if (request.headers.has('origin')) throw new SwarmError(403, 'Browser origin is not allowed')
      const route = /^\/v1\/swarms(?:\/([^/]+)\/(board|members|wait|mcp))?$/.exec(pathname)
      if (!route) throw new SwarmError(404, 'Swarm endpoint not found')
      const [, rawName, endpoint] = route
      const name = rawName ? parseInput(SWARM_NAME, decodeURIComponent(rawName)) : undefined
      const method = request.method
      if (method !== 'POST' && method !== 'GET') throw new SwarmError(405, 'Unsupported swarm method')
      if ((!name && method !== 'GET') || ((endpoint === 'wait' || endpoint === 'mcp') && method !== 'POST'))
        throw new SwarmError(405, 'Unsupported swarm method')
      const namespace = parseInput(
        SWARM_NAMESPACE,
        searchParams.get('namespace') ?? process.env.AGENTS_NAMESPACE ?? 'agents',
      )
      if (!namespaces.includes('*') && !namespaces.includes(namespace))
        throw new SwarmError(403, 'Namespace is outside the swarm controller scope')

      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
      if (!token || token.length > 16_384) throw new SwarmError(401, 'Swarm bearer token required')
      const runName = request.headers.get('x-agent-run-name')
      const caller = await review(token, runName !== null ? SWARM_AUDIENCE : undefined)
      if (!caller.authenticated || !caller.username || caller.error)
        throw new SwarmError(401, 'Invalid swarm bearer token')
      const action =
        endpoint === 'members' && method === 'POST' ? parseInput(swarmAction, await readJson(request)) : undefined
      let actor: Actor = { name: 'human', principal: caller.username }
      const allowed = (verb: string) =>
        checkResource(caller, { group: 'swarm.proompteng.ai', resource: 'swarms', verb, name, namespace })
      if (runName === null) {
        if (caller.audiences.some((audience) => audience === SWARM_AUDIENCE || audience === STEERING_AUDIENCE))
          throw new SwarmError(403, 'Runner credentials cannot act as operators')
        await rejectRunnerOperator(caller, kube)
        const mutation =
          (endpoint === 'board' && method === 'POST') ||
          (action && action.action !== 'status' && action.action !== 'models')
        if (!(await allowed(name ? 'get' : 'list')) || (mutation && !(await allowed('patch'))))
          throw new SwarmError(403, 'Kubernetes RBAC denied access to this swarm')
        if (endpoint === 'mcp' || endpoint === 'wait')
          throw new SwarmError(403, 'Only an active runner can use this endpoint')
      } else if (!name || !caller.audiences.includes(SWARM_AUDIENCE)) {
        throw new SwarmError(403, 'A projected swarm token and a swarm name are required')
      }

      if (!name) {
        const items = objects(await kube.list(RESOURCE_MAP.Swarm, namespace))
        return json({
          swarms: items.map((item) => ({
            name: readNested(item, ['metadata', 'name']),
            namespace: readNested(item, ['metadata', 'namespace']),
            title: readNested(item, ['status', 'title']),
            phase: readNested(item, ['status', 'phase']),
          })),
        })
      }

      const swarm = await readSwarm(kube, namespace, name)
      const board = await store()
      if (runName !== null) {
        if (request.headers.get('x-swarm-uid') !== swarm.metadata.uid)
          throw new SwarmError(403, 'Runner swarm UID does not match this resource')
        const run = await loadSteeringRun({ name: parseInput(SWARM_NAME, runName), namespace }, (name, namespace) =>
          kube.get(RESOURCE_MAP.AgentRun, name, namespace),
        )
        if (run.status?.runtimeRef?.type !== 'job') throw new SwarmError(403, 'Swarm members must be Job runners')
        await verifySteeringRunner(caller, kube, run, request.headers.get('x-agent-run-uid'), SWARM_AUDIENCE)
        const roster = (await board.snapshot(swarm.metadata)).roster
        const name = roster.members.find((member) => member.run?.uid === run.identity.uid)?.name
        if (!name) throw new SwarmError(403, 'Runner is not assigned to this swarm')
        actor = { name, run: run.identity }
        const activeMember = requireMember(actor, roster)!
        if (!belongsTo(run.raw, swarm.metadata, activeMember))
          throw new SwarmError(403, 'AgentRun does not match the swarm ownership record')
        const rawAttempt = request.headers.get(SWARM_ATTEMPT_HEADER)
        if (rawAttempt !== null && !/^[1-9]\d*$/.test(rawAttempt.trim())) {
          throw new SwarmError(403, 'Invalid swarm runner attempt generation header')
        }
        assertSwarmRunnerFence(activeMember, {
          workspaceUid: request.headers.get(SWARM_WORKSPACE_UID_HEADER),
          attemptGeneration: rawAttempt !== null ? Number(rawAttempt.trim()) : null,
          logicalOperationId: request.headers.get(SWARM_OPERATION_ID_HEADER),
        })
      }

      const ops = createSwarmOperations(board, signals, kube, authorizer ?? getProviderAuthorizer())
      if (endpoint === 'mcp') {
        if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
          throw new SwarmError(415, 'Swarm MCP requires application/json')
        const response = await serveSwarmMcp(request, await readJson(request), ops, swarm, actor)
        response.headers.set('cache-control', 'no-store')
        response.headers.set('x-content-type-options', 'nosniff')
        return response
      }
      if (endpoint === 'wait')
        return json(await ops.wait(swarm, actor, parseInput(waitInput, await readJson(request)), request.signal))
      if (endpoint === 'members') return json(await ops.action(swarm, actor, action ?? { action: 'status' }))
      if (method === 'POST')
        return json(await ops.post(swarm, actor, parseInput(postInput, await readJson(request))), 201)
      const limit = searchParams.get('limit')
      const status = searchParams.get('status')
      if (status !== null && status !== 'true' && status !== 'false')
        throw new SwarmError(400, 'Board status must be true or false')
      return json(
        await ops.read(
          swarm,
          actor,
          parseInput(boardRead, {
            since: searchParams.get('since') ?? undefined,
            limit: limit === null ? undefined : Number(limit),
            seqs: searchParams.get('seqs')?.split(','),
            status: status === null ? undefined : status === 'true',
          }),
        ),
      )
    } catch (error) {
      if (error instanceof URIError) return json({ error: 'Invalid swarm path' }, 400)
      if (error instanceof SwarmError || error instanceof SteeringError)
        return json({ error: error.message }, error.status)
      if (request.signal.aborted) return json({ error: 'Swarm request aborted' }, 499)
      return json({ error: 'Swarm coordination unavailable' }, 503)
    }
  }
