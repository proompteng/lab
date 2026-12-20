import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'

import { ProviderAuthorizationError } from './contract'
import { SpiffeSource, verifySpiffePeer } from './spiffe'

export const OFZ_SPIFFE_ID = 'spiffe://proompteng.ai/ns/ofz/sa/ofz-api'
const DEFAULT_TIMEOUT_MS = 10_000

export const AgentProviderStage = {
  UNSPECIFIED: 0,
  RUN_ADMISSION: 1,
  SWARM_ADMISSION: 2,
  SWARM_ACTION: 3,
  LAUNCH_RECHECK: 4,
  JOB_ADMISSION: 5,
  INTERACTIVE_ACCESS: 6,
  PROVIDER_ADMIN: 7,
} as const

export type AgentProviderStageValue = (typeof AgentProviderStage)[keyof typeof AgentProviderStage]

export type AgentProviderScopeInput = {
  providerResourceId: string
  providerAccount: string
  allowedAgents: string[]
  allowedModels: string[]
}

export type AgentProviderPrincipalInput = {
  issuerNamespace: 'kubernetes' | 'oidc' | 'agents-api'
  principal: string
}

export type AuthorizeAgentProviderInput = {
  operationId?: string
  stage: AgentProviderStageValue
  action:
    | 'create'
    | 'delete'
    | 'add'
    | 'model'
    | 'restart'
    | 'resume'
    | 'delegate'
    | 'launch'
    | 'board'
    | 'update'
    | 'interactive'
    | 'administer'
  namespace: string
  resourceName?: string
  resourceUid?: string
  swarmName?: string
  swarmUid?: string
  memberName?: string
  runName?: string
  runUid?: string
  runNonce?: string
  attempt?: number
  agentRef?: string
  providerResourceId?: string
  providerAccount?: string
  model?: string
  leaseId?: string
  principal?: AgentProviderPrincipalInput
  actorMemberName?: string
  actorRunUid?: string
  swarmScopes?: AgentProviderScopeInput[]
  ttlSeconds?: number
  dryRun?: boolean
}

export type AuthorizeAgentProviderResult = {
  allowed: boolean
  auditReceiptId: string
  revision: string
  recoveryGeneration: number
  grantId: string
  leaseId: string
  issuerHumanId: string
  expiresAtUnixMs: number
  reason: string
}

export type RevokeAgentProviderGrantInput = {
  operationId?: string
  principal?: AgentProviderPrincipalInput
  grantId?: string
  subjectKind?: 'agent_run' | 'swarm'
  namespace?: string
  resourceUid?: string
  reason?: string
}

export type RevokeAgentProviderGrantResult = {
  allowed: boolean
  auditReceiptId: string
  revokedGrants: number
  revokedLeases: number
}

export interface AgentProviderAuthorizer {
  authorize(request: AuthorizeAgentProviderInput, signal?: AbortSignal): Promise<AuthorizeAgentProviderResult>
  revoke(request: RevokeAgentProviderGrantInput, signal?: AbortSignal): Promise<RevokeAgentProviderGrantResult>
  checkReady?(): Promise<void>
}

const moduleDir = dirname(fileURLToPath(import.meta.url))

const resolveProtoRoot = () => {
  const candidates = [
    process.env.OFZ_PLATFORM_PROTO_ROOT?.trim(),
    resolve(moduleDir, 'proto'),
    resolve(process.cwd(), 'src/server/provider-auth/proto'),
    resolve(process.cwd(), 'proto'),
    resolve(process.cwd(), '../../proto'),
  ].filter((value): value is string => Boolean(value))
  for (const root of candidates) {
    if (existsSync(resolve(root, 'proompteng/authz/v1/platform.proto'))) {
      return root
    }
  }
  throw new ProviderAuthorizationError(503, 'Ofz platform proto definition is unavailable', 'ProviderAuthUnavailable')
}

const resolveWorkloadApiProto = () => {
  const candidates = [
    process.env.SPIFFE_WORKLOAD_API_PROTO_PATH?.trim(),
    resolve(moduleDir, 'proto/spiffe/workloadapi.proto'),
    resolve(process.cwd(), 'src/server/provider-auth/proto/spiffe/workloadapi.proto'),
    resolve(process.cwd(), '../../services/tengri/proto/spiffe/workloadapi.proto'),
  ].filter((value): value is string => Boolean(value))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new ProviderAuthorizationError(
    503,
    'SPIFFE Workload API proto definition is unavailable',
    'ProviderAuthUnavailable',
  )
}

type PlatformServiceDefinition = {
  AuthorizeAgentProvider: protoLoader.MethodDefinition<object, object>
  RevokeAgentProviderGrant: protoLoader.MethodDefinition<object, object>
}

let cachedServiceDef: PlatformServiceDefinition | null = null

