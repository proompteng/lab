import { createHash, randomUUID } from 'node:crypto'

import { sql, type Selectable } from 'kysely'

import type { Db, DeploymentMcpReceipts } from '../server/db'
import { redactSensitiveText, redactStructuredValue } from './redact'

export type DeploymentOperation =
  | 'inspect_release'
  | 'sync_argo_application'
  | 'retry_kargo_promotion'
  | 'run_application_checks'

export type DeploymentReceiptState =
  | 'preparing'
  | 'in_flight'
  | 'succeeded'
  | 'already_satisfied'
  | 'failed'
  | 'denied'
  | 'indeterminate'

export type DeploymentLifecycleStageStatus = 'verified' | 'pending' | 'failed' | 'not_applicable' | 'unknown'

export type DeploymentLifecycleStageKey =
  | 'implementation'
  | 'merge'
  | 'ci'
  | 'freight'
  | 'promotion'
  | 'reconciliation'
  | 'rollout'
  | 'runtimeAcceptance'

export type DeploymentLifecycleStageEntry = {
  status: DeploymentLifecycleStageStatus
  observedAt: string
  evidence?: string
  blocker?: string
}

export type DeploymentLifecycleStages = Record<DeploymentLifecycleStageKey, DeploymentLifecycleStageEntry>

export type DeploymentBlocker = {
  code: string
  stage: DeploymentLifecycleStageKey
  message: string
}

export type EligibleImageDigestEvidence = {
  repoURL: string
  tag?: string
  digest: string
  sourceRevision?: string
  githubRunId?: string
  buildConclusion?: string
}

export type AcceptanceCheckResult = {
  id: string
  application: string
  target: string
  status: 'passed' | 'failed'
  httpStatus?: number
  durationMs: number
  observedAt: string
  summary: string
}

export type DeploymentReceipt = {
  id: string
  agentRunUid: string
  agentRunName: string
  agentRunNamespace: string
  providerName: string
  serviceAccount: string
  operation: DeploymentOperation
  application: string
  environment: string
  idempotencyKey: string
  canonicalArgumentHash: string
  state: DeploymentReceiptState
  authorizationMode: string
  authorizationReceiptId: string | null
  approvedBy: string | null
  sourceCommit: string | null
  ciEvidence: Record<string, unknown> | null
  freightName: string | null
  eligibleImageDigests: EligibleImageDigestEvidence[]
  kargoPromotionName: string | null
  argoRevision: string | null
  diffDigest: string | null
  workloadHealth: Record<string, unknown> | null
  acceptanceChecks: AcceptanceCheckResult[]
  lifecycleStages: DeploymentLifecycleStages
  blockers: DeploymentBlocker[]
  errorCode: string | null
  errorMessage: string | null
  attemptCount: number
  requestedAt: string
  startedAt: string | null
  completedAt: string | null
  updatedAt: string
}

export type ReserveDeploymentReceiptInput = {
  agentRunUid: string
  agentRunName: string
  agentRunNamespace: string
  providerName: string
  serviceAccount: string
  operation: DeploymentOperation
  application: string
  environment: string
  idempotencyKey: string
  canonicalArgumentHash: string
  authorizationMode: string
  authorizationReceiptId?: string | null
  approvedBy?: string | null
  sourceCommit?: string | null
  ciEvidence?: Record<string, unknown> | null
  freightName?: string | null
  eligibleImageDigests?: EligibleImageDigestEvidence[]
  kargoPromotionName?: string | null
  argoRevision?: string | null
  diffDigest?: string | null
  workloadHealth?: Record<string, unknown> | null
  acceptanceChecks?: AcceptanceCheckResult[]
  lifecycleStages: DeploymentLifecycleStages
  blockers?: DeploymentBlocker[]
}

export type CompleteDeploymentReceiptPatch = {
  state: Exclude<DeploymentReceiptState, 'preparing' | 'in_flight'>
  sourceCommit?: string | null
  ciEvidence?: Record<string, unknown> | null
  freightName?: string | null
  eligibleImageDigests?: EligibleImageDigestEvidence[]
  kargoPromotionName?: string | null
  argoRevision?: string | null
  diffDigest?: string | null
  workloadHealth?: Record<string, unknown> | null
  acceptanceChecks?: AcceptanceCheckResult[]
  lifecycleStages?: DeploymentLifecycleStages
  blockers?: DeploymentBlocker[]
  errorCode?: string | null
  errorMessage?: string | null
}

