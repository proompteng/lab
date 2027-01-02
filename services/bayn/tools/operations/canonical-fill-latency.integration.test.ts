import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { sha256 } from '@/src/hash'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { resetAndMigratePostgresSchemaWhere } from '@/src/testing/postgres-schema.test-support'
import { utcInstantFromEpochMillis } from '@/src/time'
import { runTraceFillsPayload } from '@/tools/operations/execution-performance'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const sqlScriptPath = resolve(import.meta.dir, 'canonical-fill-latency.sql')

const sourceRevision = 'a'.repeat(40)
const otherRevision = 'b'.repeat(40)
const accountId = 'paper-main-fill-latency-test'
const otherAccountId = 'paper-other-fill-latency-test'
const generationHash = sha256('fill-latency-gen')
const parentGenerationHash = sha256('fill-latency-parent-gen')
const policyHash = sha256('fill-latency-policy')
const qualRunId = sha256('fill-latency-qual-run')
const protocolHash = sha256('fill-latency-protocol')
const execPolicyHash = sha256('fill-latency-exec-policy')
const execModelHash = sha256('fill-latency-exec-model')
const calendarHash = sha256('fill-latency-calendar')

interface CanonicalFillLatencyReport {
  readonly schemaVersion: string
  readonly status: string
  readonly accountId: string | null
  readonly summary: {
    readonly samples: number
    readonly invalid_clocks: number
    readonly missing_fills: number
    readonly missing_accounting_receipts: number
    readonly repeated_source_identities: number
  }
  readonly unmeasuredSegments: readonly string[]
  readonly events: readonly {
    readonly eventId: string
    readonly sourceEventId: string
    readonly sourceSequence: string
    readonly fillId: string
    readonly cycleId: string | null
    readonly receiptId: string | null
    readonly fillToReceiptMs: number | null
    readonly sourceToReceiptMs: number | null
  }[]
  readonly cycleConfirmations: readonly {
    readonly cycleId: string
    readonly cycleState: string
    readonly totalCycleFills: number
    readonly missingCycleReceipts: number
    readonly completeInWindow: boolean
    readonly firstFillSourceAt: string
    readonly firstFillObservedAt: string
    readonly finalFillEventId: string
    readonly finalFillSourceSequence: string
    readonly finalFillSourceAt: string
    readonly finalFillObservedAt: string
    readonly finalFillReceiptId: string | null
    readonly finalFillAccountedAt: string | null
    readonly allPostingsAccountedAt: string | null
    readonly accountFlatStatus: 'CONFIRMED' | 'OVERLAPPED_OR_REENTERED' | 'UNCONFIRMED'
    readonly accountFlatSnapshotId: string | null
    readonly accountFlatReconciliationId: string | null
    readonly accountFlatSnapshotObservedAt: string | null
    readonly accountFlatConfirmedAt: string | null
    readonly cycleCompletedAt: string | null
    readonly cycleTerminalAt: string | null
    readonly finalFillSourceToObservedMs: number
    readonly finalFillToReceiptMs: number | null
    readonly finalFillToAllPostingsMs: number | null
    readonly finalFillToAccountFlatSnapshotMs: number | null
    readonly finalFillToAccountFlatMs: number | null
    readonly finalFillToCycleTerminalMs: number | null
    readonly lastReceiptToCycleCompletionMs: number | null
    readonly accountFlatToCycleCompletionMs: number | null
    readonly finalFillToCycleCompletionMs: number | null
  }[]
}

