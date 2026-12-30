import { randomUUID } from 'node:crypto'
import { z } from 'zod'

import { SteeringError, loadSteeringRun, STEERING_RUN_RESOURCE } from '../../steering/store'
import { getDb } from '../db'
import {
  actorRefSchema,
  approvalIdSchema,
  attemptGenerationSchema,
  checkpointRefSchema,
  createManagedWorkflowControlClient,
  createPostgresManagedApprovalStore,
  managedInterruptReasonCodeSchema,
  operationIdSchema,
  sha256HexSchema,
  type ManagedApprovalStore,
  type ManagedControlClientOptions,
} from '../durable-agent-run/managed'
import { errorResponse, okResponse } from '../http'
import { createKubernetesClient, type KubernetesClient } from '../kube-types'
import {
  authorizeSteeringOperator,
  createSteeringAuthenticator,
  parseBoundedContentLength,
  rejectRunnerOperator,
  steeringBearer,
  steeringTarget,
  type ReviewAccess,
} from './steering-auth'
import type { createKubernetesTokenReviewer } from '../../linear-mcp/identity'

const MAX_MANAGED_CONTROL_BODY_BYTES = 8_192

const operatorApprovalBodySchema = z.strictObject({
  approvalId: approvalIdSchema,
  operationId: operationIdSchema,
  inputDigest: sha256HexSchema,
  decision: z.enum(['approved', 'denied']),
  attemptGeneration: attemptGenerationSchema,
  authorizationReceiptId: z.uuid().optional(),
})

const operatorInterruptBodySchema = z.strictObject({
  commandId: z.uuid().optional(),
  mode: z.enum(['pause', 'cancel']),
  reasonCode: managedInterruptReasonCodeSchema,
  authorizationReceiptId: z.uuid().optional(),
})

const operatorResumeBodySchema = z.strictObject({
  commandId: z.uuid().optional(),
  pauseEpoch: z.number().int().min(1).max(1_000_000),
  nextAttemptGeneration: attemptGenerationSchema,
  authorizationReceiptId: z.uuid().optional(),
})

const operatorReconcileBodySchema = z.strictObject({
  operationId: operationIdSchema,
  inputDigest: sha256HexSchema,
  attemptGeneration: attemptGenerationSchema,
  nextAttemptGeneration: attemptGenerationSchema,
  action: z.enum(['adopt_verified_result', 'confirm_not_started_retry', 'abort_run']),
  resultRef: checkpointRefSchema.optional(),
  authorizationReceiptId: z.uuid().optional(),
})

const toActorRef = (username: string): string => {
  const sanitized = username.replace(/[^A-Za-z0-9._:@/-]+/g, '_').slice(0, 128)
  const parsed = actorRefSchema.safeParse(sanitized)
  if (!parsed.success) {
    throw new SteeringError(403, 'Operator identity cannot be mapped to a valid managed actorRef')
  }
  return parsed.data
}

