import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { AgentsDatabase } from '../server/db'
import { up } from '../server/migrations/20261214_agents_deployment_mcp_receipts'
import {
  canonicalDeploymentHash,
  createPostgresDeploymentReceiptStore,
  defaultLifecycleStages,
  DeploymentReceiptConflictError,
  type ReserveDeploymentReceiptInput,
} from './receipts'

const url = process.env.AGENTS_STORE_TEST_DATABASE_URL

describe.skipIf(!url)('Deployment MCP durable receipts on PostgreSQL', () => {
  const schema = `deploy_mcp_${crypto.randomUUID().replaceAll('-', '')}`
  let db: Kysely<AgentsDatabase>
  let admin: Pool

  beforeAll(async () => {
    admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE SCHEMA ${schema}`)
    db = new Kysely<AgentsDatabase>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: url, max: 8, options: `-c search_path=${schema},public` }),
      }),
    })
    await up(db)
  })

  afterAll(async () => {
    await db?.destroy()
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      await admin.end()
    }
  })

  const makeInput = (overrides: Partial<ReserveDeploymentReceiptInput> = {}): ReserveDeploymentReceiptInput => ({
    agentRunUid: crypto.randomUUID(),
    agentRunName: 'agy-ultra-deploy-1',
    agentRunNamespace: 'agents',
    providerName: 'agy-ultra',
    serviceAccount: 'agy-ultra',
    operation: 'sync_argo_application',
    application: 'saigak',
    environment: 'production',
    idempotencyKey: `sync-${crypto.randomUUID()}`,
    canonicalArgumentHash: canonicalDeploymentHash({ app: 'saigak', rev: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d' }),
    authorizationMode: 'scope_policy',
    approvedBy: 'oidc:greg',
    sourceCommit: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
    argoRevision: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
    lifecycleStages: defaultLifecycleStages(),
    ...overrides,
  })

  it('gives exactly one concurrent caller reservation & claim ownership and persists across store restarts', async () => {
    const store = createPostgresDeploymentReceiptStore(db)
    const input = makeInput()

    const reservations = await Promise.all(Array.from({ length: 16 }, () => store.reserve(input)))
    expect(reservations.filter((entry) => entry.created)).toHaveLength(1)
    const receiptId = reservations[0]!.receipt.id

    const claims = await Promise.all(Array.from({ length: 8 }, () => store.claim(receiptId)))
    expect(claims.filter((entry) => entry !== null)).toHaveLength(1)

    const restarted = createPostgresDeploymentReceiptStore(db)
    const found = await restarted.findByIdempotencyKey(input.agentRunUid, input.operation, input.idempotencyKey)
    expect(found?.id).toBe(receiptId)
    expect(found?.state).toBe('in_flight')
    expect(found?.attemptCount).toBe(1)

    await expect(
      restarted.reserve({
        ...input,
        canonicalArgumentHash: canonicalDeploymentHash({
          app: 'saigak',
          rev: '0000000000000000000000000000000000000000',
        }),
      }),
    ).rejects.toThrow(DeploymentReceiptConflictError)
  })

  it('distinguishes verified delivery receipts from unverified syncs and redacts secrets before persistence', async () => {
    const store = createPostgresDeploymentReceiptStore(db)
    const input = makeInput()
    const { receipt } = await store.reserve(input)
    await store.claim(receipt.id)

    const observedAt = new Date().toISOString()
    await store.complete(receipt.id, {
      state: 'succeeded',
      errorMessage: 'transient Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig123456789000',
      lifecycleStages: {
        ...defaultLifecycleStages(observedAt),
        reconciliation: { status: 'verified', observedAt },
        rollout: { status: 'verified', observedAt },
        runtimeAcceptance: { status: 'pending', observedAt, blocker: 'checks not run yet' },
      },
      blockers: [
        { code: 'checks_pending', stage: 'runtimeAcceptance', message: 'token=ghp_1234567890abcdefghijklmnop' },
      ],
    })

    const beforeChecks = await store.hasVerifiedDeliveryReceipt(input.agentRunUid)
    expect(beforeChecks.verified).toBe(false)

    const persisted = await store.get(receipt.id)
    expect(persisted?.errorMessage).not.toContain('eyJhbGci')
    expect(JSON.stringify(persisted?.blockers)).not.toContain('ghp_123456')

    await store.attachAcceptanceChecks(receipt.id, {
      checks: [
        {
          id: 'saigak_readyz_interactive',
          application: 'saigak',
          target: 'http://saigak.saigak.svc.cluster.local:11436/readyz',
          status: 'passed',
          httpStatus: 200,
          durationMs: 12,
          observedAt,
          summary: 'Saigak interactive /readyz returned HTTP 200',
        },
      ],
      lifecycleStages: {
        ...defaultLifecycleStages(observedAt),
        reconciliation: { status: 'verified', observedAt },
        rollout: { status: 'verified', observedAt },
        runtimeAcceptance: { status: 'verified', observedAt, evidence: '1/1 checks passed' },
      },
      blockers: [],
    })

    const afterChecks = await store.hasVerifiedDeliveryReceipt(input.agentRunUid)
    expect(afterChecks).toEqual({ verified: true, latestReceiptId: receipt.id })
  })
})