const loadPlatformServiceDefinition = (): PlatformServiceDefinition => {
  if (cachedServiceDef) return cachedServiceDef
  const root = resolveProtoRoot()
  const pkgDef = protoLoader.loadSync(resolve(root, 'proompteng/authz/v1/platform.proto'), {
    includeDirs: [root],
    keepCase: true,
    longs: Number,
    enums: Number,
    defaults: true,
    oneofs: true,
  })
  const service = pkgDef['proompteng.authz.v1.PlatformAuthorizationService'] as
    | Partial<PlatformServiceDefinition>
    | undefined
  if (!service?.AuthorizeAgentProvider || !service?.RevokeAgentProviderGrant) {
    throw new ProviderAuthorizationError(
      503,
      'Ofz PlatformAuthorizationService agent provider RPCs are missing from proto definition',
      'ProviderAuthUnavailable',
    )
  }
  cachedServiceDef = service as PlatformServiceDefinition
  return cachedServiceDef
}

export const isOfzProviderAuthConfigured = (env: NodeJS.ProcessEnv = process.env): boolean =>
  Boolean(env.OFZ_GRPC_ENDPOINT?.trim() && env.SPIFFE_ENDPOINT_SOCKET?.trim() && env.SPIFFE_ID?.trim())

const mapGrpcError = (error: unknown): ProviderAuthorizationError => {
  if (error instanceof ProviderAuthorizationError) return error
  if (error instanceof Error && 'code' in error) {
    const serviceError = error as grpc.ServiceError
    if (serviceError.code === grpc.status.PERMISSION_DENIED) {
      return new ProviderAuthorizationError(403, serviceError.details || 'Ofz denied provider authorization')
    }
    if (serviceError.code === grpc.status.UNAUTHENTICATED) {
      return new ProviderAuthorizationError(401, serviceError.details || 'Ofz rejected unauthenticated caller')
    }
    if (serviceError.code === grpc.status.INVALID_ARGUMENT) {
      return new ProviderAuthorizationError(400, serviceError.details || 'Invalid provider authorization request')
    }
    if (serviceError.code === grpc.status.FAILED_PRECONDITION) {
      return new ProviderAuthorizationError(
        412,
        serviceError.details || 'Ofz provider authorization precondition failed',
      )
    }
  }
  return new ProviderAuthorizationError(
    503,
    'Ofz provider authorization service is unavailable',
    'ProviderAuthUnavailable',
  )
}