const readBoundedJson = async (request: Request): Promise<unknown> => {
  parseBoundedContentLength(request, MAX_MANAGED_CONTROL_BODY_BYTES, 'Managed control payload is too large')
  const reader = request.body?.getReader()
  if (!reader) throw new SteeringError(400, 'A JSON body is required')
  const chunks: Uint8Array[] = []
  let size = 0
  let ended = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) {
        ended = true
        break
      }
      size += part.value.length
      if (size > MAX_MANAGED_CONTROL_BODY_BYTES) throw new SteeringError(413, 'Managed control payload is too large')
      chunks.push(part.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } catch (error) {
    if (error instanceof SteeringError) throw error
    throw new SteeringError(400, 'Invalid JSON body')
  } finally {
    if (!ended) void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export type ManagedExecutionHandlerDependencies = {
  kube: Pick<KubernetesClient, 'get'>
  review: ReturnType<typeof createKubernetesTokenReviewer>
  checkAccess: ReviewAccess
  controlClient?: ReturnType<typeof createManagedWorkflowControlClient>
  controlClientOptions?: ManagedControlClientOptions
  approvalStore?: ManagedApprovalStore | null
  now?: () => Date
}

/**
 * RBAC-protected operator control-plane handlers for ManagedAgentRunExecution:
 * - GET  /v1/agent-runs/:id/managed/status
 * - POST /v1/agent-runs/:id/managed/approvals
 * - POST /v1/agent-runs/:id/managed/interrupt
 * - POST /v1/agent-runs/:id/managed/resume
 * - POST /v1/agent-runs/:id/managed/reconcile
 *
 * Reuses Kubernetes TokenReview + SubjectAccessReview + rejectRunnerOperator so
 * runner ServiceAccount tokens can never approve, resume, or reconcile their own run.
 */
export const createManagedExecutionHandlers = (deps: ManagedExecutionHandlerDependencies) => {
  const control = deps.controlClient ?? createManagedWorkflowControlClient(deps.controlClientOptions)
  const now = deps.now ?? (() => new Date())

  const withOperator = async (
    request: Request,
    id: string,
    mutation: boolean,
    fn: (context: { uid: string; actorRef: string; namespace: string; name: string }) => Promise<Response>,
  ): Promise<Response> => {
    let response: Response
    try {
      const namespace = new URL(request.url).searchParams.get('namespace') ?? undefined
      const target = steeringTarget(id, namespace)
      const review = await deps.review(steeringBearer(request))
      const username = await authorizeSteeringOperator(review, deps.checkAccess, target, mutation)
      await rejectRunnerOperator(review, deps.kube)
      const run = await loadSteeringRun(target, (name, ns) => deps.kube.get(STEERING_RUN_RESOURCE, name, ns))
      response = await fn({
        uid: run.identity.uid,
        actorRef: toActorRef(username),
        namespace: run.identity.namespace,
        name: run.identity.name,
      })
    } catch (error) {
      void request.body?.cancel().catch(() => undefined)
      if (error instanceof SteeringError) {
        response = errorResponse(error.message, error.status)
      } else {
        const status =
          typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 502
        const message = error instanceof Error ? error.message : 'Managed execution control request failed'
        response = errorResponse(message, status >= 400 && status < 600 ? status : 502)
      }
    }
    response.headers.set('cache-control', 'no-store')
    return response
  }

  return {
    status: (request: Request, id: string) =>
      withOperator(request, id, false, async ({ uid }) => {
        const [state, approvals] = await Promise.all([
          control.getStatus(uid),
          deps.approvalStore ? deps.approvalStore.listForRun(uid) : Promise.resolve([]),
        ])
        return okResponse({ uid, state, approvals })
      }),

    decideApproval: (request: Request, id: string) =>
      withOperator(request, id, true, async ({ uid, actorRef }) => {
        const raw = await readBoundedJson(request)
        const parsed = operatorApprovalBodySchema.safeParse(raw)
        if (!parsed.success) {
          throw new SteeringError(400, parsed.error.issues[0]?.message ?? 'Invalid approval decision payload')
        }
        const decidedAt = now().toISOString()
        const authorizationReceiptId = parsed.data.authorizationReceiptId ?? randomUUID()
        if (deps.approvalStore) {
          try {
            await deps.approvalStore.recordDecision({
              approvalId: parsed.data.approvalId,
              agentRunUid: uid,
              operationId: parsed.data.operationId,
              inputDigest: parsed.data.inputDigest,
              attemptGeneration: parsed.data.attemptGeneration,
              decision: parsed.data.decision,
              actorRef,
              authorizationReceiptId,
              decidedAt,
            })
          } catch (error) {
            throw new SteeringError(409, error instanceof Error ? error.message : 'Approval decision conflict')
          }
        }
        const receipt = await control.decideApproval(uid, {
          approvalId: parsed.data.approvalId,
          operationId: parsed.data.operationId,
          inputDigest: parsed.data.inputDigest,
          decision: parsed.data.decision,
          authorizationReceiptId,
          actorRef,
          decidedAt,
          attemptGeneration: parsed.data.attemptGeneration,
        })
        return okResponse({ ...receipt, authorizationReceiptId, decidedAt })
      }),

    interrupt: (request: Request, id: string) =>
      withOperator(request, id, true, async ({ uid, actorRef }) => {
        const raw = await readBoundedJson(request)
        const parsed = operatorInterruptBodySchema.safeParse(raw)
        if (!parsed.success) {
          throw new SteeringError(400, parsed.error.issues[0]?.message ?? 'Invalid interrupt payload')
        }
        const requestedAt = now().toISOString()
        const authorizationReceiptId = parsed.data.authorizationReceiptId ?? randomUUID()
        const receipt = await control.interrupt(uid, {
          commandId: parsed.data.commandId ?? randomUUID(),
          mode: parsed.data.mode,
          actorRef,
          authorizationReceiptId,
          reasonCode: parsed.data.reasonCode,
          requestedAt,
        })
        return okResponse({ ...receipt, authorizationReceiptId })
      }),

    resume: (request: Request, id: string) =>
      withOperator(request, id, true, async ({ uid, actorRef }) => {
        const raw = await readBoundedJson(request)
        const parsed = operatorResumeBodySchema.safeParse(raw)
        if (!parsed.success) {
          throw new SteeringError(400, parsed.error.issues[0]?.message ?? 'Invalid resume payload')
        }
        const requestedAt = now().toISOString()
        const authorizationReceiptId = parsed.data.authorizationReceiptId ?? randomUUID()
        const receipt = await control.resume(uid, {
          commandId: parsed.data.commandId ?? randomUUID(),
          pauseEpoch: parsed.data.pauseEpoch,
          nextAttemptGeneration: parsed.data.nextAttemptGeneration,
          authorizationReceiptId,
          actorRef,
          requestedAt,
        })
        return okResponse({ ...receipt, authorizationReceiptId })
      }),

    reconcile: (request: Request, id: string) =>
      withOperator(request, id, true, async ({ uid, actorRef }) => {
        const raw = await readBoundedJson(request)
        const parsed = operatorReconcileBodySchema.safeParse(raw)
        if (!parsed.success) {
          throw new SteeringError(400, parsed.error.issues[0]?.message ?? 'Invalid reconciliation payload')
        }
        const decidedAt = now().toISOString()
        const authorizationReceiptId = parsed.data.authorizationReceiptId ?? randomUUID()
        const receipt = await control.reconcileUnknownOutcome(uid, {
          operationId: parsed.data.operationId,
          inputDigest: parsed.data.inputDigest,
          attemptGeneration: parsed.data.attemptGeneration,
          nextAttemptGeneration: parsed.data.nextAttemptGeneration,
          action: parsed.data.action,
          ...(parsed.data.resultRef ? { resultRef: parsed.data.resultRef } : {}),
          authorizationReceiptId,
          actorRef,
          decidedAt,
        })
        return okResponse({ ...receipt, authorizationReceiptId, decidedAt })
      }),
  }
}

let cachedHandlers: ReturnType<typeof createManagedExecutionHandlers> | undefined
export const managedExecutionHandlers = () => {
  if (!cachedHandlers) {
    const db = getDb()
    cachedHandlers = createManagedExecutionHandlers({
      kube: createKubernetesClient(),
      ...createSteeringAuthenticator(),
      approvalStore: db ? createPostgresManagedApprovalStore(db) : null,
    })
  }
  return cachedHandlers
}