const runCanonicalFillLatencySql = (
  startAt: string,
  endAt: string,
  revision: string = sourceRevision,
): CanonicalFillLatencyReport => {
  const proc = Bun.spawnSync(
    [
      'psql',
      '-X',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `source_revision=${revision}`,
      '-v',
      `start_at=${startAt}`,
      '-v',
      `end_at=${endAt}`,
      '-f',
      sqlScriptPath,
      baynTestPostgresUrl!,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (proc.exitCode !== 0) {
    throw new Error(`psql failed (${proc.exitCode}): ${proc.stderr.toString()}`)
  }
  const jsonLine = proc.stdout
    .toString()
    .trim()
    .split('\n')
    .find((line) => line.startsWith('{'))
  if (jsonLine === undefined) {
    throw new Error(`Expected JSON output from canonical-fill-latency.sql, got: ${proc.stdout.toString()}`)
  }
  return JSON.parse(jsonLine) as CanonicalFillLatencyReport
}

const explainCanonicalFillLatencySql = (startAt: string, endAt: string) => {
  const raw = Bun.file(sqlScriptPath).text()
  return raw.then((text) => {
    const queryStart = text.indexOf('WITH scope AS MATERIALIZED')
    const queryEnd = text.lastIndexOf('COMMIT;')
    if (queryStart < 0 || queryEnd < 0) throw new Error('Could not extract query body')
    const queryBody = text
      .slice(queryStart, queryEnd)
      .replaceAll(":'source_revision'", `'${sourceRevision}'`)
      .replaceAll(":'start_at'", `'${startAt}'`)
      .replaceAll(":'end_at'", `'${endAt}'`)
    const sqlText = `EXPLAIN (ANALYZE, FORMAT JSON) ${queryBody}`
    const proc = Bun.spawnSync(['psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', baynTestPostgresUrl!], {
      stdin: new TextEncoder().encode(sqlText),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (proc.exitCode !== 0) {
      throw new Error(`EXPLAIN failed (${proc.exitCode}): ${proc.stderr.toString()}`)
    }
    const parsed = JSON.parse(proc.stdout.toString()) as { 'Execution Time': number; Plan: Record<string, unknown> }[]
    return parsed[0]!
  })
}

const collectPlanNodes = (
  node: Record<string, unknown>,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] => {
  out.push(node)
  const plans = node['Plans']
  if (Array.isArray(plans)) {
    for (const child of plans) {
      if (child !== null && typeof child === 'object') {
        collectPlanNodes(child as Record<string, unknown>, out)
      }
    }
  }
  return out
}

const makeSeedHelpers = (sql: PgClient.PgClient) => {
  let nextSeq = 1
  let nextTransferId = 1

  const seedAuthority = (targetAccountId: string, revision: string, initialAt: string, seedGenHash: string) =>
    Effect.gen(function* () {
      const recId = sha256(`auth-rec:${targetAccountId}`)
      yield* sql`INSERT INTO authority_generations(generation_hash, schema_version, maximum, authority_version, activated_at)
        VALUES (${parentGenerationHash}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${initialAt}::timestamptz)
        ON CONFLICT DO NOTHING`
      yield* sql`INSERT INTO reconciliations(reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
        VALUES (${recId}, 'bayn.paper-reconciliation.v1', ${targetAccountId}, ${recId}, ${recId}, ${recId}, 'EXACT', '[]'::jsonb, ${initialAt}::timestamptz)
        ON CONFLICT DO NOTHING`
      yield* sql`INSERT INTO authority_generations(
        generation_hash, schema_version, activation_schema_version, previous_generation_hash, maximum, authority_version,
        activation_source_revision, activation_image_repository, activation_image_digest,
        strategy_name, strategy_behavior_hash, strategy_parameter_hash, strategy_parameter_schema_version, strategy_protocol_hash,
        account_id, broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
        risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash, research_plan_hash, activated_at
      ) VALUES (
        ${seedGenHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3', ${parentGenerationHash}, 'PAPER', 2,
        ${revision}, 'registry.example/bayn', ${`sha256:${sha256('img')}`},
        'jev', ${sha256('behavior')}, ${sha256('params')}, 'bayn.jev.protocol.v60', ${protocolHash},
        ${targetAccountId}, 'bayn.broker-identity.v2', ${sha256(`broker:${targetAccountId}`)}, 'alpaca', ${BrokerEnvironment.Sandbox},
        ${policyHash}, ${sha256('proof')}, ${recId}, ${recId}, ${sha256('research')}, ${initialAt}::timestamptz
      ) ON CONFLICT DO NOTHING`
      yield* sql`INSERT INTO broker_observations(account_id, source_revision, generation, available, poll_started_at, observed_at, completed_at, snapshot_hash, state_hash)
        VALUES (${targetAccountId}, ${revision}, 1, true, ${initialAt}::timestamptz, ${initialAt}::timestamptz, ${initialAt}::timestamptz, ${sha256(`snap:${targetAccountId}`)}, ${sha256(`state:${targetAccountId}`)})
        ON CONFLICT DO NOTHING`
    })

  const seedCycle = (opts: {
    readonly cycleKey: string
    readonly ordinal: number
    readonly sessionDate: string
    readonly createdAt: string
    readonly state: 'ACTIVE' | 'COMPLETED' | 'NO_TRADE' | 'BLOCKED'
    readonly terminalAt?: string
    readonly targetAccountId?: string
  }) =>
    Effect.gen(function* () {
      const targetAccountId = opts.targetAccountId ?? accountId
      const cycleId = sha256(`cycle:${opts.cycleKey}`)
      const openAt = `${opts.sessionDate}T14:30:00.000Z`
      const closeAt = `${opts.sessionDate}T21:00:00.000Z`
      const subOpenAt = `${opts.sessionDate}T14:31:00.000Z`
      const subCutoffAt = `${opts.sessionDate}T20:55:00.000Z`
      const cycleDecisionHash = sha256(`cycle-decision:${opts.cycleKey}`)
      const snapshotId = sha256(`cycle-snap:${opts.cycleKey}`)
      const activeAt = utcInstantFromEpochMillis(Date.parse(opts.createdAt) + 1)
      const shadowDoc = {
        schemaVersion: 'bayn.paper-cycle-decision.v2',
        mode: 'PAPER',
        dispatchable: true,
        contentHash: cycleDecisionHash,
        createdAt: activeAt,
        bindings: { cycleId },
        cycleKey: opts.cycleKey,
      }

      const termAt = opts.terminalAt ?? activeAt
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE autonomous_cycles DISABLE TRIGGER USER`
          yield* sql`INSERT INTO autonomous_cycles(
            cycle_id, schema_version, identity_schema_version, strategy_name, qualification_run_id,
            strategy_protocol_hash, account_id, execution_policy_schema_version, execution_policy_hash,
            strategy_execution_model_hash, submission_window_ms, window_schema_version,
            execution_calendar_schema_version, execution_calendar_source, execution_calendar_hash,
            execution_session_date, submission_open_at, execution_open_at, execution_close_at,
            submission_cutoff_at, warmup_after_open_ms, submission_cutoff_before_close_ms,
            entry_attempt_ordinal, state, snapshot_id, decision_hash, terminal_reason,
            state_version, created_at, updated_at, terminal_at
          ) VALUES (
            ${cycleId}, 'bayn.autonomous-cycle.v4', 'bayn.autonomous-cycle-identity.v4', 'jev', ${qualRunId},
            ${protocolHash}, ${targetAccountId}, 'bayn.autonomous-cycle-execution-policy.v3', ${execPolicyHash},
            ${execModelHash}, ${Date.parse(subCutoffAt) - Date.parse(subOpenAt)}, 'bayn.autonomous-cycle-window.v3',
            'bayn.alpaca-market-calendar-observation.v2', 'alpaca-v2-calendar', ${calendarHash}, ${opts.sessionDate}::date,
            ${subOpenAt}::timestamptz, ${openAt}::timestamptz, ${closeAt}::timestamptz,
            ${subCutoffAt}::timestamptz, 60000, 300000,
            ${opts.ordinal}, ${opts.state},
            ${opts.state === 'ACTIVE' ? null : snapshotId},
            ${opts.state === 'COMPLETED' || opts.state === 'NO_TRADE' ? cycleDecisionHash : null},
            ${opts.state === 'BLOCKED' ? 'BLOCKED_RECONCILIATION' : null},
            ${opts.state === 'ACTIVE' ? 2 : 4},
            ${opts.createdAt}::timestamptz,
            ${opts.state === 'ACTIVE' ? activeAt : termAt}::timestamptz,
            ${opts.state === 'ACTIVE' ? null : termAt}::timestamptz
          )`
          if (opts.state === 'COMPLETED' || opts.state === 'NO_TRADE') {
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id, schema_version, document, created_at)
              VALUES (${cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(shadowDoc)}, ${activeAt}::timestamptz)`
          }
          yield* sql`SET CONSTRAINTS ALL IMMEDIATE`
          yield* sql`ALTER TABLE autonomous_cycles ENABLE TRIGGER USER`
        }),
      )
      return cycleId
    })

  const seedIntentAndFill = (opts: {
    readonly key: string
    readonly cycleId: string | null
    readonly symbol: string
    readonly side: 'BUY' | 'SELL'
    readonly occurredAt: string
    readonly observedAt: string
    readonly recordedAt?: string | null
    readonly sourceSequence?: number
    readonly eventIdOverride?: string
    readonly targetAccountId?: string
    readonly targetGenHash?: string
  }) =>
    Effect.gen(function* () {
      const targetAccountId = opts.targetAccountId ?? accountId
      const targetGenHash = opts.targetGenHash ?? generationHash
      const eventId = opts.eventIdOverride ?? sha256(`event:${opts.key}`)
      const seq = opts.sourceSequence ?? nextSeq++
      const fillId = `fill-${opts.key}`
      const orderId = `ord-${opts.key}`
      const clientOrderId = `cid-${opts.key}`
      const quantityAtoms = 1_000_000_000n
      const priceAtoms = 100_000_000_000n
      const limitPriceMicros = 100_000_000n
      const notionalMicros = 100_000_000n
      const intentId = opts.cycleId === null ? null : sha256(`intent:${opts.key}`)

      if (intentId !== null && opts.cycleId !== null) {
        yield* sql`INSERT INTO intents(
          intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
          quantity_atoms, notional_limit_micros, limit_price_micros, state, created_at, updated_at,
          strategy_name, cycle_id, decision_hash, policy_hash, authority_generation_hash
        ) VALUES (
          ${intentId}, 'bayn.execution-intent.v5', ${targetAccountId}, ${clientOrderId}, ${opts.symbol},
          ${opts.side}, 'LIMIT', 'DAY', ${quantityAtoms.toString()}, ${notionalMicros.toString()},
          ${limitPriceMicros.toString()}, 'PLANNED', ${opts.occurredAt}::timestamptz, ${opts.occurredAt}::timestamptz,
          'jev', ${opts.cycleId}, ${sha256(`decision:${opts.key}`)}, ${policyHash}, ${targetGenHash}
        )`
      }

      const sourceTs = opts.occurredAt.replace(/(\.\d{3})Z$/, '$1000000Z').replace(/(?<!\.\d{9})Z$/, '.000000000Z')
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events(
            event_id, schema_version, content_hash, event_kind, broker,
            account_id, source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES (
            ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'FILL', 'ALPACA',
            ${targetAccountId}, ${`src:${opts.key}`}, ${seq}, ${opts.occurredAt}::timestamptz, ${opts.observedAt}::timestamptz
          )`
          yield* sql`INSERT INTO fills(
            event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
            intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
          ) VALUES (
            ${eventId}, ${targetAccountId}, 'bayn.fill.v2', ${fillId}, ${orderId}, ${clientOrderId},
            ${intentId}, ${opts.symbol}, ${opts.side}, ${quantityAtoms.toString()}, ${priceAtoms.toString()},
            0, ${sourceTs}
          )`
        }),
      )

      let receiptId: string | null = null
      if (opts.recordedAt !== undefined && opts.recordedAt !== null) {
        const txId = sha256(`tx:${opts.key}`)
        receiptId = sha256(`rcpt:${opts.key}`)
        const isBuy = opts.side === 'BUY'
        yield* sql`INSERT INTO accounting_transactions(
          transaction_id, schema_version, broker_event_id, intent_id, account_id, symbol, side,
          quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
          quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at
        ) VALUES (
          ${txId}, 'bayn.accounting-transaction.v2', ${eventId}, ${intentId}, ${targetAccountId}, ${opts.symbol},
          ${opts.side}, ${quantityAtoms.toString()}, ${priceAtoms.toString()}, ${notionalMicros.toString()},
          0, ${notionalMicros.toString()}, 0,
          ${(isBuy ? quantityAtoms : -quantityAtoms).toString()},
          ${(isBuy ? notionalMicros : -notionalMicros).toString()},
          ${(isBuy ? -notionalMicros : notionalMicros).toString()},
          ${sha256(`plan:${opts.key}`)}, ${txId}, ${opts.occurredAt}::timestamptz
        )`
        yield* sql`INSERT INTO accounting_receipts(
          receipt_id, schema_version, broker_event_id, intent_id, tigerbeetle_cluster_id, tigerbeetle_ledger,
          account_ids, transfer_ids, debit_micros, credit_micros, content_hash, recorded_at
        ) VALUES (
          ${receiptId}, 'bayn.paper-accounting-receipt.v1', ${eventId}, ${intentId}, 1, 1,
          ARRAY[1, 2]::numeric[], ARRAY[${nextTransferId++}]::numeric[],
          ${notionalMicros.toString()}, ${notionalMicros.toString()}, ${receiptId}, ${opts.recordedAt}::timestamptz
        )`
      }
      return { eventId, receiptId, sourceSequence: String(seq) }
    })

  const seedAccountSnapshotEvent = (key: string, at: string, targetAccountId: string = accountId) =>
    Effect.gen(function* () {
      const eventId = sha256(`acct-event:${key}`)
      const seq = nextSeq++
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events(
            event_id, schema_version, content_hash, event_kind, broker,
            account_id, source_event_id, source_sequence, occurred_at, observed_at
          ) VALUES (
            ${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ACCOUNT', 'ALPACA',
            ${targetAccountId}, ${`account:${key}`}, ${seq}, ${at}::timestamptz, ${at}::timestamptz
          )`
          yield* sql`INSERT INTO account_snapshots(
            event_id, account_id, schema_version, status, currency, cash_micros, equity_micros, buying_power_micros
          ) VALUES (
            ${eventId}, ${targetAccountId}, 'bayn.paper-account-snapshot.v2', 'ACTIVE', 'USD',
            100000000000, 100000000000, 100000000000
          )`
        }),
      )
      return eventId
    })

  const seedFlatReconciliation = (opts: {
    readonly key: string
    readonly snapshotObservedAt: string
    readonly reconciledAt: string
    readonly positionCount?: number
    readonly ingestionOrderTrusted?: boolean
    readonly status?: 'EXACT' | 'DISCREPANCY'
    readonly attachSnapshot?: boolean
    readonly targetAccountId?: string
    readonly snapshotAccountId?: string
  }) =>
    Effect.gen(function* () {
      const targetAccountId = opts.targetAccountId ?? accountId
      const snapshotAccountId = opts.snapshotAccountId ?? targetAccountId
      const snapshotId = sha256(`ps:${opts.key}`)
      const recId = sha256(`rec:${opts.key}`)
      const trusted = opts.ingestionOrderTrusted ?? true
      const positionCount = opts.positionCount ?? 0
      const status = opts.status ?? 'EXACT'
      const attach = opts.attachSnapshot ?? true
      const expectedHash = sha256(`exp:${opts.key}`)
      const observedHash = status === 'EXACT' ? expectedHash : sha256(`obs:${opts.key}`)
      const discrepancies = status === 'EXACT' ? [] : [{ code: 'QTY_MISMATCH' }]
      const accountEventId = attach
        ? yield* seedAccountSnapshotEvent(opts.key, opts.snapshotObservedAt, snapshotAccountId)
        : null

      yield* sql`INSERT INTO position_snapshots(
        snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash, ingestion_order_trusted
      ) VALUES (
        ${snapshotId}, 'bayn.paper-position-snapshot.v1', ${snapshotAccountId}, ${sha256(`ps-src:${opts.key}`)},
        ${opts.snapshotObservedAt}::timestamptz, ${positionCount}, ${snapshotId}, ${trusted}
      )`
      yield* sql`INSERT INTO reconciliations(
        reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash,
        status, discrepancies, reconciled_at, account_event_id, position_snapshot_id
      ) VALUES (
        ${recId}, 'bayn.paper-reconciliation.v1', ${targetAccountId}, ${expectedHash}, ${observedHash}, ${recId},
        ${status}, ${sql.json(discrepancies)}, ${opts.reconciledAt}::timestamptz,
        ${accountEventId}, ${attach && snapshotAccountId === targetAccountId ? snapshotId : null}
      )`
      return { snapshotId, recId }
    })

  return { seedAuthority, seedCycle, seedIntentAndFill, seedAccountSnapshotEvent, seedFlatReconciliation }
}