export class DeploymentReceiptConflictError extends Error {
  readonly code = 'idempotency_conflict'

  constructor(message: string) {
    super(message)
    this.name = 'DeploymentReceiptConflictError'
  }
}

export type DeploymentReceiptStore = {
  reserve: (input: ReserveDeploymentReceiptInput) => Promise<{ created: boolean; receipt: DeploymentReceipt }>
  claim: (id: string) => Promise<DeploymentReceipt | null>
  complete: (id: string, patch: CompleteDeploymentReceiptPatch) => Promise<DeploymentReceipt>
  recordAudit: (
    input: ReserveDeploymentReceiptInput & {
      state: 'succeeded' | 'already_satisfied' | 'failed' | 'denied'
      errorCode?: string | null
      errorMessage?: string | null
    },
  ) => Promise<DeploymentReceipt>
  attachAcceptanceChecks: (
    id: string,
    input: {
      checks: AcceptanceCheckResult[]
      workloadHealth?: Record<string, unknown> | null
      lifecycleStages: DeploymentLifecycleStages
      blockers: DeploymentBlocker[]
    },
  ) => Promise<DeploymentReceipt | null>
  get: (id: string) => Promise<DeploymentReceipt | null>
  findByIdempotencyKey: (
    agentRunUid: string,
    operation: DeploymentOperation,
    idempotencyKey: string,
  ) => Promise<DeploymentReceipt | null>
  listByAgentRun: (agentRunUid: string, limit?: number) => Promise<DeploymentReceipt[]>
  listByApplication: (application: string, limit?: number) => Promise<DeploymentReceipt[]>
  countRetriesForFreight: (agentRunUid: string, application: string, freightName: string) => Promise<number>
  hasVerifiedDeliveryReceipt: (agentRunUid: string) => Promise<{ verified: boolean; latestReceiptId: string | null }>
  ping: () => Promise<void>
}

export const defaultLifecycleStages = (observedAt = new Date().toISOString()): DeploymentLifecycleStages => ({
  implementation: { status: 'unknown', observedAt },
  merge: { status: 'unknown', observedAt },
  ci: { status: 'unknown', observedAt },
  freight: { status: 'not_applicable', observedAt },
  promotion: { status: 'not_applicable', observedAt },
  reconciliation: { status: 'unknown', observedAt },
  rollout: { status: 'unknown', observedAt },
  runtimeAcceptance: { status: 'pending', observedAt },
})

const canonicalize = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export const canonicalDeploymentHash = (value: unknown): string =>
  createHash('sha256').update(canonicalize(value)).digest('hex')