export const createOfzProviderAuthorizer = (
  options: {
    target?: string
    spiffeEndpoint?: string
    spiffeId?: string
    peerId?: string
    timeoutMs?: number
  } = {},
): AgentProviderAuthorizer => {
  let source: SpiffeSource | undefined
  let settings: string | undefined
  let client: grpc.Client | undefined
  let fingerprint: string | undefined

  const connect = async (): Promise<grpc.Client> => {
    const target = options.target ?? process.env.OFZ_GRPC_ENDPOINT?.trim() ?? ''
    const endpoint = options.spiffeEndpoint ?? process.env.SPIFFE_ENDPOINT_SOCKET?.trim() ?? ''
    const identity = options.spiffeId ?? process.env.SPIFFE_ID?.trim() ?? ''
    const peer = options.peerId ?? OFZ_SPIFFE_ID
    if (!target || !endpoint || !identity) {
      throw new ProviderAuthorizationError(
        503,
        'Ofz provider authorization transport is not configured',
        'ProviderAuthUnavailable',
      )
    }
    const next = JSON.stringify([target, peer, endpoint, identity])
    if (!source || settings !== next) {
      client?.close()
      client = undefined
      source?.close()
      source = new SpiffeSource({
        endpoint,
        spiffeId: identity,
        protoPath: resolveWorkloadApiProto(),
      })
      settings = next
    }
    const material = await source.material()
    if (client && fingerprint === material.fingerprint) return client
    const credentials = grpc.credentials.createSsl(material.bundle, material.privateKey, material.certificate, {
      checkServerIdentity: (_hostname, certificate) => verifySpiffePeer(peer, certificate),
    })
    client = new grpc.Client(target, credentials, {
      'grpc.max_receive_message_length': 1_114_112,
      'grpc.max_send_message_length': 262_144,
    })
    const active = client
    setTimeout(() => active.close(), Math.max(0, material.expiresAt - Date.now())).unref()
    fingerprint = material.fingerprint
    return active
  }

  const invoke = async <Req extends object, Res extends Record<string, unknown>>(
    method: protoLoader.MethodDefinition<object, object>,
    payload: Req,
    signal?: AbortSignal,
  ): Promise<Res> => {
    try {
      const grpcClient = await connect()
      const metadata = new grpc.Metadata()
      metadata.set('x-ofz-contract-version', '1')
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
      return await new Promise<Res>((resolvePromise, rejectPromise) => {
        const call = grpcClient.makeUnaryRequest(
          method.path,
          method.requestSerialize,
          method.responseDeserialize,
          payload,
          metadata,
          { deadline: Date.now() + timeoutMs },
          (error, value) => {
            signal?.removeEventListener('abort', onAbort)
            if (error) rejectPromise(error)
            else if (value && typeof value === 'object') resolvePromise(value as Res)
            else rejectPromise(new Error('Missing Ofz response'))
          },
        )
        function onAbort() {
          call.cancel()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) onAbort()
      })
    } catch (error) {
      throw mapGrpcError(error)
    }
  }

  return {
    async authorize(request, signal) {
      const service = loadPlatformServiceDefinition()
      const wire = {
        operation_id: request.operationId ?? randomUUID(),
        stage: request.stage,
        action: request.action,
        namespace: request.namespace,
        resource_name: request.resourceName ?? '',
        resource_uid: request.resourceUid ?? '',
        swarm_name: request.swarmName ?? '',
        swarm_uid: request.swarmUid ?? '',
        member_name: request.memberName ?? '',
        run_name: request.runName ?? '',
        run_uid: request.runUid ?? '',
        run_nonce: request.runNonce ?? '',
        attempt: request.attempt ?? 0,
        agent_ref: request.agentRef ?? '',
        provider_resource_id: request.providerResourceId ?? '',
        provider_account: request.providerAccount ?? '',
        model: request.model ?? '',
        lease_id: request.leaseId ?? '',
        principal: request.principal
          ? {
              issuer_namespace: request.principal.issuerNamespace,
              principal: request.principal.principal,
            }
          : undefined,
        actor_member_name: request.actorMemberName ?? '',
        actor_run_uid: request.actorRunUid ?? '',
        swarm_scopes: (request.swarmScopes ?? []).map((scope) => ({
          provider_resource_id: scope.providerResourceId,
          provider_account: scope.providerAccount,
          allowed_agents: scope.allowedAgents,
          allowed_models: scope.allowedModels,
        })),
        ttl_seconds: request.ttlSeconds ?? 0,
        dry_run: request.dryRun === true,
      }
      const raw = await invoke<typeof wire, Record<string, unknown>>(service.AuthorizeAgentProvider, wire, signal)
      const decision = (raw.decision as Record<string, unknown> | undefined) ?? {}
      return {
        allowed: decision.allowed === true,
        auditReceiptId: String(decision.audit_receipt_id ?? ''),
        revision: String(decision.revision ?? ''),
        recoveryGeneration: Number(decision.recovery_generation ?? 0),
        grantId: String(raw.grant_id ?? ''),
        leaseId: String(raw.lease_id ?? ''),
        issuerHumanId: String(raw.issuer_human_id ?? ''),
        expiresAtUnixMs: Number(raw.expires_at_unix_ms ?? 0),
        reason: String(raw.reason ?? ''),
      }
    },

    async revoke(request, signal) {
      const service = loadPlatformServiceDefinition()
      const wire = {
        operation_id: request.operationId ?? randomUUID(),
        principal: request.principal
          ? {
              issuer_namespace: request.principal.issuerNamespace,
              principal: request.principal.principal,
            }
          : undefined,
        grant_id: request.grantId ?? '',
        subject_kind: request.subjectKind ?? '',
        namespace: request.namespace ?? '',
        resource_uid: request.resourceUid ?? '',
        reason: request.reason ?? '',
      }
      const raw = await invoke<typeof wire, Record<string, unknown>>(service.RevokeAgentProviderGrant, wire, signal)
      const decision = (raw.decision as Record<string, unknown> | undefined) ?? {}
      return {
        allowed: decision.allowed === true,
        auditReceiptId: String(decision.audit_receipt_id ?? ''),
        revokedGrants: Number(raw.revoked_grants ?? 0),
        revokedLeases: Number(raw.revoked_leases ?? 0),
      }
    },

    async checkReady() {
      loadPlatformServiceDefinition()
      await connect()
    },
  }
}

let defaultAuthorizer: AgentProviderAuthorizer | null = null

export const getProviderAuthorizer = (): AgentProviderAuthorizer => {
  if (!defaultAuthorizer) {
    defaultAuthorizer = createOfzProviderAuthorizer()
  }
  return defaultAuthorizer
}

export const setProviderAuthorizerForTest = (authorizer: AgentProviderAuthorizer | null) => {
  defaultAuthorizer = authorizer
}

export const requireProviderAuthorized = async (
  authorizer: AgentProviderAuthorizer,
  request: AuthorizeAgentProviderInput,
  signal?: AbortSignal,
): Promise<AuthorizeAgentProviderResult> => {
  const result = await authorizer.authorize(request, signal)
  if (!result.allowed) {
    throw new ProviderAuthorizationError(
      403,
      result.reason || 'Ofz denied provider authorization',
      'ProviderAuthorizationDenied',
      result.auditReceiptId || undefined,
    )
  }
  return result
}