describePostgres('canonical-fill-latency.sql PostgreSQL accuracy and indexing', () => {
  const runtime = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(baynTestPostgresUrl!), maxConnections: 2 }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  )

  beforeEach(async () => {
    await runtime.runPromise(resetAndMigratePostgresSchemaWhere((id) => id <= 299))
  })

  afterAll(async () => {
    await runtime.dispose()
  })

  test('matches Dec 31 NVDA 4-fill calibration, handles out-of-order postings, tie-breaking, and incomplete windows', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const h = makeSeedHelpers(sql)
        yield* h.seedAuthority(accountId, sourceRevision, '2026-12-31T14:00:00.000Z', generationHash)

        // 1. Dec 31 NVDA 4-fill calibration:
        // final fill occurred 18:00:40.041Z -> observed 18:00:40.078Z (+37ms)
        // -> receipt 18:00:48.685Z (+8607ms) -> account-flat 18:00:48.696Z (+8618ms)
        // -> cycle COMPLETED terminal 18:01:07.277Z (+27199ms).
        const nvdaCycle = yield* h.seedCycle({
          cycleKey: 'nvda-dec31',
          ordinal: 1,
          sessionDate: '2026-12-31',
          createdAt: '2026-12-31T17:50:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-31T18:01:07.277Z',
        })
        yield* h.seedIntentAndFill({
          key: 'nvda-1',
          cycleId: nvdaCycle,
          symbol: 'NVDA',
          side: 'BUY',
          occurredAt: '2026-12-31T17:55:00.000Z',
          observedAt: '2026-12-31T17:55:00.040Z',
          recordedAt: '2026-12-31T17:55:01.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'nvda-2',
          cycleId: nvdaCycle,
          symbol: 'NVDA',
          side: 'BUY',
          occurredAt: '2026-12-31T17:55:05.000Z',
          observedAt: '2026-12-31T17:55:05.030Z',
          recordedAt: '2026-12-31T17:55:06.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'nvda-3',
          cycleId: nvdaCycle,
          symbol: 'NVDA',
          side: 'SELL',
          occurredAt: '2026-12-31T18:00:39.500Z',
          observedAt: '2026-12-31T18:00:39.530Z',
          recordedAt: '2026-12-31T18:00:45.000Z',
        })
        const nvdaFinal = yield* h.seedIntentAndFill({
          key: 'nvda-4',
          cycleId: nvdaCycle,
          symbol: 'NVDA',
          side: 'SELL',
          occurredAt: '2026-12-31T18:00:40.041Z',
          observedAt: '2026-12-31T18:00:40.078Z',
          recordedAt: '2026-12-31T18:00:48.685Z',
        })
        const nvdaFlat = yield* h.seedFlatReconciliation({
          key: 'nvda-flat',
          snapshotObservedAt: '2026-12-31T18:00:48.690Z',
          reconciledAt: '2026-12-31T18:00:48.696Z',
        })

        // 2. Out-of-order observation & posting + tie-breaking on equal occurred_at:
        // Earlier fill (seq=10) observed & posted AFTER final fill (seq=20, equal occurred_at).
        const oooCycle = yield* h.seedCycle({
          cycleKey: 'ooo-tie',
          ordinal: 2,
          sessionDate: '2026-12-31',
          createdAt: '2026-12-31T18:10:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-31T18:11:30.000Z',
        })
        const oooEarlier = yield* h.seedIntentAndFill({
          key: 'ooo-early',
          cycleId: oooCycle,
          symbol: 'AMD',
          side: 'BUY',
          occurredAt: '2026-12-31T18:11:00.000Z',
          observedAt: '2026-12-31T18:11:05.000Z',
          recordedAt: '2026-12-31T18:11:20.000Z',
          sourceSequence: 1001,
          eventIdOverride: `f${'0'.repeat(63)}`,
        })
        const oooMid = yield* h.seedIntentAndFill({
          key: 'ooo-mid',
          cycleId: oooCycle,
          symbol: 'AMD',
          side: 'SELL',
          occurredAt: '2026-12-31T18:11:00.000Z',
          observedAt: '2026-12-31T18:11:00.200Z',
          recordedAt: '2026-12-31T18:11:01.200Z',
          sourceSequence: 1002,
          eventIdOverride: `1${'0'.repeat(63)}`,
        })
        const oooFinal = yield* h
          .seedIntentAndFill({
            key: 'ooo-final',
            cycleId: oooCycle,
            symbol: 'AMD',
            side: 'SELL',
            occurredAt: '2026-12-31T18:11:00.000Z',
            observedAt: '2026-12-31T18:11:00.100Z',
            recordedAt: '2026-12-31T18:11:00.500Z',
            sourceSequence: 1002,
            eventIdOverride: `2${'0'.repeat(63)}`,
          })
          .pipe(Effect.exit)
        // source_sequence is unique per account; use distinct seqs for source_sequence tie-break check
        expect(oooFinal._tag).toBe('Failure')
        const oooTrueFinal = yield* h.seedIntentAndFill({
          key: 'ooo-true-final',
          cycleId: oooCycle,
          symbol: 'AMD',
          side: 'SELL',
          occurredAt: '2026-12-31T18:11:00.000Z',
          observedAt: '2026-12-31T18:11:00.100Z',
          recordedAt: '2026-12-31T18:11:00.500Z',
          sourceSequence: 1003,
          eventIdOverride: `2${'0'.repeat(63)}`,
        })
        void oooEarlier
        void oooMid
        yield* h.seedFlatReconciliation({
          key: 'ooo-flat',
          snapshotObservedAt: '2026-12-31T18:11:21.000Z',
          reconciledAt: '2026-12-31T18:11:22.000Z',
        })

        // 3. Incomplete window: entry fill inside [17:50, 18:20), closing fill after 18:20.
        const splitCycle = yield* h.seedCycle({
          cycleKey: 'split-window',
          ordinal: 3,
          sessionDate: '2026-12-31',
          createdAt: '2026-12-31T18:15:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-31T18:25:10.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'split-entry',
          cycleId: splitCycle,
          symbol: 'MSFT',
          side: 'BUY',
          occurredAt: '2026-12-31T18:19:00.000Z',
          observedAt: '2026-12-31T18:19:00.020Z',
          recordedAt: '2026-12-31T18:19:00.200Z',
        })
        const splitExit = yield* h.seedIntentAndFill({
          key: 'split-exit',
          cycleId: splitCycle,
          symbol: 'MSFT',
          side: 'SELL',
          occurredAt: '2026-12-31T18:25:00.000Z',
          observedAt: '2026-12-31T18:25:00.050Z',
          recordedAt: '2026-12-31T18:25:00.500Z',
        })

        const report = runCanonicalFillLatencySql('2026-12-31T17:50:00Z', '2026-12-31T18:20:00Z')
        expect(report.status).toBe('MEASURED')
        expect(report.unmeasuredSegments).toContain('per_symbol_flat_exposure')
        expect(report.unmeasuredSegments).toContain('broker_side_flat_timestamp')

        const nvda = report.cycleConfirmations.find((c) => c.cycleId === nvdaCycle)!
        expect(nvda.totalCycleFills).toBe(4)
        expect(nvda.missingCycleReceipts).toBe(0)
        expect(nvda.completeInWindow).toBe(true)
        expect(nvda.finalFillEventId).toBe(nvdaFinal.eventId)
        expect(nvda.finalFillReceiptId).toBe(nvdaFinal.receiptId)
        expect(nvda.finalFillSourceToObservedMs).toBe(37)
        expect(nvda.finalFillToReceiptMs).toBe(8607)
        expect(nvda.finalFillToAllPostingsMs).toBe(8607)
        expect(nvda.accountFlatStatus).toBe('CONFIRMED')
        expect(nvda.accountFlatSnapshotId).toBe(nvdaFlat.snapshotId)
        expect(nvda.accountFlatReconciliationId).toBe(nvdaFlat.recId)
        expect(nvda.finalFillToAccountFlatMs).toBe(8618)
        expect(nvda.finalFillToCycleTerminalMs).toBe(27199)
        expect(nvda.finalFillToCycleCompletionMs).toBe(27199)
        expect(nvda.accountFlatToCycleCompletionMs).toBe(27199 - 8618)

        // Out-of-order: final fill clocks all come from seq=1003, NOT seq=1001's slower observation/posting!
        const ooo = report.cycleConfirmations.find((c) => c.cycleId === oooCycle)!
        expect(ooo.finalFillEventId).toBe(oooTrueFinal.eventId)
        expect(ooo.finalFillSourceSequence).toBe('1003')
        expect(ooo.finalFillReceiptId).toBe(oooTrueFinal.receiptId)
        expect(ooo.finalFillSourceToObservedMs).toBe(100)
        expect(ooo.finalFillToReceiptMs).toBe(400) // 18:11:00.500 - 18:11:00.100
        expect(ooo.finalFillToAllPostingsMs).toBe(19900) // 18:11:20.000 (seq 1001!) - 18:11:00.100
        expect(ooo.lastReceiptToCycleCompletionMs).toBe(10000) // 18:11:30.000 - 18:11:20.000
        expect(ooo.finalFillToCycleCompletionMs).toBe(29900) // 18:11:30.000 - 18:11:00.100

        // Incomplete window uses closing fill outside [start_at, end_at) and marks completeInWindow = false.
        const split = report.cycleConfirmations.find((c) => c.cycleId === splitCycle)!
        expect(split.finalFillEventId).toBe(splitExit.eventId)
        expect(split.completeInWindow).toBe(false)

        // Consumer round-trip over real SQL JSON output.
        const traced = runTraceFillsPayload(report)
        expect(traced.kind).toBe('canonical-fill-latency')
        if (traced.kind === 'canonical-fill-latency') {
          expect(traced.finalFillToAccountFlatLatency.count).toBe(2)
          expect(traced.finalFillToAccountFlatLatency.totalEligible).toBe(3)
          expect(traced.finalFillToCycleCompletionLatency.count).toBe(2)
          expect(traced.censoredCycles).toBe(1)
        }
      }),
    )
  })

  test('filters untrusted flat snapshots, blocks overlap/re-entry misattribution, preserves NO_TRADE flat, retains signed negatives, and stays indexed', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const h = makeSeedHelpers(sql)
        yield* h.seedAuthority(accountId, sourceRevision, '2026-12-30T14:00:00.000Z', generationHash)
        yield* h.seedAuthority(otherAccountId, otherRevision, '2026-12-30T14:00:00.000Z', sha256('other-gen'))

        // A. Trusted flat evidence filtering (ignore untrusted, non-flat, stale, wrong account, null snapshot, reconciled<snapshot, discrepancy).
        const filterCycle = yield* h.seedCycle({
          cycleKey: 'filter-flat',
          ordinal: 1,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-30T15:02:00.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'filter-fill',
          cycleId: filterCycle,
          symbol: 'AAPL',
          side: 'SELL',
          occurredAt: '2026-12-30T15:01:00.000Z',
          observedAt: '2026-12-30T15:01:00.100Z',
          recordedAt: '2026-12-30T15:01:00.200Z',
        })
        // Untrusted snapshot
        yield* h.seedFlatReconciliation({
          key: 'bad-untrusted',
          snapshotObservedAt: '2026-12-30T15:01:01.000Z',
          reconciledAt: '2026-12-30T15:01:02.000Z',
          ingestionOrderTrusted: false,
        })
        // Non-flat snapshot
        yield* h.seedFlatReconciliation({
          key: 'bad-nonflat',
          snapshotObservedAt: '2026-12-30T15:01:02.000Z',
          reconciledAt: '2026-12-30T15:01:03.000Z',
          positionCount: 1,
        })
        // Stale snapshot (before last fill observation)
        yield* h.seedFlatReconciliation({
          key: 'bad-stale',
          snapshotObservedAt: '2026-12-30T15:01:00.050Z',
          reconciledAt: '2026-12-30T15:01:04.000Z',
        })
        // Wrong account
        yield* h.seedFlatReconciliation({
          key: 'bad-account',
          snapshotObservedAt: '2026-12-30T15:01:04.000Z',
          reconciledAt: '2026-12-30T15:01:05.000Z',
          targetAccountId: otherAccountId,
        })
        // NULL position_snapshot_id
        yield* h.seedFlatReconciliation({
          key: 'bad-null-snap',
          snapshotObservedAt: '2026-12-30T15:01:05.000Z',
          reconciledAt: '2026-12-30T15:01:06.000Z',
          attachSnapshot: false,
        })
        // reconciled_at < ps.observed_at
        yield* h.seedFlatReconciliation({
          key: 'bad-rec-before-snap',
          snapshotObservedAt: '2026-12-30T15:01:08.000Z',
          reconciledAt: '2026-12-30T15:01:07.000Z',
        })
        // DISCREPANCY
        yield* h.seedFlatReconciliation({
          key: 'bad-discrepancy',
          snapshotObservedAt: '2026-12-30T15:01:07.000Z',
          reconciledAt: '2026-12-30T15:01:08.000Z',
          status: 'DISCREPANCY',
        })
        // First VALID trusted flat reconciliation!
        const goodFlat = yield* h.seedFlatReconciliation({
          key: 'good-flat',
          snapshotObservedAt: '2026-12-30T15:01:09.000Z',
          reconciledAt: '2026-12-30T15:01:10.000Z',
        })

        // B. NO_TRADE cycle starting before C1's final fill must NOT block C1's genuine flat confirmation.
        yield* h.seedCycle({
          cycleKey: 'notrade-overlap',
          ordinal: 2,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:00:30.000Z',
          state: 'NO_TRADE',
          terminalAt: '2026-12-30T15:00:40.000Z',
        })

        // C. Overlapping cycle C2 started before C1's final fill and closing later -> C1 OVERLAPPED_OR_REENTERED, C2 CONFIRMED.
        const ov1 = yield* h.seedCycle({
          cycleKey: 'ov-1',
          ordinal: 3,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:10:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-30T15:11:05.000Z',
        })
        const ov2 = yield* h.seedCycle({
          cycleKey: 'ov-2',
          ordinal: 4,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:10:30.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-30T15:12:10.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'ov-1-exit',
          cycleId: ov1,
          symbol: 'QQQ',
          side: 'SELL',
          occurredAt: '2026-12-30T15:11:00.000Z',
          observedAt: '2026-12-30T15:11:00.050Z',
          recordedAt: '2026-12-30T15:11:00.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 'ov-2-exit',
          cycleId: ov2,
          symbol: 'SPY',
          side: 'SELL',
          occurredAt: '2026-12-30T15:12:00.000Z',
          observedAt: '2026-12-30T15:12:00.050Z',
          recordedAt: '2026-12-30T15:12:00.200Z',
        })
        const ov2Flat = yield* h.seedFlatReconciliation({
          key: 'ov-2-flat',
          snapshotObservedAt: '2026-12-30T15:12:01.000Z',
          reconciledAt: '2026-12-30T15:12:02.000Z',
        })

        // D. Re-entry cycle filling after C1's final fill before any flat snapshot -> C1 OVERLAPPED_OR_REENTERED.
        const re1 = yield* h.seedCycle({
          cycleKey: 're-1',
          ordinal: 5,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:20:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-30T15:21:05.000Z',
        })
        const re2 = yield* h.seedCycle({
          cycleKey: 're-2',
          ordinal: 6,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:21:01.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-30T15:22:10.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 're-1-exit',
          cycleId: re1,
          symbol: 'NVDA',
          side: 'SELL',
          occurredAt: '2026-12-30T15:21:00.000Z',
          observedAt: '2026-12-30T15:21:00.050Z',
          recordedAt: '2026-12-30T15:21:00.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 're-2-entry',
          cycleId: re2,
          symbol: 'NVDA',
          side: 'BUY',
          occurredAt: '2026-12-30T15:21:02.000Z',
          observedAt: '2026-12-30T15:21:02.050Z',
          recordedAt: '2026-12-30T15:21:02.200Z',
        })
        yield* h.seedFlatReconciliation({
          key: 're-2-flat',
          snapshotObservedAt: '2026-12-30T15:22:01.000Z',
          reconciledAt: '2026-12-30T15:22:02.000Z',
        })

        // E. BLOCKED cycle + missing earlier receipt + signed negative interval (recorded_at < observed_at).
        const blockedCycle = yield* h.seedCycle({
          cycleKey: 'blocked-cycle',
          ordinal: 7,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:30:00.000Z',
          state: 'BLOCKED',
          terminalAt: '2026-12-30T15:30:10.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'blocked-missing-rcpt',
          cycleId: blockedCycle,
          symbol: 'META',
          side: 'BUY',
          occurredAt: '2026-12-30T15:30:01.000Z',
          observedAt: '2026-12-30T15:30:01.100Z',
          recordedAt: null,
        })
        yield* h.seedIntentAndFill({
          key: 'blocked-final-neg',
          cycleId: blockedCycle,
          symbol: 'META',
          side: 'SELL',
          occurredAt: '2026-12-30T15:30:02.000Z',
          observedAt: '2026-12-30T15:30:02.500Z',
          recordedAt: '2026-12-30T15:30:02.400Z', // -100ms signed interval!
        })

        // F. Missing receipt on final fill sets both finalFillToReceiptMs and finalFillToAllPostingsMs to NULL.
        const missingFinalCycle = yield* h.seedCycle({
          cycleKey: 'missing-final-rcpt',
          ordinal: 8,
          sessionDate: '2026-12-30',
          createdAt: '2026-12-30T15:40:00.000Z',
          state: 'ACTIVE',
        })
        yield* h.seedIntentAndFill({
          key: 'mf-1',
          cycleId: missingFinalCycle,
          symbol: 'TSLA',
          side: 'BUY',
          occurredAt: '2026-12-30T15:40:01.000Z',
          observedAt: '2026-12-30T15:40:01.050Z',
          recordedAt: '2026-12-30T15:40:01.150Z',
        })
        yield* h.seedIntentAndFill({
          key: 'mf-2',
          cycleId: missingFinalCycle,
          symbol: 'TSLA',
          side: 'SELL',
          occurredAt: '2026-12-30T15:40:02.000Z',
          observedAt: '2026-12-30T15:40:02.050Z',
          recordedAt: null,
        })

        const report = runCanonicalFillLatencySql('2026-12-30T15:00:00Z', '2026-12-30T15:50:00Z')
        expect(report.status).toBe('MEASURED')

        const filtered = report.cycleConfirmations.find((c) => c.cycleId === filterCycle)!
        expect(filtered.accountFlatStatus).toBe('CONFIRMED')
        expect(filtered.accountFlatSnapshotId).toBe(goodFlat.snapshotId)
        expect(filtered.accountFlatReconciliationId).toBe(goodFlat.recId)
        expect(filtered.finalFillToAccountFlatMs).toBe(9900)

        const cOv1 = report.cycleConfirmations.find((c) => c.cycleId === ov1)!
        expect(cOv1.accountFlatStatus).toBe('OVERLAPPED_OR_REENTERED')
        expect(cOv1.accountFlatConfirmedAt).toBeNull()
        expect(cOv1.finalFillToAccountFlatMs).toBeNull()
        const cOv2 = report.cycleConfirmations.find((c) => c.cycleId === ov2)!
        expect(cOv2.accountFlatStatus).toBe('CONFIRMED')
        expect(cOv2.accountFlatSnapshotId).toBe(ov2Flat.snapshotId)

        const cRe1 = report.cycleConfirmations.find((c) => c.cycleId === re1)!
        expect(cRe1.accountFlatStatus).toBe('OVERLAPPED_OR_REENTERED')
        expect(cRe1.accountFlatConfirmedAt).toBeNull()
        expect(cRe1.finalFillToAccountFlatMs).toBeNull()

        const cBlocked = report.cycleConfirmations.find((c) => c.cycleId === blockedCycle)!
        expect(cBlocked.cycleState).toBe('BLOCKED')
        expect(cBlocked.cycleCompletedAt).toBeNull()
        expect(cBlocked.finalFillToCycleCompletionMs).toBeNull()
        expect(cBlocked.finalFillToCycleTerminalMs).toBe(7500)
        expect(cBlocked.completeInWindow).toBe(false)
        expect(cBlocked.finalFillToReceiptMs).toBe(-100) // signed negative retained!
        expect(cBlocked.finalFillToAllPostingsMs).toBeNull() // missing earlier receipt!

        const cMissingFinal = report.cycleConfirmations.find((c) => c.cycleId === missingFinalCycle)!
        expect(cMissingFinal.finalFillToReceiptMs).toBeNull()
        expect(cMissingFinal.finalFillToAllPostingsMs).toBeNull()
        expect(cMissingFinal.completeInWindow).toBe(false)

        const traced = runTraceFillsPayload(report)
        expect(traced.kind).toBe('canonical-fill-latency')
        if (traced.kind === 'canonical-fill-latency') {
          expect(traced.negativeIntervalCount).toBeGreaterThanOrEqual(2)
        }

        // G. Seed distractor rows and verify indexed bounded EXPLAIN (ANALYZE, FORMAT JSON).
        yield* sql`INSERT INTO position_snapshots(
          snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash, ingestion_order_trusted
        )
        SELECT
          md5('dist-ps-' || g)::text || md5('dist-ps-b-' || g)::text,
          'bayn.paper-position-snapshot.v1',
          CASE WHEN g % 2 = 0 THEN ${otherAccountId} ELSE ${accountId} END,
          md5('dist-src-' || g)::text || md5('dist-src-b-' || g)::text,
          ('2026-12-29T00:00:00Z'::timestamptz + (g || ' seconds')::interval),
          0,
          md5('dist-ch-' || g)::text || md5('dist-ch-b-' || g)::text,
          true
        FROM generate_series(1, 300) AS g`

        yield* sql`INSERT INTO reconciliations(
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash,
          status, discrepancies, reconciled_at
        )
        SELECT
          md5('dist-rec-' || g)::text || md5('dist-rec-b-' || g)::text,
          'bayn.paper-reconciliation.v1',
          CASE WHEN g % 2 = 0 THEN ${otherAccountId} ELSE ${accountId} END,
          md5('dist-exp-' || g)::text || md5('dist-exp-b-' || g)::text,
          md5('dist-exp-' || g)::text || md5('dist-exp-b-' || g)::text,
          md5('dist-rec-' || g)::text || md5('dist-rec-b-' || g)::text,
          'EXACT',
          '[]'::jsonb,
          ('2026-12-29T00:00:00Z'::timestamptz + (g || ' seconds')::interval)
        FROM generate_series(1, 300) AS g`

        yield* sql`ANALYZE broker_events, fills, intents, accounting_receipts, position_snapshots, reconciliations, autonomous_cycles`
        const explain = yield* Effect.promise(() =>
          explainCanonicalFillLatencySql('2026-12-30T15:00:00Z', '2026-12-30T15:50:00Z'),
        )
        expect(explain['Execution Time']).toBeLessThan(1000)
        const nodes = collectPlanNodes(explain.Plan)
        const recSeqScan = nodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'reconciliations')
        const psSeqScan = nodes.some(
          (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'position_snapshots',
        )
        expect(recSeqScan).toBe(false)
        expect(psSeqScan).toBe(false)
      }),
    )
  })

  test('blocks rec.reconciled_at after later fill, detects complete-timeline overlap beyond 1h and late-observed fills, and censors unconfirmed flat evidence', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const h = makeSeedHelpers(sql)
        yield* h.seedAuthority(accountId, sourceRevision, '2026-12-29T14:00:00.000Z', generationHash)

        // 1. rec.reconciled_at after a later fill (while ps.observed_at was before it) -> C1 OVERLAPPED_OR_REENTERED.
        const rLate1 = yield* h.seedCycle({
          cycleKey: 'rlate-1',
          ordinal: 1,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T10:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T10:09:00.000Z',
        })
        const rLate2 = yield* h.seedCycle({
          cycleKey: 'rlate-2',
          ordinal: 2,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T10:04:00.000Z',
          state: 'ACTIVE',
        })
        yield* h.seedIntentAndFill({
          key: 'rlate-1-exit',
          cycleId: rLate1,
          symbol: 'NVDA',
          side: 'SELL',
          occurredAt: '2026-12-29T10:00:00.000Z',
          observedAt: '2026-12-29T10:00:00.050Z',
          recordedAt: '2026-12-29T10:00:00.500Z',
        })
        yield* h.seedFlatReconciliation({
          key: 'rlate-1-flat',
          snapshotObservedAt: '2026-12-29T10:02:00.000Z',
          reconciledAt: '2026-12-29T10:08:00.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'rlate-2-entry',
          cycleId: rLate2,
          symbol: 'NVDA',
          side: 'BUY',
          occurredAt: '2026-12-29T10:05:00.000Z',
          observedAt: '2026-12-29T10:05:00.050Z',
          recordedAt: '2026-12-29T10:05:00.500Z',
        })

        // 2. Valid flat strictly before later re-entry -> C1 CONFIRMED at 10:14:00Z (no false censoring).
        const ok1 = yield* h.seedCycle({
          cycleKey: 'ok-before-reentry-1',
          ordinal: 3,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T10:10:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T10:14:10.000Z',
        })
        const ok2 = yield* h.seedCycle({
          cycleKey: 'ok-before-reentry-2',
          ordinal: 4,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T10:14:30.000Z',
          state: 'ACTIVE',
        })
        yield* h.seedIntentAndFill({
          key: 'ok1-exit',
          cycleId: ok1,
          symbol: 'MSFT',
          side: 'SELL',
          occurredAt: '2026-12-29T10:10:00.000Z',
          observedAt: '2026-12-29T10:10:00.040Z',
          recordedAt: '2026-12-29T10:10:00.400Z',
        })
        const ok1Flat = yield* h.seedFlatReconciliation({
          key: 'ok1-flat',
          snapshotObservedAt: '2026-12-29T10:12:00.000Z',
          reconciledAt: '2026-12-29T10:14:00.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'ok2-entry',
          cycleId: ok2,
          symbol: 'MSFT',
          side: 'BUY',
          occurredAt: '2026-12-29T10:15:00.000Z',
          observedAt: '2026-12-29T10:15:00.040Z',
          recordedAt: '2026-12-29T10:15:00.400Z',
        })

        // 3. Overlapping cycle begun after C1's first fill and before C1's final fill, closing >1h later (beyond lookback).
        const longOv1 = yield* h.seedCycle({
          cycleKey: 'long-ov-1',
          ordinal: 5,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T11:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T11:11:00.000Z',
        })
        const longOv2 = yield* h.seedCycle({
          cycleKey: 'long-ov-2',
          ordinal: 6,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T11:04:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T13:31:00.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'long-ov-1-entry',
          cycleId: longOv1,
          symbol: 'AAPL',
          side: 'BUY',
          occurredAt: '2026-12-29T11:00:00.000Z',
          observedAt: '2026-12-29T11:00:00.050Z',
          recordedAt: '2026-12-29T11:00:00.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 'long-ov-2-entry',
          cycleId: longOv2,
          symbol: 'AMD',
          side: 'BUY',
          occurredAt: '2026-12-29T11:05:00.000Z',
          observedAt: '2026-12-29T11:05:00.050Z',
          recordedAt: '2026-12-29T11:05:00.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 'long-ov-1-exit',
          cycleId: longOv1,
          symbol: 'AAPL',
          side: 'SELL',
          occurredAt: '2026-12-29T11:10:00.000Z',
          observedAt: '2026-12-29T11:10:00.050Z',
          recordedAt: '2026-12-29T11:10:00.200Z',
        })
        // Even with a spurious flat snapshot right after longOv1, overlap must censor it!
        yield* h.seedFlatReconciliation({
          key: 'long-ov-1-spurious-flat',
          snapshotObservedAt: '2026-12-29T11:10:10.000Z',
          reconciledAt: '2026-12-29T11:10:15.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'long-ov-2-exit',
          cycleId: longOv2,
          symbol: 'AMD',
          side: 'SELL',
          occurredAt: '2026-12-29T13:30:00.000Z',
          observedAt: '2026-12-29T13:30:00.050Z',
          recordedAt: '2026-12-29T13:30:00.200Z',
        })

        // 4. Late-observed fill from overlapping cycle (occurred < C1 final fill, observed > C1 last fill observation).
        const lateObs1 = yield* h.seedCycle({
          cycleKey: 'late-obs-1',
          ordinal: 7,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T12:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T12:10:10.000Z',
        })
        const lateObs2 = yield* h.seedCycle({
          cycleKey: 'late-obs-2',
          ordinal: 8,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T12:05:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T12:10:12.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'late-obs-1-entry',
          cycleId: lateObs1,
          symbol: 'META',
          side: 'BUY',
          occurredAt: '2026-12-29T12:00:00.000Z',
          observedAt: '2026-12-29T12:00:00.030Z',
          recordedAt: '2026-12-29T12:00:00.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 'late-obs-2-exit',
          cycleId: lateObs2,
          symbol: 'GOOG',
          side: 'SELL',
          occurredAt: '2026-12-29T12:09:59.000Z',
          observedAt: '2026-12-29T12:10:05.000Z',
          recordedAt: '2026-12-29T12:10:05.500Z',
        })
        yield* h.seedIntentAndFill({
          key: 'late-obs-1-exit',
          cycleId: lateObs1,
          symbol: 'META',
          side: 'SELL',
          occurredAt: '2026-12-29T12:10:00.000Z',
          observedAt: '2026-12-29T12:10:00.037Z',
          recordedAt: '2026-12-29T12:10:00.500Z',
        })
        yield* h.seedFlatReconciliation({
          key: 'late-obs-1-flat',
          snapshotObservedAt: '2026-12-29T12:10:08.000Z',
          reconciledAt: '2026-12-29T12:10:09.000Z',
        })

        // 5. Out-of-order cycle fill observation rejects early snapshot (ps1 < Fill 1 observedAt) and picks ps2.
        const oooCycle = yield* h.seedCycle({
          cycleKey: 'ooo-obs-cycle',
          ordinal: 9,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T14:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T14:10:15.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'ooo-obs-fill-1',
          cycleId: oooCycle,
          symbol: 'SPY',
          side: 'BUY',
          occurredAt: '2026-12-29T14:00:00.000Z',
          observedAt: '2026-12-29T14:10:05.000Z',
          recordedAt: '2026-12-29T14:10:05.200Z',
        })
        yield* h.seedIntentAndFill({
          key: 'ooo-obs-fill-2',
          cycleId: oooCycle,
          symbol: 'SPY',
          side: 'SELL',
          occurredAt: '2026-12-29T14:10:00.000Z',
          observedAt: '2026-12-29T14:10:00.100Z',
          recordedAt: '2026-12-29T14:10:00.500Z',
        })
        yield* h.seedFlatReconciliation({
          key: 'ooo-obs-ps1-too-early',
          snapshotObservedAt: '2026-12-29T14:10:02.000Z',
          reconciledAt: '2026-12-29T14:10:03.000Z',
        })
        const oooPs2 = yield* h.seedFlatReconciliation({
          key: 'ooo-obs-ps2-valid',
          snapshotObservedAt: '2026-12-29T14:10:06.000Z',
          reconciledAt: '2026-12-29T14:10:07.000Z',
        })

        // 6. Missing / unassignable flat evidence within 1h -> UNCONFIRMED with nulls.
        const unconfCycle = yield* h.seedCycle({
          cycleKey: 'unconf-no-flat',
          ordinal: 10,
          sessionDate: '2026-12-29',
          createdAt: '2026-12-29T15:00:00.000Z',
          state: 'COMPLETED',
          terminalAt: '2026-12-29T15:00:30.000Z',
        })
        yield* h.seedIntentAndFill({
          key: 'unconf-exit',
          cycleId: unconfCycle,
          symbol: 'QQQ',
          side: 'SELL',
          occurredAt: '2026-12-29T15:00:10.000Z',
          observedAt: '2026-12-29T15:00:10.040Z',
          recordedAt: '2026-12-29T15:00:10.300Z',
        })

        const reportA = runCanonicalFillLatencySql('2026-12-29T10:00:00Z', '2026-12-29T10:20:00Z')
        const cRLate1 = reportA.cycleConfirmations.find((c) => c.cycleId === rLate1)!
        expect(cRLate1.accountFlatStatus).toBe('OVERLAPPED_OR_REENTERED')
        expect(cRLate1.accountFlatConfirmedAt).toBeNull()
        expect(cRLate1.finalFillToAccountFlatMs).toBeNull()

        const cOk1 = reportA.cycleConfirmations.find((c) => c.cycleId === ok1)!
        expect(cOk1.accountFlatStatus).toBe('CONFIRMED')
        expect(cOk1.accountFlatSnapshotId).toBe(ok1Flat.snapshotId)
        expect(cOk1.accountFlatReconciliationId).toBe(ok1Flat.recId)

        const reportB = runCanonicalFillLatencySql('2026-12-29T11:00:00Z', '2026-12-29T11:20:00Z')
        const cLongOv1 = reportB.cycleConfirmations.find((c) => c.cycleId === longOv1)!
        expect(cLongOv1.accountFlatStatus).toBe('OVERLAPPED_OR_REENTERED')
        expect(cLongOv1.accountFlatConfirmedAt).toBeNull()
        expect(cLongOv1.finalFillToAccountFlatMs).toBeNull()

        const reportC = runCanonicalFillLatencySql('2026-12-29T12:00:00Z', '2026-12-29T12:20:00Z')
        const cLateObs1 = reportC.cycleConfirmations.find((c) => c.cycleId === lateObs1)!
        expect(cLateObs1.accountFlatStatus).toBe('OVERLAPPED_OR_REENTERED')
        expect(cLateObs1.accountFlatConfirmedAt).toBeNull()
        expect(cLateObs1.finalFillToAccountFlatMs).toBeNull()

        const reportD = runCanonicalFillLatencySql('2026-12-29T14:00:00Z', '2026-12-29T14:20:00Z')
        const cOooObs = reportD.cycleConfirmations.find((c) => c.cycleId === oooCycle)!
        expect(cOooObs.accountFlatStatus).toBe('CONFIRMED')
        expect(cOooObs.accountFlatSnapshotId).toBe(oooPs2.snapshotId)
        expect(Date.parse(cOooObs.firstFillSourceAt)).toBe(Date.parse('2026-12-29T14:00:00.000Z'))
        expect(Date.parse(cOooObs.firstFillObservedAt)).toBe(Date.parse('2026-12-29T14:10:00.100Z'))

        const reportE = runCanonicalFillLatencySql('2026-12-29T15:00:00Z', '2026-12-29T15:10:00Z')
        const cUnconf = reportE.cycleConfirmations.find((c) => c.cycleId === unconfCycle)!
        expect(cUnconf.accountFlatStatus).toBe('UNCONFIRMED')
        expect(cUnconf.accountFlatConfirmedAt).toBeNull()
        expect(cUnconf.finalFillToAccountFlatMs).toBeNull()

        // 7. EXPLAIN (ANALYZE, FORMAT JSON) stays fast and indexed.
        yield* sql`INSERT INTO position_snapshots(
          snapshot_id, schema_version, account_id, source_hash, observed_at, position_count, content_hash, ingestion_order_trusted
        )
        SELECT
          md5('dist2-ps-' || g)::text || md5('dist2-ps-b-' || g)::text,
          'bayn.paper-position-snapshot.v1',
          ${accountId},
          md5('dist2-src-' || g)::text || md5('dist2-src-b-' || g)::text,
          ('2026-12-28T00:00:00Z'::timestamptz + (g || ' seconds')::interval),
          0,
          md5('dist2-ch-' || g)::text || md5('dist2-ch-b-' || g)::text,
          true
        FROM generate_series(1, 300) AS g`

        yield* sql`INSERT INTO reconciliations(
          reconciliation_id, schema_version, account_id, expected_hash, observed_hash, content_hash,
          status, discrepancies, reconciled_at
        )
        SELECT
          md5('dist2-rec-' || g)::text || md5('dist2-rec-b-' || g)::text,
          'bayn.paper-reconciliation.v1',
          ${accountId},
          md5('dist2-exp-' || g)::text || md5('dist2-exp-b-' || g)::text,
          md5('dist2-exp-' || g)::text || md5('dist2-exp-b-' || g)::text,
          md5('dist2-rec-' || g)::text || md5('dist2-rec-b-' || g)::text,
          'EXACT',
          '[]'::jsonb,
          ('2026-12-28T00:00:00Z'::timestamptz + (g || ' seconds')::interval)
        FROM generate_series(1, 300) AS g`

        yield* sql`ANALYZE broker_events, fills, intents, accounting_receipts, position_snapshots, reconciliations, autonomous_cycles`
        const explain = yield* Effect.promise(() =>
          explainCanonicalFillLatencySql('2026-12-29T10:00:00Z', '2026-12-29T10:20:00Z'),
        )
        expect(explain['Execution Time']).toBeLessThan(1000)
        const nodes = collectPlanNodes(explain.Plan)
        const recSeqScan = nodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'reconciliations')
        const psSeqScan = nodes.some(
          (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'position_snapshots',
        )
        expect(recSeqScan).toBe(false)
        expect(psSeqScan).toBe(false)
      }),
    )
  })
})