const toIso = (value: string | Date | null | undefined): string | null => {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

const sanitizeRecord = (value: Record<string, unknown> | null | undefined): Record<string, unknown> | null => {
  if (!value) return null
  return (redactStructuredValue(value) as Record<string, unknown>) ?? null
}

const sanitizeBlockers = (blockers: readonly DeploymentBlocker[] | undefined): DeploymentBlocker[] =>
  (blockers ?? []).slice(0, 32).map((blocker) => ({
    code: redactSensitiveText(blocker.code, 100),
    stage: blocker.stage,
    message: redactSensitiveText(blocker.message, 400),
  }))

const sanitizeChecks = (checks: readonly AcceptanceCheckResult[] | undefined): AcceptanceCheckResult[] =>
  (checks ?? []).slice(0, 32).map((check) => ({
    ...check,
    summary: redactSensitiveText(check.summary, 400),
  }))

const sanitizeStages = (stages: DeploymentLifecycleStages): DeploymentLifecycleStages => {
  const output = {} as DeploymentLifecycleStages
  for (const key of Object.keys(stages) as DeploymentLifecycleStageKey[]) {
    const entry = stages[key]
    output[key] = {
      status: entry.status,
      observedAt: entry.observedAt,
      ...(entry.evidence ? { evidence: redactSensitiveText(entry.evidence, 400) } : {}),
      ...(entry.blocker ? { blocker: redactSensitiveText(entry.blocker, 400) } : {}),
    }
  }
  return output
}

const isReceiptVerifiedDelivery = (receipt: DeploymentReceipt): boolean => {
  if (receipt.state !== 'succeeded' && receipt.state !== 'already_satisfied') return false
  if (receipt.blockers.length > 0) return false
  const stages = receipt.lifecycleStages
  return (
    stages.reconciliation?.status === 'verified' &&
    stages.rollout?.status === 'verified' &&
    stages.runtimeAcceptance?.status === 'verified'
  )
}

const rowToReceipt = (row: Selectable<DeploymentMcpReceipts>): DeploymentReceipt => ({
  id: row.id,
  agentRunUid: row.agent_run_uid,
  agentRunName: row.agent_run_name,
  agentRunNamespace: row.agent_run_namespace,
  providerName: row.provider_name,
  serviceAccount: row.service_account,
  operation: row.operation as DeploymentOperation,
  application: row.application,
  environment: row.environment,
  idempotencyKey: row.idempotency_key,
  canonicalArgumentHash: row.canonical_argument_hash,
  state: row.state as DeploymentReceiptState,
  authorizationMode: row.authorization_mode,
  authorizationReceiptId: row.authorization_receipt_id,
  approvedBy: row.approved_by,
  sourceCommit: row.source_commit,
  ciEvidence: row.ci_evidence_json,
  freightName: row.freight_name,
  eligibleImageDigests: (row.eligible_image_digests_json ?? []) as EligibleImageDigestEvidence[],
  kargoPromotionName: row.kargo_promotion_name,
  argoRevision: row.argo_revision,
  diffDigest: row.diff_digest,
  workloadHealth: row.workload_health_json,
  acceptanceChecks: (row.acceptance_checks_json ?? []) as AcceptanceCheckResult[],
  lifecycleStages: (row.lifecycle_stages_json ?? defaultLifecycleStages()) as unknown as DeploymentLifecycleStages,
  blockers: (row.blockers_json ?? []) as DeploymentBlocker[],
  errorCode: row.error_code,
  errorMessage: row.error_message,
  attemptCount: row.attempt_count,
  requestedAt: toIso(row.requested_at) ?? new Date().toISOString(),
  startedAt: toIso(row.started_at),
  completedAt: toIso(row.completed_at),
  updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
})

const toJsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const toNullableJsonb = (value: unknown) => (value == null ? null : sql`${JSON.stringify(value)}::jsonb`)

export const createPostgresDeploymentReceiptStore = (db: Db): DeploymentReceiptStore => ({
  reserve: async (input) => {
    const inserted = await db
      .insertInto('deployment_mcp_receipts')
      .values({
        agent_run_uid: input.agentRunUid,
        agent_run_name: input.agentRunName,
        agent_run_namespace: input.agentRunNamespace,
        provider_name: input.providerName,
        service_account: input.serviceAccount,
        operation: input.operation,
        application: input.application,
        environment: input.environment,
        idempotency_key: input.idempotencyKey,
        canonical_argument_hash: input.canonicalArgumentHash,
        state: 'preparing',
        authorization_mode: input.authorizationMode,
        authorization_receipt_id: input.authorizationReceiptId ?? null,
        approved_by: input.approvedBy ?? null,
        source_commit: input.sourceCommit ?? null,
        ci_evidence_json: toNullableJsonb(sanitizeRecord(input.ciEvidence)) as unknown as Record<
          string,
          unknown
        > | null,
        freight_name: input.freightName ?? null,
        eligible_image_digests_json: toJsonb(input.eligibleImageDigests ?? []) as unknown as unknown[],
        kargo_promotion_name: input.kargoPromotionName ?? null,
        argo_revision: input.argoRevision ?? null,
        diff_digest: input.diffDigest ?? null,
        workload_health_json: toNullableJsonb(sanitizeRecord(input.workloadHealth)) as unknown as Record<
          string,
          unknown
        > | null,
        acceptance_checks_json: toJsonb(sanitizeChecks(input.acceptanceChecks)) as unknown as unknown[],
        lifecycle_stages_json: toJsonb(sanitizeStages(input.lifecycleStages)) as unknown as Record<string, unknown>,
        blockers_json: toJsonb(sanitizeBlockers(input.blockers)) as unknown as unknown[],
        error_code: null,
        error_message: null,
        started_at: null,
        completed_at: null,
      })
      .onConflict((conflict) => conflict.columns(['agent_run_uid', 'operation', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (inserted) return { created: true, receipt: rowToReceipt(inserted) }

    const existing = await db
      .selectFrom('deployment_mcp_receipts')
      .selectAll()
      .where('agent_run_uid', '=', input.agentRunUid)
      .where('operation', '=', input.operation)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    if (!existing) throw new Error('Deployment receipt reservation disappeared')
    if (
      existing.canonical_argument_hash !== input.canonicalArgumentHash ||
      existing.application !== input.application
    ) {
      throw new DeploymentReceiptConflictError(
        'Idempotency key was already used with different deployment arguments or target application',
      )
    }
    return { created: false, receipt: rowToReceipt(existing) }
  },
  claim: async (id) => {
    const claimed = await db
      .updateTable('deployment_mcp_receipts')
      .set((expression) => ({
        state: 'in_flight',
        attempt_count: expression('attempt_count', '+', 1),
        started_at: new Date(),
        updated_at: new Date(),
        error_code: null,
        error_message: null,
      }))
      .where('id', '=', id)
      .where('state', '=', 'preparing')
      .returningAll()
      .executeTakeFirst()
    return claimed ? rowToReceipt(claimed) : null
  },
  complete: async (id, patch) => {
    const updated = await db
      .updateTable('deployment_mcp_receipts')
      .set({
        state: patch.state,
        ...(patch.sourceCommit !== undefined ? { source_commit: patch.sourceCommit } : {}),
        ...(patch.ciEvidence !== undefined
          ? {
              ci_evidence_json: toNullableJsonb(sanitizeRecord(patch.ciEvidence)) as unknown as Record<
                string,
                unknown
              > | null,
            }
          : {}),
        ...(patch.freightName !== undefined ? { freight_name: patch.freightName } : {}),
        ...(patch.eligibleImageDigests !== undefined
          ? { eligible_image_digests_json: toJsonb(patch.eligibleImageDigests) as unknown as unknown[] }
          : {}),
        ...(patch.kargoPromotionName !== undefined ? { kargo_promotion_name: patch.kargoPromotionName } : {}),
        ...(patch.argoRevision !== undefined ? { argo_revision: patch.argoRevision } : {}),
        ...(patch.diffDigest !== undefined ? { diff_digest: patch.diffDigest } : {}),
        ...(patch.workloadHealth !== undefined
          ? {
              workload_health_json: toNullableJsonb(sanitizeRecord(patch.workloadHealth)) as unknown as Record<
                string,
                unknown
              > | null,
            }
          : {}),
        ...(patch.acceptanceChecks !== undefined
          ? { acceptance_checks_json: toJsonb(sanitizeChecks(patch.acceptanceChecks)) as unknown as unknown[] }
          : {}),
        ...(patch.lifecycleStages !== undefined
          ? {
              lifecycle_stages_json: toJsonb(sanitizeStages(patch.lifecycleStages)) as unknown as Record<
                string,
                unknown
              >,
            }
          : {}),
        ...(patch.blockers !== undefined
          ? { blockers_json: toJsonb(sanitizeBlockers(patch.blockers)) as unknown as unknown[] }
          : {}),
        error_code: patch.errorCode ? redactSensitiveText(patch.errorCode, 100) : null,
        error_message: patch.errorMessage ? redactSensitiveText(patch.errorMessage, 512) : null,
        completed_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
    return rowToReceipt(updated)
  },
  recordAudit: async (input) => {
    const now = new Date()
    const inserted = await db
      .insertInto('deployment_mcp_receipts')
      .values({
        agent_run_uid: input.agentRunUid,
        agent_run_name: input.agentRunName,
        agent_run_namespace: input.agentRunNamespace,
        provider_name: input.providerName,
        service_account: input.serviceAccount,
        operation: input.operation,
        application: input.application,
        environment: input.environment,
        idempotency_key: input.idempotencyKey,
        canonical_argument_hash: input.canonicalArgumentHash,
        state: input.state,
        authorization_mode: input.authorizationMode,
        authorization_receipt_id: input.authorizationReceiptId ?? null,
        approved_by: input.approvedBy ?? null,
        source_commit: input.sourceCommit ?? null,
        ci_evidence_json: toNullableJsonb(sanitizeRecord(input.ciEvidence)) as unknown as Record<
          string,
          unknown
        > | null,
        freight_name: input.freightName ?? null,
        eligible_image_digests_json: toJsonb(input.eligibleImageDigests ?? []) as unknown as unknown[],
        kargo_promotion_name: input.kargoPromotionName ?? null,
        argo_revision: input.argoRevision ?? null,
        diff_digest: input.diffDigest ?? null,
        workload_health_json: toNullableJsonb(sanitizeRecord(input.workloadHealth)) as unknown as Record<
          string,
          unknown
        > | null,
        acceptance_checks_json: toJsonb(sanitizeChecks(input.acceptanceChecks)) as unknown as unknown[],
        lifecycle_stages_json: toJsonb(sanitizeStages(input.lifecycleStages)) as unknown as Record<string, unknown>,
        blockers_json: toJsonb(sanitizeBlockers(input.blockers)) as unknown as unknown[],
        error_code: input.errorCode ? redactSensitiveText(input.errorCode, 100) : null,
        error_message: input.errorMessage ? redactSensitiveText(input.errorMessage, 512) : null,
        attempt_count: 1,
        started_at: now,
        completed_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return rowToReceipt(inserted)
  },
  attachAcceptanceChecks: async (id, input) => {
    const updated = await db
      .updateTable('deployment_mcp_receipts')
      .set({
        acceptance_checks_json: toJsonb(sanitizeChecks(input.checks)) as unknown as unknown[],
        ...(input.workloadHealth !== undefined
          ? {
              workload_health_json: toNullableJsonb(sanitizeRecord(input.workloadHealth)) as unknown as Record<
                string,
                unknown
              > | null,
            }
          : {}),
        lifecycle_stages_json: toJsonb(sanitizeStages(input.lifecycleStages)) as unknown as Record<string, unknown>,
        blockers_json: toJsonb(sanitizeBlockers(input.blockers)) as unknown as unknown[],
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()
    return updated ? rowToReceipt(updated) : null
  },
  get: async (id) => {
    const row = await db.selectFrom('deployment_mcp_receipts').selectAll().where('id', '=', id).executeTakeFirst()
    return row ? rowToReceipt(row) : null
  },
  findByIdempotencyKey: async (agentRunUid, operation, idempotencyKey) => {
    const row = await db
      .selectFrom('deployment_mcp_receipts')
      .selectAll()
      .where('agent_run_uid', '=', agentRunUid)
      .where('operation', '=', operation)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst()
    return row ? rowToReceipt(row) : null
  },
  listByAgentRun: async (agentRunUid, limit = 25) => {
    const rows = await db
      .selectFrom('deployment_mcp_receipts')
      .selectAll()
      .where('agent_run_uid', '=', agentRunUid)
      .orderBy('updated_at', 'desc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()
    return rows.map(rowToReceipt)
  },
  listByApplication: async (application, limit = 25) => {
    const rows = await db
      .selectFrom('deployment_mcp_receipts')
      .selectAll()
      .where('application', '=', application)
      .orderBy('updated_at', 'desc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()
    return rows.map(rowToReceipt)
  },
  countRetriesForFreight: async (agentRunUid, application, freightName) => {
    const rows = await db
      .selectFrom('deployment_mcp_receipts')
      .select(['id'])
      .where('agent_run_uid', '=', agentRunUid)
      .where('application', '=', application)
      .where('operation', '=', 'retry_kargo_promotion')
      .where('freight_name', '=', freightName)
      .where('state', 'in', ['in_flight', 'succeeded', 'indeterminate'])
      .execute()
    return rows.length
  },
  hasVerifiedDeliveryReceipt: async (agentRunUid) => {
    const rows = await db
      .selectFrom('deployment_mcp_receipts')
      .selectAll()
      .where('agent_run_uid', '=', agentRunUid)
      .where('state', 'in', ['succeeded', 'already_satisfied'])
      .orderBy('updated_at', 'desc')
      .limit(20)
      .execute()
    for (const row of rows) {
      const receipt = rowToReceipt(row)
      if (isReceiptVerifiedDelivery(receipt)) {
        return { verified: true, latestReceiptId: receipt.id }
      }
    }
    return { verified: false, latestReceiptId: rows[0]?.id ?? null }
  },
  ping: async () => {
    await db.selectFrom('deployment_mcp_receipts').select('id').limit(1).execute()
  },
})

export const createInMemoryDeploymentReceiptStore = (): DeploymentReceiptStore => {
  const byId = new Map<string, DeploymentReceipt>()
  const byKey = new Map<string, string>()

  const dedupeKey = (agentRunUid: string, operation: DeploymentOperation, idempotencyKey: string) =>
    `${agentRunUid}::${operation}::${idempotencyKey}`

  return {
    reserve: async (input) => {
      const key = dedupeKey(input.agentRunUid, input.operation, input.idempotencyKey)
      const existingId = byKey.get(key)
      if (existingId) {
        const existing = byId.get(existingId)!
        if (
          existing.canonicalArgumentHash !== input.canonicalArgumentHash ||
          existing.application !== input.application
        ) {
          throw new DeploymentReceiptConflictError(
            'Idempotency key was already used with different deployment arguments or target application',
          )
        }
        return { created: false, receipt: structuredClone(existing) }
      }
      const now = new Date().toISOString()
      const receipt: DeploymentReceipt = {
        id: randomUUID(),
        agentRunUid: input.agentRunUid,
        agentRunName: input.agentRunName,
        agentRunNamespace: input.agentRunNamespace,
        providerName: input.providerName,
        serviceAccount: input.serviceAccount,
        operation: input.operation,
        application: input.application,
        environment: input.environment,
        idempotencyKey: input.idempotencyKey,
        canonicalArgumentHash: input.canonicalArgumentHash,
        state: 'preparing',
        authorizationMode: input.authorizationMode,
        authorizationReceiptId: input.authorizationReceiptId ?? null,
        approvedBy: input.approvedBy ?? null,
        sourceCommit: input.sourceCommit ?? null,
        ciEvidence: sanitizeRecord(input.ciEvidence),
        freightName: input.freightName ?? null,
        eligibleImageDigests: input.eligibleImageDigests ?? [],
        kargoPromotionName: input.kargoPromotionName ?? null,
        argoRevision: input.argoRevision ?? null,
        diffDigest: input.diffDigest ?? null,
        workloadHealth: sanitizeRecord(input.workloadHealth),
        acceptanceChecks: sanitizeChecks(input.acceptanceChecks),
        lifecycleStages: sanitizeStages(input.lifecycleStages),
        blockers: sanitizeBlockers(input.blockers),
        errorCode: null,
        errorMessage: null,
        attemptCount: 0,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      }
      byId.set(receipt.id, receipt)
      byKey.set(key, receipt.id)
      return { created: true, receipt: structuredClone(receipt) }
    },
    claim: async (id) => {
      const existing = byId.get(id)
      if (!existing || existing.state !== 'preparing') return null
      const now = new Date().toISOString()
      const updated: DeploymentReceipt = {
        ...existing,
        state: 'in_flight',
        attemptCount: existing.attemptCount + 1,
        startedAt: now,
        updatedAt: now,
        errorCode: null,
        errorMessage: null,
      }
      byId.set(id, updated)
      return structuredClone(updated)
    },
    complete: async (id, patch) => {
      const existing = byId.get(id)
      if (!existing) throw new Error(`Deployment receipt ${id} not found`)
      const now = new Date().toISOString()
      const updated: DeploymentReceipt = {
        ...existing,
        state: patch.state,
        sourceCommit: patch.sourceCommit !== undefined ? patch.sourceCommit : existing.sourceCommit,
        ciEvidence: patch.ciEvidence !== undefined ? sanitizeRecord(patch.ciEvidence) : existing.ciEvidence,
        freightName: patch.freightName !== undefined ? patch.freightName : existing.freightName,
        eligibleImageDigests:
          patch.eligibleImageDigests !== undefined ? patch.eligibleImageDigests : existing.eligibleImageDigests,
        kargoPromotionName:
          patch.kargoPromotionName !== undefined ? patch.kargoPromotionName : existing.kargoPromotionName,
        argoRevision: patch.argoRevision !== undefined ? patch.argoRevision : existing.argoRevision,
        diffDigest: patch.diffDigest !== undefined ? patch.diffDigest : existing.diffDigest,
        workloadHealth:
          patch.workloadHealth !== undefined ? sanitizeRecord(patch.workloadHealth) : existing.workloadHealth,
        acceptanceChecks:
          patch.acceptanceChecks !== undefined ? sanitizeChecks(patch.acceptanceChecks) : existing.acceptanceChecks,
        lifecycleStages:
          patch.lifecycleStages !== undefined ? sanitizeStages(patch.lifecycleStages) : existing.lifecycleStages,
        blockers: patch.blockers !== undefined ? sanitizeBlockers(patch.blockers) : existing.blockers,
        errorCode: patch.errorCode ? redactSensitiveText(patch.errorCode, 100) : null,
        errorMessage: patch.errorMessage ? redactSensitiveText(patch.errorMessage, 512) : null,
        completedAt: now,
        updatedAt: now,
      }
      byId.set(id, updated)
      return structuredClone(updated)
    },
    recordAudit: async (input) => {
      const now = new Date().toISOString()
      const receipt: DeploymentReceipt = {
        id: randomUUID(),
        agentRunUid: input.agentRunUid,
        agentRunName: input.agentRunName,
        agentRunNamespace: input.agentRunNamespace,
        providerName: input.providerName,
        serviceAccount: input.serviceAccount,
        operation: input.operation,
        application: input.application,
        environment: input.environment,
        idempotencyKey: input.idempotencyKey,
        canonicalArgumentHash: input.canonicalArgumentHash,
        state: input.state,
        authorizationMode: input.authorizationMode,
        authorizationReceiptId: input.authorizationReceiptId ?? null,
        approvedBy: input.approvedBy ?? null,
        sourceCommit: input.sourceCommit ?? null,
        ciEvidence: sanitizeRecord(input.ciEvidence),
        freightName: input.freightName ?? null,
        eligibleImageDigests: input.eligibleImageDigests ?? [],
        kargoPromotionName: input.kargoPromotionName ?? null,
        argoRevision: input.argoRevision ?? null,
        diffDigest: input.diffDigest ?? null,
        workloadHealth: sanitizeRecord(input.workloadHealth),
        acceptanceChecks: sanitizeChecks(input.acceptanceChecks),
        lifecycleStages: sanitizeStages(input.lifecycleStages),
        blockers: sanitizeBlockers(input.blockers),
        errorCode: input.errorCode ? redactSensitiveText(input.errorCode, 100) : null,
        errorMessage: input.errorMessage ? redactSensitiveText(input.errorMessage, 512) : null,
        attemptCount: 1,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      }
      byId.set(receipt.id, receipt)
      return structuredClone(receipt)
    },
    attachAcceptanceChecks: async (id, input) => {
      const existing = byId.get(id)
      if (!existing) return null
      const updated: DeploymentReceipt = {
        ...existing,
        acceptanceChecks: sanitizeChecks(input.checks),
        workloadHealth:
          input.workloadHealth !== undefined ? sanitizeRecord(input.workloadHealth) : existing.workloadHealth,
        lifecycleStages: sanitizeStages(input.lifecycleStages),
        blockers: sanitizeBlockers(input.blockers),
        updatedAt: new Date().toISOString(),
      }
      byId.set(id, updated)
      return structuredClone(updated)
    },
    get: async (id) => {
      const found = byId.get(id)
      return found ? structuredClone(found) : null
    },
    findByIdempotencyKey: async (agentRunUid, operation, idempotencyKey) => {
      const existingId = byKey.get(dedupeKey(agentRunUid, operation, idempotencyKey))
      const found = existingId ? byId.get(existingId) : undefined
      return found ? structuredClone(found) : null
    },
    listByAgentRun: async (agentRunUid, limit = 25) =>
      [...byId.values()]
        .filter((receipt) => receipt.agentRunUid === agentRunUid)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, Math.max(1, Math.min(limit, 100)))
        .map((receipt) => structuredClone(receipt)),
    listByApplication: async (application, limit = 25) =>
      [...byId.values()]
        .filter((receipt) => receipt.application === application)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, Math.max(1, Math.min(limit, 100)))
        .map((receipt) => structuredClone(receipt)),
    countRetriesForFreight: async (agentRunUid, application, freightName) =>
      [...byId.values()].filter(
        (receipt) =>
          receipt.agentRunUid === agentRunUid &&
          receipt.application === application &&
          receipt.operation === 'retry_kargo_promotion' &&
          receipt.freightName === freightName &&
          ['in_flight', 'succeeded', 'indeterminate'].includes(receipt.state),
      ).length,
    hasVerifiedDeliveryReceipt: async (agentRunUid) => {
      const receipts = [...byId.values()]
        .filter(
          (receipt) =>
            receipt.agentRunUid === agentRunUid &&
            (receipt.state === 'succeeded' || receipt.state === 'already_satisfied'),
        )
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      for (const receipt of receipts) {
        if (isReceiptVerifiedDelivery(receipt)) return { verified: true, latestReceiptId: receipt.id }
      }
      return { verified: false, latestReceiptId: receipts[0]?.id ?? null }
    },
    ping: async () => undefined,
  }
}

export const __private = {
  isReceiptVerifiedDelivery,
}
