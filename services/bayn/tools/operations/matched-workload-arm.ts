import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Clock, Data, Effect, Layer, Logger, ManagedRuntime, Option, Redacted, Result, Schema, Stream } from 'effect'
import type { Scope } from 'effect/Scope'
import type { SqlClient } from 'effect/sql'
import type { Connection } from 'effect/sql/SqlConnection'
import type { SqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import type {
  Account as AlpacaAccount,
  BrokerReadShape,
  MarketCalendarObservation,
  Order as AlpacaOrder,
  OrderSide as AlpacaOrderSide,
  ReadEvidence,
} from '../../src/broker/alpaca/model'
import type { ObservedBrokerState } from '../../src/broker/alpaca/observed-snapshot'
import type { MutationOperation } from '../../src/broker/alpaca-mutations/model'
import type { AutonomousCycle } from '../../src/cycle/model'
import type { BrokerAccess, ExecutionStrategyIdentity } from '../../src/execution/authority'
import type { Intent, Order, Position, RiskDecision } from '../../src/execution/contracts'
import type { ExecutionProgramDependencies } from '../../src/execution/runtime-program'
import type { JevRequest } from '../../src/jev/contract'
import type { V59XenonJevRequest } from '../../src/jev/v59-xenon-jev-questions'
import type { JournalService } from '../../src/ledger'
import type { LedgerPlan } from '../../src/ledger-plan'
import type { IntradayBar, IntradayMarketDataService, IntradayQuote } from '../../src/market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../../src/market-data/streaming/snapshot'
import type { ReconciliationPassResult } from '../../src/reconciler'
import type { ExecutionDecisionDocument } from '../../src/shadow-decision-contract'
import type { ExecutionStageTiming } from '../../src/telemetry'
import type { IsoDate } from '../../src/types'
import {
  buildArmPhaseReport,
  computeAchievedRatePerSec,
  evaluateArrivalSlot,
  MATCHED_WORKLOAD_ARM_SCHEMA_VERSION,
  planFillUnitSessionSlot,
  readGitRevision,
  SCENARIO_PROFILES,
  summarizeFillBoundaries,
  summarizeLatencySeries,
  validateLocalTestPostgresUrl,
  verifyTransferIdMatch,
  type FillBoundarySample,
  type FillUnitSessionSlot,
  type MatchedArmPhaseReport,
  type MatchedArmRunOutput,
  type MatchedWorkloadArmRole,
  type MatchedWorkloadLoad,
  type MatchedWorkloadPhase,
  type MatchedWorkloadScenario,
} from './matched-workload-core'

export interface ArmArgs {
  readonly arm: MatchedWorkloadArmRole
  readonly pairIndex: number
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly baynRoot: string
  readonly postgresUrl: string
  readonly coldUnits: number
  readonly warmupUnits: number
  readonly warmUnits: number
  readonly tailFloor: number
}

const parseArmArgs = (argv: readonly string[]): ArmArgs => {
  const get = (flag: string) => {
    const idx = argv.indexOf(flag),
      val = idx >= 0 ? argv[idx + 1] : undefined
    if (val === undefined || val === '') throw new Error(`Missing required flag ${flag}`)
    return val
  }
  const arm = get('--arm'),
    scenario = get('--scenario'),
    load = get('--load')
  if (arm !== 'reference' && arm !== 'candidate') throw new Error(`Invalid --arm ${arm}`)
  if (
    scenario !== 'entry-due-to-submit' &&
    scenario !== 'managed-positions-exit-advice' &&
    scenario !== 'fill-to-confirmation'
  )
    throw new Error(`Invalid --scenario ${scenario}`)
  if (load !== 'observed' && load !== 'double') throw new Error(`Invalid --load ${load}`)
  const postgresUrl = process.env['BAYN_TEST_POSTGRES_URL']
  validateLocalTestPostgresUrl(postgresUrl)
  return {
    arm,
    pairIndex: Number.parseInt(get('--pair-index'), 10),
    scenario,
    load,
    baynRoot: resolve(get('--bayn-root')),
    postgresUrl: postgresUrl!,
    coldUnits: Number.parseInt(get('--cold-units'), 10),
    warmupUnits: Number.parseInt(get('--warmup-units'), 10),
    warmUnits: Number.parseInt(get('--warm-units'), 10),
    tailFloor: Number.parseInt(get('--tail-floor'), 10),
  }
}

const makeLoader =
  (root: string) =>
  async <T>(rel: string): Promise<T> => {
    try {
      return (await import(pathToFileURL(resolve(root, rel)).href)) as T
    } catch (cause) {
      throw new Error(`Failed to load "${rel}" from "${root}" (no cross-revision fallback)`, { cause })
    }
  }

const resolveAll = async <T extends Record<string, Promise<unknown>>>(
  obj: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> =>
  Object.fromEntries(await Promise.all(Object.entries(obj).map(async ([k, v]) => [k, await v]))) as {
    [K in keyof T]: Awaited<T[K]>
  }

const loadShared = (load: ReturnType<typeof makeLoader>) =>
  resolveAll({
    hash: load<typeof import('../../src/hash')>('src/hash.ts'),
    time: load<typeof import('../../src/time')>('src/time.ts'),
    identity: load<typeof import('../../src/broker/identity')>('src/broker/identity.ts'),
    riskPolicy: load<typeof import('../../src/execution/risk-policy')>('src/execution/risk-policy.ts'),
    runtimeFixtures: load<typeof import('../../src/testing/runtime-fixtures')>('src/testing/runtime-fixtures.ts'),
    cyclePg: load<typeof import('../../src/cycle/store/postgres')>('src/cycle/store/postgres.ts'),
    jevContract: load<typeof import('../../src/jev/contract')>('src/jev/contract.ts'),
    protocolMod: load<typeof import('../../src/jev/protocol')>('src/jev/protocol.ts'),
  })

const loadExec = (load: ReturnType<typeof makeLoader>) =>
  resolveAll({
    alpacaModel: load<typeof import('../../src/broker/alpaca/model')>('src/broker/alpaca/model.ts'),
    authorityMod: load<typeof import('../../src/execution/authority')>('src/execution/authority.ts'),
    contractsMod: load<typeof import('../../src/execution/contracts')>('src/execution/contracts.ts'),
    intentsDomain: load<typeof import('../../src/execution/intents/domain')>('src/execution/intents/domain.ts'),
    intentsPg: load<typeof import('../../src/execution/intents/postgres')>('src/execution/intents/postgres.ts'),
    mutModelMod: load<typeof import('../../src/execution/mutations/model')>('src/execution/mutations/model.ts'),
    mutPg: load<typeof import('../../src/execution/mutations/program')>('src/execution/mutations/program.ts'),
    runtimeProgramMod: load<typeof import('../../src/execution/runtime-program')>('src/execution/runtime-program.ts'),
    writerFenceMod: load<typeof import('../../src/execution/writer-fence')>('src/execution/writer-fence.ts'),
  })

const makePaperAuth = (
  contractsMod: typeof import('../../src/execution/contracts'),
  generationHash: string,
  updatedAt: string,
) => ({
  schemaVersion: 'bayn.paper-authority.v1' as const,
  generationHash,
  maximum: contractsMod.Authority.Execution,
  effective: contractsMod.Authority.Execution,
  kill: contractsMod.KillState.Clear,
  version: 2,
  updatedAt,
})

const makeStageRecorder = () => {
  const samples = new Map<string, number[]>()
  return {
    samples,
    record: (stage: string, ms: number) => {
      const list = samples.get(stage)
      if (list !== undefined) list.push(ms)
      else samples.set(stage, [ms])
    },
  }
}

const mergeTimings = (dst: Map<string, ExecutionStageTiming>, src: ReadonlyMap<string, ExecutionStageTiming>) => {
  for (const [k, e] of src) {
    const p = dst.get(k)
    dst.set(
      k,
      p !== undefined
        ? {
            ...p,
            count: p.count + e.count,
            inclusiveElapsedMs: p.inclusiveElapsedMs + e.inclusiveElapsedMs,
            maxElapsedMs: Math.max(p.maxElapsedMs, e.maxElapsedMs),
            failures: p.failures + e.failures,
            interruptions: p.interruptions + e.interruptions,
          }
        : { ...e },
    )
  }
}

const readWalLsn = (sql: PgClient.PgClient) =>
  sql<{ readonly lsn: string }>`SELECT pg_current_wal_lsn()::text AS lsn`.pipe(Effect.map((r) => r[0]!.lsn))
const readWalDiffBytes = (sql: PgClient.PgClient, start: string, end: string) =>
  sql<{ readonly bytes: string }>`SELECT pg_wal_lsn_diff(${end}::pg_lsn, ${start}::pg_lsn)::bigint::text AS bytes`.pipe(
    Effect.map((r) => Number(r[0]?.bytes ?? '0')),
  )
const peakRss = () => Math.max(process.memoryUsage().rss, process.resourceUsage().maxRSS * 1024)
const cpuMs = (a: NodeJS.CpuUsage, b: NodeJS.CpuUsage) => (b.user - a.user + (b.system - a.system)) / 1000

/** Counts executed SQL statements at the Connection boundary (ignoring fragment construction). */
export const createConnectionCountingSql = <T extends PgClient.PgClient>(baseSql: T) => {
  let active = false,
    count = 0,
    currentOp = 'other'
  const byOp: Record<string, number> = {}
  const wrappedConns = new WeakSet<object>(),
    wrappedClients = new WeakMap<object, T>()
  const tick = () => {
    if (!active) return
    count += 1
    byOp[currentOp] = (byOp[currentOp] ?? 0) + 1
  }
  const wrapConn = (conn: Connection): Connection => {
    if (wrappedConns.has(conn)) return conn
    const w: Connection = {
      execute: (q, p, t) => Effect.suspend(() => (tick(), conn.execute(q, p, t))),
      executeRaw: (q, p) => Effect.suspend(() => (tick(), conn.executeRaw(q, p))),
      executeStream: (q, p, t) => Stream.suspend(() => (tick(), conn.executeStream(q, p, t))),
      executeValues: (q, p) => Effect.suspend(() => (tick(), conn.executeValues(q, p))),
      executeValuesUnprepared: (q, p) => Effect.suspend(() => (tick(), conn.executeValuesUnprepared(q, p))),
      executeUnprepared: (q, p, t) => Effect.suspend(() => (tick(), conn.executeUnprepared(q, p, t))),
    }
    wrappedConns.add(w)
    return w
  }
  const wrapStmt = (stmt: unknown): unknown => {
    if (stmt === null || typeof stmt !== 'object') return stmt
    const rec = stmt as {
      acquirer?: Effect.Effect<Connection, SqlError, Scope>
      borrower?: (f: (c: Connection) => Effect.Effect<never, SqlError, never>) => Effect.Effect<never, SqlError, never>
    }
    if (rec.acquirer !== undefined) rec.acquirer = Effect.map(rec.acquirer, wrapConn)
    if (typeof rec.borrower === 'function') {
      const orig = rec.borrower
      rec.borrower = (f) => orig((c) => f(wrapConn(c)))
    }
    return stmt
  }
  const wrapClient = (client: T): T => {
    const cached = wrappedClients.get(client)
    if (cached !== undefined) return cached
    const proxy = new Proxy(client, {
      apply(target, thisArg, args) {
        const res = Reflect.apply(target as (...a: unknown[]) => unknown, thisArg, args)
        return typeof args[0] === 'string' ? res : wrapStmt(res)
      },
      get(target, prop, receiver) {
        if (prop === 'reserve') return Effect.map(target.reserve, wrapConn)
        if (prop === 'unsafe') return (q: string, p?: readonly unknown[]) => wrapStmt(target.unsafe(q, p))
        if (prop === 'safe') return wrapClient(target.safe)
        if (prop === 'withoutTransforms') return () => wrapClient(target.withoutTransforms())
        if (prop === 'withTransaction')
          return <R, E, A>(eff: Effect.Effect<A, E, R>) =>
            Effect.serviceOption(target.transactionService).pipe(
              Effect.flatMap((tx) =>
                Option.isSome(tx)
                  ? target.withTransaction(eff)
                  : Effect.suspend(() => {
                      tick()
                      return target.withTransaction(eff).pipe(Effect.onExit(() => Effect.sync(tick)))
                    }),
              ),
            )
        const val = Reflect.get(target, prop, receiver)
        if (prop === 'transactionService' || prop === 'transactionSemaphoreService') return val
        return typeof val === 'function' && typeof val.bind === 'function' ? val.bind(target) : val
      },
    }) as T
    wrappedClients.set(client, proxy)
    return proxy
  }
  return {
    sql: wrapClient(baseSql),
    rawSql: baseSql,
    reset: () => {
      active = false
      count = 0
      for (const k of Object.keys(byOp)) delete byOp[k]
    },
    resume: () => {
      active = true
    },
    pause: () => {
      active = false
    },
    setOp: (op: string) => {
      currentOp = op
    },
    snapshot: () => ({ count, byOp: { ...byOp } }),
  }
}

type SqlCounter = ReturnType<typeof createConnectionCountingSql>

export const makeCountingPgLayer = (url: string, maxConnections: number) => {
  let ref: SqlCounter | undefined
  const basePg = PgClient.layer({ url: Redacted.make(url), maxConnections }).pipe(
    Layer.provideMerge(NodeServices.layer),
  )
  const layer = Layer.effect(
    PgClient.PgClient,
    Effect.map(PgClient.PgClient, (base) => {
      ref = createConnectionCountingSql(base)
      return ref.sql as PgClient.PgClient & SqlClient.SqlClient
    }),
  ).pipe(Layer.provide(basePg))
  return {
    layer,
    get: () => {
      if (ref === undefined) throw new Error('Counting SQL layer not initialized')
      return ref
    },
  }
}

const insertReconciliationCut = (
  sql: PgClient.PgClient,
  r: {
    readonly reconciliationId: string
    readonly schemaVersion?: string | undefined
    readonly accountId: string
    readonly expectedHash: string
    readonly observedHash: string
    readonly contentHash: string
    readonly reconciledAt: string
  },
) =>
  sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at) VALUES (${r.reconciliationId},${r.schemaVersion ?? 'bayn.paper-reconciliation.v1'},${r.accountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${r.reconciledAt}::timestamptz) ON CONFLICT DO NOTHING`

const seedActivePaperAuthority = (
  sql: PgClient.PgClient,
  p: {
    readonly accountId: string
    readonly generationHash: string
    readonly parentGenerationHash: string
    readonly behaviorHash: string
    readonly parameterHash: string
    readonly parameterSchemaVersion: string
    readonly protocolHash: string
    readonly policyHash: string
    readonly reconciliationId: string
    readonly reconciliationSchemaVersion?: string
    readonly reconciliationContentHash: string
    readonly expectedHash: string
    readonly observedHash: string
    readonly activatedAt: string
    readonly initialAt: string
  },
) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at) VALUES (${p.parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${p.initialAt}::timestamptz) ON CONFLICT DO NOTHING`
    yield* insertReconciliationCut(sql, {
      ...p,
      schemaVersion: p.reconciliationSchemaVersion,
      contentHash: p.reconciliationContentHash,
      reconciledAt: p.activatedAt,
    })
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,activation_schema_version,previous_generation_hash,maximum,authority_version,activation_source_revision,activation_image_repository,activation_image_digest,strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,strategy_protocol_hash,account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at) VALUES (${p.generationHash},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${p.parentGenerationHash},'PAPER',2,${'3'.repeat(40)},'registry.example.test/lab/bayn',${`sha256:${'4'.repeat(64)}`},'jev',${p.behaviorHash},${p.parameterHash},${p.parameterSchemaVersion},${p.protocolHash},${p.accountId},'bayn.broker-identity.v2',${'8'.repeat(64)},'alpaca','sandbox',${p.policyHash},${'9'.repeat(64)},${p.reconciliationId},${p.reconciliationContentHash},${'a'.repeat(64)},${p.activatedAt}::timestamptz) ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO authority_state(singleton,schema_version,generation_hash,maximum,effective,kill_state,reason,version,updated_at) VALUES (true,'bayn.paper-authority.v1',${p.parentGenerationHash},'OBSERVE','OBSERVE','CLEAR',NULL,1,${p.initialAt}::timestamptz) ON CONFLICT (singleton) DO NOTHING`
    yield* sql`UPDATE authority_state SET generation_hash=${p.generationHash},maximum='PAPER',effective='PAPER',kill_state='CLEAR',reason=NULL,version=2,updated_at=${p.activatedAt}::timestamptz WHERE singleton`
  })

const insertActiveCycle = (
  sql: PgClient.PgClient,
  p: {
    readonly cycleId: string
    readonly qualificationRunId: string
    readonly protocolHash: string
    readonly accountId: string
    readonly execPolicyHash: string
    readonly execModelHash: string
    readonly calendarHash: string
    readonly sessionDate: string
    readonly openAt: string
    readonly closeAt: string
    readonly ordinal: number
    readonly createdAt: string
  },
) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO autonomous_cycles(cycle_id,schema_version,identity_schema_version,strategy_name,qualification_run_id,strategy_protocol_hash,account_id,execution_policy_schema_version,execution_policy_hash,strategy_execution_model_hash,submission_window_ms,window_schema_version,execution_calendar_schema_version,execution_calendar_source,execution_calendar_hash,execution_session_date,submission_open_at,execution_open_at,execution_close_at,submission_cutoff_at,warmup_after_open_ms,submission_cutoff_before_close_ms,entry_attempt_ordinal,state,snapshot_id,decision_hash,state_version,created_at,updated_at) VALUES (${p.cycleId},'bayn.autonomous-cycle.v4','bayn.autonomous-cycle-identity.v4','jev',${p.qualificationRunId},${p.protocolHash},${p.accountId},'bayn.autonomous-cycle-execution-policy.v3',${p.execPolicyHash},${p.execModelHash},${Date.parse(p.closeAt) - Date.parse(p.openAt)},'bayn.autonomous-cycle-window.v3','bayn.alpaca-market-calendar-observation.v2','alpaca-v2-calendar',${p.calendarHash},${p.sessionDate}::date,${p.openAt}::timestamptz,${p.openAt}::timestamptz,${p.closeAt}::timestamptz,${p.closeAt}::timestamptz,0,0,${p.ordinal},'PENDING',NULL,NULL,1,${p.createdAt}::timestamptz,${p.createdAt}::timestamptz)`
    yield* sql`UPDATE autonomous_cycles SET state='ACTIVE',state_version=2,updated_at=${p.createdAt}::timestamptz WHERE cycle_id=${p.cycleId}`
  })

const insertSubmittedIntent = (
  sql: PgClient.PgClient,
  p: {
    readonly intent: Intent
    readonly risk: RiskDecision
    readonly cycleId: string
    readonly generationHash: string
    readonly policyHash: string
    readonly createdAt: string
    readonly approvedAt: string
    readonly ioStartedAt: string
    readonly acceptedAt: string
    readonly brokerOrderId: string
    readonly requestBody: unknown
    readonly requestHash: string
    readonly ids: {
      readonly start: string
      readonly accepted: string
      readonly mutation: string
      readonly req: string
      readonly resp: string
    }
    readonly terminalAt?: string
  },
) =>
  Effect.gen(function* () {
    const i = p.intent
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO intents(intent_id,schema_version,account_id,client_order_id,symbol,side,order_type,time_in_force,quantity_atoms,notional_limit_micros,limit_price_micros,state,created_at,updated_at,cycle_id,strategy_name,decision_hash,policy_hash,authority_generation_hash,protection) VALUES (${i.intentId},'bayn.execution-intent.v5',${i.accountId},${i.clientOrderId},${i.symbol},${i.side},${i.orderType},${i.timeInForce},${i.quantityAtoms},${i.notionalLimitMicros},${i.limitPriceMicros},'PLANNED',${p.createdAt},${p.createdAt},${p.cycleId},'jev',${i.decisionHash},${p.policyHash},${p.generationHash},${i.protection === undefined ? null : sql.json(i.protection)})`
        yield* sql`INSERT INTO risk_decisions(decision_id,schema_version,input_hash,intent_id,policy_hash,outcome,reason_codes,decided_at,expires_at) VALUES (${p.risk.decisionId},${p.risk.schemaVersion},${p.risk.inputHash},${i.intentId},${p.policyHash},'APPROVED',ARRAY[]::text[],${p.risk.decidedAt},${p.risk.expiresAt})`
        yield* sql`UPDATE intents SET state='APPROVED',risk_decision_id=${p.risk.decisionId},state_version=state_version+1,updated_at=${p.approvedAt} WHERE intent_id=${i.intentId}`
        yield* sql`UPDATE intents SET state='IO_STARTED',state_version=state_version+1,updated_at=${p.ioStartedAt} WHERE intent_id=${i.intentId}`
        yield* sql`INSERT INTO mutation_events(event_id,schema_version,mutation_id,intent_id,sequence,operation,event_type,request_hash,request_body,consistency_delay_ms,occurred_at) VALUES (${p.ids.start},'bayn.paper-mutation-event.v1',${p.ids.mutation},${i.intentId},1,'SUBMIT','SUBMIT_STARTED',${p.requestHash},${sql.json(p.requestBody)},1000,${p.ioStartedAt})`
        yield* sql`INSERT INTO mutation_events(event_id,schema_version,mutation_id,intent_id,sequence,operation,event_type,request_hash,broker_order_id,request_id,response_status,response_content_hash,consistency_delay_ms,occurred_at) VALUES (${p.ids.accepted},'bayn.paper-mutation-event.v1',${p.ids.mutation},${i.intentId},2,'SUBMIT','SUBMIT_ACCEPTED',${p.requestHash},${p.brokerOrderId},${p.ids.req},200,${p.ids.resp},1000,${p.acceptedAt})`
        yield* p.terminalAt !== undefined
          ? sql`UPDATE intents SET state='TERMINAL',terminal_outcome='FILLED',state_version=state_version+1,updated_at=${p.terminalAt} WHERE intent_id=${i.intentId}`
          : sql`UPDATE intents SET state='ACKNOWLEDGED',state_version=state_version+1,updated_at=${p.acceptedAt} WHERE intent_id=${i.intentId}`
      }),
    )
  })

class ReleasePreparedUnitError extends Data.TaggedError('ReleasePreparedUnitError')<{
  readonly message: string
}> {}

interface ScheduledUnitOutcome {
  readonly ok: boolean
  readonly jevCalls?: number
  readonly verifiedReceipts?: number
  readonly transferIdsVerifiedCount?: number
  readonly duplicatePaidCalls?: number
  readonly extraOrders?: number
  readonly incompleteCycles?: number
  readonly financialMismatches?: number
  readonly observedStages?: ReadonlyMap<string, ExecutionStageTiming>
}

export const runScheduledPhase = <
  Prepared = undefined,
  E1 = never,
  R1 = never,
  E2 = never,
  R2 = never,
  E3 = never,
  R3 = never,
>(input: {
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly phase: MatchedWorkloadPhase
  readonly units: number
  readonly tailFloor: number
  readonly counter: SqlCounter
  readonly baseSql: PgClient.PgClient
  readonly stageRec: ReturnType<typeof makeStageRecorder>
  readonly nowMs?: () => number
  readonly sleep?: (ms: number) => Effect.Effect<void>
  readonly prepareUnit?: (unitIdx: number) => Effect.Effect<Prepared, E1, R1>
  readonly releasePreparedUnit?: (unitIdx: number, prepared: Prepared) => Effect.Effect<void, E3, R3>
  readonly onBeforeWalStart?: (unitIdx: number, prepared: Prepared) => void
  readonly executeUnit: (unitIdx: number, prepared: Prepared) => Effect.Effect<ScheduledUnitOutcome, E2, R2>
  readonly finalize?: (base: MatchedArmPhaseReport) => MatchedArmPhaseReport
}): Effect.Effect<{ readonly report: MatchedArmPhaseReport; readonly errorCount: number }, SqlError, R1 | R2 | R3> =>
  Effect.gen(function* () {
    const profile = SCENARIO_PROFILES[input.scenario],
      spec = profile.arrival[input.load]
    const interArrivalMs = input.phase === 'cold' && input.units === 1 ? 0 : spec.interArrivalMs
    const nowMs = input.nowMs ?? (() => performance.now())
    const sleep = input.sleep ?? ((ms: number) => Effect.promise(() => Bun.sleep(ms)))
    const observedStages = new Map<string, ExecutionStageTiming>()
    const latenciesMs: number[] = [],
      queueWaitsMs: number[] = [],
      serviceMsSeries: number[] = [],
      workIds: string[] = []
    let completedUnits = 0,
      startedUnits = 0,
      missedBeforeStart = 0,
      releasedPreparedUnits = 0,
      lateStarts = 0,
      maxQueueWaitMs = 0
    let deadlineMisses = 0,
      stalledUnits = 0,
      verifiedReceipts = 0,
      transferIdsVerifiedCount = 0
    let totalJevCalls = 0,
      duplicatePaidCalls = 0,
      extraOrders = 0,
      incompleteCycles = 0,
      financialMismatches = 0
    let errorCount = 0,
      totalCpuMs = 0,
      totalWalBytes = 0

    const recordSlot = (slot: ReturnType<typeof evaluateArrivalSlot>) => {
      if (slot.lateStart) lateStarts += 1
      if (slot.queueWaitMs > maxQueueWaitMs) maxQueueWaitMs = slot.queueWaitMs
      queueWaitsMs.push(slot.queueWaitMs)
      if (slot.missedBeforeStart) {
        missedBeforeStart += 1
        deadlineMisses += 1
      }
    }

    const releasePrepared = (unitIdx: number, prepared: Prepared) =>
      Effect.gen(function* () {
        if (input.releasePreparedUnit === undefined) return
        input.counter.pause()
        const relExit = yield* Effect.exit(input.releasePreparedUnit(unitIdx, prepared))
        if (relExit._tag === 'Failure') {
          errorCount += 1
          console.error(`[${input.scenario}] release error on ${input.phase} unit ${unitIdx}: ${String(relExit.cause)}`)
          return
        }
        releasedPreparedUnits += 1
      })

    input.counter.reset()
    const phaseOriginMs = nowMs()
    for (let u = 0; u < input.units; u++) {
      workIds.push(`${input.scenario}:${input.load}:${input.phase}:${u}`)
      input.counter.pause()
      const beforePrepSlot = evaluateArrivalSlot({
        unitIndex: u,
        interArrivalMs,
        elapsedMs: nowMs() - phaseOriginMs,
        deadlineBudgetMs: profile.deadlineBudgetMs,
      })
      if (beforePrepSlot.missedBeforeStart) {
        recordSlot(beforePrepSlot)
        continue
      }
      let prepared: Prepared = undefined as Prepared
      let hasPrepared = false
      if (input.prepareUnit !== undefined) {
        const prepExit = yield* Effect.exit(input.prepareUnit(u))
        if (prepExit._tag === 'Failure') {
          errorCount += 1
          console.error(`[${input.scenario}] prepare error on ${input.phase} unit ${u}: ${String(prepExit.cause)}`)
          continue
        }
        prepared = prepExit.value
        hasPrepared = true
      }
      const preWaitSlot = evaluateArrivalSlot({
        unitIndex: u,
        interArrivalMs,
        elapsedMs: nowMs() - phaseOriginMs,
        deadlineBudgetMs: profile.deadlineBudgetMs,
      })
      if (preWaitSlot.sleepMs > 0) {
        yield* sleep(preWaitSlot.sleepMs)
      }
      const postWaitSlot = evaluateArrivalSlot({
        unitIndex: u,
        interArrivalMs,
        elapsedMs: nowMs() - phaseOriginMs,
        deadlineBudgetMs: profile.deadlineBudgetMs,
      })
      if (postWaitSlot.missedBeforeStart) {
        recordSlot(postWaitSlot)
        if (hasPrepared) yield* releasePrepared(u, prepared)
        continue
      }
      input.onBeforeWalStart?.(u, prepared)
      const walStart = yield* readWalLsn(input.baseSql),
        cpuStart = process.cpuUsage(),
        unitStart = nowMs()
      const startSlot = evaluateArrivalSlot({
        unitIndex: u,
        interArrivalMs,
        elapsedMs: unitStart - phaseOriginMs,
        deadlineBudgetMs: profile.deadlineBudgetMs,
      })
      recordSlot(startSlot)
      if (startSlot.missedBeforeStart) {
        if (hasPrepared) yield* releasePrepared(u, prepared)
        continue
      }
      startedUnits += 1
      input.counter.resume()
      const exit = yield* Effect.exit(input.executeUnit(u, prepared))
      input.counter.pause()
      const serviceMs = Math.max(0, nowMs() - unitStart)
      totalCpuMs += cpuMs(cpuStart, process.cpuUsage())
      totalWalBytes += yield* readWalDiffBytes(input.baseSql, walStart, yield* readWalLsn(input.baseSql))
      serviceMsSeries.push(serviceMs)
      const totalLatencyMs = startSlot.queueWaitMs + serviceMs
      if (exit._tag === 'Success') {
        const res = exit.value
        if (res.observedStages !== undefined) mergeTimings(observedStages, res.observedStages)
        totalJevCalls += res.jevCalls ?? 0
        verifiedReceipts += res.verifiedReceipts ?? 0
        transferIdsVerifiedCount += res.transferIdsVerifiedCount ?? 0
        duplicatePaidCalls += res.duplicatePaidCalls ?? 0
        extraOrders += res.extraOrders ?? 0
        incompleteCycles += res.incompleteCycles ?? 0
        financialMismatches += res.financialMismatches ?? 0
        if (res.ok) {
          completedUnits += 1
          latenciesMs.push(totalLatencyMs)
        }
      } else {
        errorCount += 1
        console.error(`[${input.scenario}] error on ${input.phase} unit ${u}: ${String(exit.cause)}`)
      }
      if (totalLatencyMs > profile.deadlineBudgetMs) deadlineMisses += 1
      if (totalLatencyMs > profile.stallThresholdMs) stalledUnits += 1
    }
    const totalWallMs = Math.max(0, nowMs() - phaseOriginMs)
    const sqlSnap = input.counter.snapshot()
    const report = buildArmPhaseReport({
      scenario: input.scenario,
      load: input.load,
      phase: input.phase,
      eligibleUnits: input.units,
      observedUnitLatenciesMs: latenciesMs,
      workIds,
      stageSamples: input.stageRec.samples,
      observedStages,
      arrivalSchedule: {
        targetRatePerSec: spec.targetRatePerSec,
        interArrivalMs: spec.interArrivalMs,
        achievedRatePerSec: computeAchievedRatePerSec(startedUnits, totalWallMs),
        scheduledUnits: input.units,
        startedUnits,
        missedBeforeStart,
        releasedPreparedUnits,
        lateStarts,
        maxQueueWaitMs,
        queueWaitMs: summarizeLatencySeries(queueWaitsMs, { totalEligible: input.units, tailFloor: input.tailFloor }),
        serviceMs: summarizeLatencySeries(serviceMsSeries, { totalEligible: input.units, tailFloor: input.tailFloor }),
      },
      totalWallMs,
      totalSqlStatements: sqlSnap.count,
      totalJevCalls,
      totalCpuMs,
      peakRssBytes: peakRss(),
      totalWalBytes,
      sqlStatementsByOperation: sqlSnap.byOp,
      deadlineBudgetMs: profile.deadlineBudgetMs,
      stallThresholdMs: profile.stallThresholdMs,
      tailFloor: input.tailFloor,
      completeness: {
        eligibleUnits: input.units,
        completedUnits,
        missedUnits: input.units - completedUnits,
        missedBeforeStart,
        lostEligibleWork: input.units - completedUnits,
        incompleteCycles,
        deadlineMisses,
        stalledUnits,
        duplicatePaidCalls,
        extraOrders,
        financialMismatches,
        verifiedReceipts,
        transferIdsVerifiedCount,
      },
    })
    return { report: input.finalize !== undefined ? input.finalize(report) : report, errorCount }
  })

const runManagedPositionsScenario = async (args: ArmArgs) => {
  const load = makeLoader(args.baynRoot)
  const [common, m] = await Promise.all([
    loadShared(load),
    resolveAll({
      exitAdvicePg: load<typeof import('../../src/db/jev-exit-advice-postgres')>('src/db/jev-exit-advice-postgres.ts'),
      exitAdviceMod: load<typeof import('../../src/jev/exit-advice')>('src/jev/exit-advice.ts'),
      nativeSupport: load<typeof import('../../src/jev/native.test-support')>('src/jev/native.test-support.ts'),
      portfolioMod: load<typeof import('../../src/jev/portfolio')>('src/jev/portfolio.ts'),
      fundedExitMod: load<typeof import('../../src/strategy/funded-exit-plan')>('src/strategy/funded-exit-plan.ts'),
    }),
  ])
  const { sha256, canonicalHashV1Result } = common.hash,
    { utcInstantFromEpochMillis } = common.time
  const v61 = Result.getOrThrow(
    common.protocolMod.decodeJevProtocol(common.protocolMod.candidateJevProtocolV61Document),
  )
  const accountId = `mw-manage-${args.load}`,
    generationHash = sha256(`mw-manage-gen-${args.load}`)
  const fillAt = '2026-09-04T14:31:00.000Z',
    slotMinute = '2026-09-04T14:47:00.000Z',
    observedAt = '2026-09-04T14:47:10.000Z',
    recoverAt = '2026-09-04T14:47:11.000Z'
  // Identical payload across loads; double load doubles arrival rate only.
  const heldCount = 4,
    distractorCount = 520
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Logger.layer([]),
      PgClient.layer({ url: Redacted.make(args.postgresUrl), maxConnections: 2 }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  )
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const baseSql = yield* PgClient.PgClient,
          counter = createConnectionCountingSql(baseSql)
        const native = m.nativeSupport.nativeJevFixture(
          m.portfolioMod.JevPurpose.Manage,
          fillAt,
          accountId,
          common.protocolMod.candidateJevProtocolV61Document,
        )
        if (native.portfolio.purpose !== m.portfolioMod.JevPurpose.Manage) throw new Error('Expected managed portfolio')
        const entryDecisionHash = native.portfolio.entryDecisionHash,
          r = native.portfolio.brokerState.reconciliation
        const policy = yield* Effect.fromResult(
          common.riskPolicy.makeV8PaperExecutionRiskPolicy(accountId, v61.universe),
        )
        yield* seedActivePaperAuthority(baseSql, {
          accountId,
          generationHash,
          parentGenerationHash: sha256(`mw-manage-parent-${args.load}`),
          behaviorHash: common.protocolMod.candidateJevProtocolV61Identity.behaviorHash,
          parameterHash: yield* Effect.fromResult(canonicalHashV1Result(v61)),
          parameterSchemaVersion: 'bayn.jev.protocol.v61',
          protocolHash: common.protocolMod.candidateJevProtocolV61Identity.protocolHash,
          policyHash: yield* Effect.fromResult(canonicalHashV1Result(policy)),
          reconciliationId: r.reconciliationId,
          reconciliationContentHash: r.contentHash,
          expectedHash: r.expectedHash,
          observedHash: r.observedHash,
          activatedAt: fillAt,
          initialAt: utcInstantFromEpochMillis(Date.parse(fillAt) - 2_000),
        })
        const cycleId = native.draft.identity.cycleId
        yield* (yield* common.cyclePg.makeCycleStore()).acquire(native.draft, fillAt)
        const baseSymbol = native.portfolio.entryFills[0]!.symbol,
          exitPlan = native.portfolio.exitPolicy.plans[baseSymbol]!
        const entryPrice =
          Number(native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!.averageEntryPriceMicros) /
          1_000_000
        const short = m.fundedExitMod.isShortExitPlan(exitPlan)
        const closes = Array.from({ length: 16 }, (_, i) => entryPrice * (1 + (short ? 1 : -1) * i * 0.0003)),
          lastClose = closes.at(-1)!
        const recBase = {
          provider: 'alpaca' as const,
          universeId: 'test',
          universeSymbolHash: '0'.repeat(64),
          feed: 'iex' as const,
          marketSession: 'regular' as const,
          delayClass: 'real_time_exchange_only' as const,
          symbol: baseSymbol,
          sourcePartition: 0,
          schemaVersion: 1 as const,
        }
        const bars: IntradayBar[] = closes.map((close, idx) => ({
          ...recBase,
          eventAt: utcInstantFromEpochMillis(Date.parse(fillAt) + idx * 60_000),
          ingestedAt: utcInstantFromEpochMillis(Date.parse(fillAt) + (idx + 1) * 60_000),
          sourceTopic: 'bars',
          sourceOffset: String(idx + 1),
          channel: 'bars',
          final: true,
          open: idx === 0 ? close : closes[idx - 1]!,
          high: Math.max(close, idx === 0 ? close : closes[idx - 1]!) + 0.01,
          low: Math.min(close, idx === 0 ? close : closes[idx - 1]!) - 0.01,
          close,
          volume: 1000,
          vwap: close,
          tradeCount: '10',
        }))
        const quote: IntradayQuote = {
          ...recBase,
          eventAt: observedAt,
          ingestedAt: observedAt,
          sourceTopic: 'quotes',
          sourceOffset: '1',
          bidPrice: lastClose - 0.01,
          askPrice: lastClose + 0.01,
          bidSize: 500,
          askSize: 500,
        }
        const ctx = {
          bars,
          quotes: [quote],
          trades: [],
          latestQuotes: { [baseSymbol]: quote },
          manifest: { rangeEndAt: slotMinute, snapshotId: 'b'.repeat(64) },
        } as unknown as StrategyMarketSnapshot
        const facts = Result.getOrThrow(
          m.exitAdviceMod.prepareJevExitAdviceQuote({
            portfolio: native.portfolio,
            exitPlan,
            protocol: v61,
            symbol: baseSymbol,
            observedAt,
            exitAt: '2026-09-04T20:00:00.000Z',
            quote,
          }),
        ).withMarketContext(ctx)
        const built = Result.getOrThrow(m.exitAdviceMod.buildJevExitAdviceRequest(facts)),
          factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
        const evalRequest = Result.getOrThrow(
          m.exitAdviceMod.makeJevExitAdviceEvaluationRequest({
            cycleId,
            authorityGenerationHash: generationHash,
            snapshotId: Result.getOrThrow(
              m.exitAdviceMod.computeJevExitAdviceSnapshotId({
                cycleId,
                entryDecisionHash,
                symbol: baseSymbol,
                checkpointMinuteEndAt: slotMinute,
                contextSnapshotId: ctx.manifest.snapshotId,
                factsHash,
              }),
            ),
            symbol: baseSymbol,
            observedAt,
            expiresAt: utcInstantFromEpochMillis(Date.parse(observedAt) + v61.inferenceValidityMs),
            requestHash: built.requestHash,
            request: built.request,
          }),
        )
        const q = m.exitAdviceMod.JEV_EXIT_ADVICE_QUESTION_NAMES,
          pq = built.request.questions[q.participationQuality]
        const legend = pq?.type === 'score' ? Object.fromEntries(pq.criteria.map((d, i) => [String(i), d])) : {}
        const rawResp = {
          model: common.jevContract.jevModel,
          answers: {
            [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
            [q.trajectoryRegime]: {
              type: 'choice',
              choice: 'adverse_reversal',
              confidence: 0.85,
              probabilities: {
                favorable_continuation: 0.05,
                orderly_pullback: 0.05,
                stalled_drift: 0.15,
                adverse_reversal: 0.75,
              },
            },
            [q.thesisIntact]: { type: 'noul', noul: 0.15 },
            [q.adverseReversalConfirmed]: { type: 'noul', noul: 0.85 },
            [q.continuationLikely]: { type: 'noul', noul: 0.15 },
            [q.participationQuality]: {
              type: 'score',
              score: 0.8,
              confidence: 0.9,
              probabilities: { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 },
              legend,
            },
            [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
          },
          usage: { input_tokens: 420, output_tokens: 32 },
        }
        const store = yield* m.exitAdvicePg.makeJevExitAdviceStore.pipe(
          Effect.provideService(PgClient.PgClient, counter.sql),
        )
        const heldSymbols = Array.from({ length: heldCount }, (_, i) => (i === 0 ? baseSymbol : `H${i}`))
        yield* baseSql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload) SELECT 'e' || lpad(to_hex(g), 63, '0'), ${cycleId}, ${generationHash}, jsonb_set(jsonb_set(jsonb_set(jsonb_set(${baseSql.json(evalRequest)}::jsonb,'{requestId}',to_jsonb('e'||lpad(to_hex(g),63,'0'))),'{snapshotId}',to_jsonb('d'||lpad(to_hex(g),63,'0'))),'{symbol}',to_jsonb('D'||g::text)),'{request,state,symbol}',to_jsonb('D'||g::text)) FROM generate_series(1, ${distractorCount}) AS g`
        yield* baseSql`INSERT INTO jev_exit_advice_claims (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at, request_id) SELECT ${cycleId}, ${entryDecisionHash}, 'D' || g::text, ${slotMinute}::timestamptz, 'e' || lpad(to_hex(g), 63, '0') FROM generate_series(1, ${distractorCount}) AS g`
        yield* baseSql`ANALYZE jev_evaluation_requests, jev_exit_advice_claims, jev_exit_advice_evaluations`
        let consultSeq = 0,
          expectedEvalCount = 0
        const readHist = (sym: string) =>
          store.readPositionHistory({
            cycleId,
            entryDecisionHash,
            symbol: sym,
            checkpointMinuteEndAt: slotMinute,
            observedAt: recoverAt,
            timeoutMs: 5_000,
          })
        const runPhase = (phase: MatchedWorkloadPhase, units: number) => {
          const stageRec = makeStageRecorder(),
            stride = Math.max(1, Math.ceil(units / 10))
          return runScheduledPhase({
            scenario: args.scenario,
            load: args.load,
            phase,
            units,
            tailFloor: args.tailFloor,
            counter,
            baseSql,
            stageRec,
            executeUnit: (u, _p: undefined) =>
              Effect.gen(function* () {
                let ok = true,
                  verifiedReceipts = 0,
                  jevCalls = 0,
                  financialMismatches = 0
                const scanStart = performance.now()
                counter.setOp('read-position-history')
                for (const sym of heldSymbols) {
                  const h = yield* readHist(sym)
                  if (Number.isSafeInteger(h.evaluationCount) && h.evaluationCount >= 0) verifiedReceipts += 1
                  else ok = false
                }
                stageRec.record('scanAllPositionsMs', performance.now() - scanStart)
                if (ok && (phase === 'cold' ? u === 0 : u === 0 || (u % stride === 0 && u / stride < 10))) {
                  const cStart = performance.now()
                  consultSeq += 1
                  const slotIso = utcInstantFromEpochMillis(Date.parse(slotMinute) + (10 + consultSeq * 15) * 60_000)
                  const obsIso = utcInstantFromEpochMillis(Date.parse(observedAt) + (10 + consultSeq * 15) * 60_000)
                  const req = Result.getOrThrow(
                    m.exitAdviceMod.makeJevExitAdviceEvaluationRequest({
                      cycleId,
                      authorityGenerationHash: generationHash,
                      snapshotId: sha256(`mw-consult-${args.load}-${baseSymbol}-${consultSeq}`),
                      symbol: baseSymbol,
                      observedAt: obsIso,
                      expiresAt: utcInstantFromEpochMillis(Date.parse(obsIso) + v61.inferenceValidityMs),
                      requestHash: built.requestHash,
                      request: built.request,
                    }),
                  )
                  counter.setOp('exit-advice-claim')
                  if (
                    (yield* store.claimRequest({ request: req, entryDecisionHash, checkpointMinuteEndAt: slotIso })) !==
                    'CLAIMED'
                  ) {
                    ok = false
                    financialMismatches += 1
                  } else {
                    const decoded = Result.getOrThrow(common.jevContract.decodeJevResponse(req.request, rawResp)),
                      responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
                    const startedAt = utcInstantFromEpochMillis(Date.parse(obsIso) + 50),
                      completedAt = utcInstantFromEpochMillis(Date.parse(obsIso) + 120)
                    const receipt = Result.getOrThrow(
                      m.exitAdviceMod.makeJevExitAdviceEvaluationReceipt(req, {
                        startedAt,
                        completedAt,
                        outcome: {
                          status: 'RECEIVED',
                          inference: {
                            requestHash: req.requestHash,
                            responseHash,
                            startedAt,
                            completedAt,
                            response: common.jevContract.authenticateJevResponse(
                              req.requestHash,
                              responseHash,
                              decoded,
                            ),
                          },
                        },
                      }),
                    )
                    counter.setOp('exit-advice-record')
                    yield* store.recordOutcome({
                      request: req,
                      receipt,
                      resolution: Result.getOrThrow(m.exitAdviceMod.makeJevExitAdviceResolution(req, receipt)),
                      entryDecisionHash,
                      checkpointMinuteEndAt: slotIso,
                      factsHash,
                      policyHash: m.exitAdviceMod.jevExitAdvicePolicyHash,
                      action: 'HOLD',
                      subreason: null,
                    })
                    jevCalls += 1
                    const vStart = performance.now()
                    counter.setOp('read-position-history-verify')
                    const after = yield* readHist(baseSymbol)
                    stageRec.record('verifyReadbackMs', performance.now() - vStart)
                    if (after.evaluationCount === expectedEvalCount + 1) expectedEvalCount += 1
                    else {
                      ok = false
                      financialMismatches += 1
                    }
                  }
                  stageRec.record('exitAdviceConsultMs', performance.now() - cStart)
                }
                return {
                  ok: ok && verifiedReceipts === heldSymbols.length,
                  jevCalls,
                  verifiedReceipts,
                  financialMismatches,
                }
              }),
          })
        }
        const cold = yield* runPhase('cold', args.coldUnits)
        for (let w = 0; w < args.warmupUnits; w++) for (const sym of heldSymbols) yield* readHist(sym)
        const warm = yield* runPhase('warm', args.warmUnits)
        return { cold: cold.report, warm: warm.report, errorCount: cold.errorCount + warm.errorCount }
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

const runEntryDueToSubmitScenario = async (args: ArmArgs) => {
  const load = makeLoader(args.baynRoot)
  const [common, exec, m] = await Promise.all([
    loadShared(load),
    loadExec(load),
    resolveAll({
      snapshotCache: load<typeof import('../../src/broker/alpaca/snapshot-cache')>(
        'src/broker/alpaca/snapshot-cache.ts',
      ),
      observedSnapshotMod: load<typeof import('../../src/broker/alpaca/observed-snapshot')>(
        'src/broker/alpaca/observed-snapshot.ts',
      ),
      observedFixture: load<typeof import('../../src/broker/alpaca/observed-snapshot.fixture')>(
        'src/broker/alpaca/observed-snapshot.fixture.ts',
      ),
      mutationsModel: load<typeof import('../../src/broker/alpaca-mutations/model')>(
        'src/broker/alpaca-mutations/model.ts',
      ),
      brokerCacheFixture: load<typeof import('../../src/execution/broker-state-cache.fixture')>(
        'src/execution/broker-state-cache.fixture.ts',
      ),
      replayBrokerMod: load<typeof import('../../src/intraday-replay/broker')>('src/intraday-replay/broker.ts'),
      jevBatch: load<typeof import('../../src/jev/batch')>('src/jev/batch.ts'),
      jevClientMod: load<typeof import('../../src/jev/client')>('src/jev/client.ts'),
      entryInfMod: load<typeof import('../../src/jev/entry-inference')>('src/jev/entry-inference.ts'),
      entryInfBatch: load<typeof import('../../src/jev/entry-inference-batch')>('src/jev/entry-inference-batch.ts'),
      jevEvalMod: load<typeof import('../../src/jev/evaluation')>('src/jev/evaluation.ts'),
      jevMarkets: load<typeof import('../../src/jev/markets')>('src/jev/markets.ts'),
      tradingSignals: load<typeof import('../../src/jev/trading-signals')>('src/jev/trading-signals.ts'),
      v59Support: load<typeof import('../../src/jev/v59-xenon-cutover.test-support')>(
        'src/jev/v59-xenon-cutover.test-support.ts',
      ),
      xenonRiskSupport: load<typeof import('../../src/jev/xenon-risk.test-support')>(
        'src/jev/xenon-risk.test-support.ts',
      ),
      telemetryMod: load<typeof import('../../src/telemetry')>('src/telemetry.ts'),
      schemasMod: load<typeof import('../../src/schemas')>('src/schemas.ts'),
    }),
  ])
  const { sha256, canonicalHashV1Result } = common.hash,
    { utcInstantFromEpochMillis } = common.time
  const v61 = Result.getOrThrow(
    common.protocolMod.decodeJevProtocol(common.protocolMod.candidateJevProtocolV61Document),
  )
  const entryRunId = sha256(`mw-entry-${args.load}`),
    accountId = `replay-${entryRunId}`,
    generationHash = sha256(`mw-entry-gen-${args.load}`)
  const strategy: ExecutionStrategyIdentity = {
    name: 'jev',
    behaviorHash: common.protocolMod.candidateJevProtocolV61Identity.behaviorHash,
    parameterHash: Result.getOrThrow(canonicalHashV1Result(v61)),
    parameterSchemaVersion: v61.schemaVersion,
  }
  const policy = Result.getOrThrow(common.riskPolicy.makeV8PaperExecutionRiskPolicy(accountId, v61.universe)),
    policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const identity = Result.getOrThrow(
    common.identity.makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: common.identity.BrokerProvider.Alpaca,
      environment: common.identity.BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const scaleFixture = m.xenonRiskSupport.makeScaleFixture({ minute: 120, shortAllowed: true, trending: true })
  const batchExpiresAt = utcInstantFromEpochMillis(Date.parse(scaleFixture.observedAt) + v61.inferenceValidityMs),
    symbol = v61.candidateSymbols[0]!
  const pg = makeCountingPgLayer(args.postgresUrl, 4)
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(exec.intentsPg.IntentStoreLive, exec.mutPg.MutationStoreLive, Logger.layer([])).pipe(
      Layer.provideMerge(exec.writerFenceMod.WriterFenceLive),
      Layer.provideMerge(pg.layer),
    ),
  )
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const counter = pg.get(),
          baseSql = counter.rawSql,
          nowMs = Date.parse(scaleFixture.observedAt),
          activatedAt = utcInstantFromEpochMillis(nowMs - 30_000)
        yield* baseSql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at) VALUES (${accountId}, ${sha256(`mw-entry-clock-${args.load}`)}, ${utcInstantFromEpochMillis(nowMs)}::timestamptz)`
        yield* seedActivePaperAuthority(baseSql, {
          accountId,
          generationHash,
          parentGenerationHash: sha256(`mw-entry-parent-${args.load}`),
          behaviorHash: strategy.behaviorHash,
          parameterHash: strategy.parameterHash,
          parameterSchemaVersion: 'bayn.jev.protocol.v61',
          protocolHash: common.protocolMod.candidateJevProtocolV61Identity.protocolHash,
          policyHash,
          reconciliationId: sha256(`mw-entry-rec-${args.load}`),
          reconciliationContentHash: sha256(`mw-entry-rec-hash-${args.load}`),
          expectedHash: sha256(`mw-entry-state-${args.load}`),
          observedHash: sha256(`mw-entry-state-${args.load}`),
          activatedAt,
          initialAt: utcInstantFromEpochMillis(nowMs - 60_000),
        })
        const authority = Result.getOrThrow(
          exec.authorityMod.makeExecutionAuthority({
            brokerAccess: exec.authorityMod.BrokerAccess.Mutation,
            brokerIdentity: identity,
            capitalAuthority: exec.authorityMod.grantedCapitalAuthority(generationHash),
            strategy,
            observedAt: activatedAt,
          }),
        )
        let seq = 0
        const runPhase = (phase: MatchedWorkloadPhase, units: number) => {
          const stageRec = makeStageRecorder()
          return runScheduledPhase({
            scenario: args.scenario,
            load: args.load,
            phase,
            units,
            tailFloor: args.tailFloor,
            counter,
            baseSql,
            stageRec,
            executeUnit: (_u, _p: undefined) =>
              Effect.gen(function* () {
                seq += 1
                const unitCreatedAt = utcInstantFromEpochMillis(nowMs),
                  unitExpiresAt = utcInstantFromEpochMillis(nowMs + 60_000)
                const sessionDate = yield* Schema.decodeUnknownEffect(m.schemasMod.IsoDateSchema)(
                  unitCreatedAt.slice(0, 10),
                )
                const cycleId = sha256(`mw-entry-cycle-${args.load}-${seq}`),
                  stratDecHash = sha256(`mw-entry-dec-${args.load}-${seq}`)
                const jevStart = performance.now()
                let jevCalls = 0
                const preparedBatch = Result.getOrThrow(
                  m.tradingSignals.prepareJevTradingSignalBatch(
                    scaleFixture.owned,
                    batchExpiresAt,
                    m.jevBatch.JevBatchPlanVersion.V8,
                    { featureFlags: m.xenonRiskSupport.OBSERVED_TRIPLE_RISK_FLAGS },
                  ),
                )
                const reqCand = preparedBatch.plan.candidates.find(
                  (
                    c,
                  ): c is Extract<typeof c, { readonly status: typeof m.jevBatch.JevCandidatePlanStatus.Requested }> =>
                    c.status === m.jevBatch.JevCandidatePlanStatus.Requested,
                )!
                const dispatch = Result.getOrThrow(
                  m.jevEvalMod.makeJevDispatch({ request: reqCand.request, claimedAt: scaleFixture.observedAt }),
                )
                const completions = yield* Effect.scoped(
                  Effect.gen(function* () {
                    const fc = yield* TestClock.make()
                    yield* fc.setTime(nowMs)
                    return yield* m.entryInfBatch.evaluateClaimedEntryInferences([dispatch]).pipe(
                      Effect.provideService(Clock.Clock, fc),
                      Effect.provideService(m.jevClientMod.JevClient, {
                        evaluate: (raw: unknown) =>
                          Effect.sync(() => {
                            jevCalls += 1
                            const req = raw as JevRequest
                            const response = Result.getOrThrow(
                              common.jevContract.decodeJevResponse(
                                req,
                                m.v59Support.makeV59Response(req as V59XenonJevRequest),
                              ),
                            )
                            return {
                              requestHash: Result.getOrThrow(canonicalHashV1Result(req)),
                              responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                              startedAt: scaleFixture.observedAt,
                              completedAt: scaleFixture.observedAt,
                              response,
                            }
                          }),
                      }),
                      Effect.provideService(m.entryInfMod.EntryInferenceJournal, {
                        recordVisualClaims: () => Effect.succeed([]),
                        recordTransitions: (trs) =>
                          Effect.succeed(
                            trs.map((tr) => ({
                              requestId:
                                tr.successor.kind === 'HANDOFF'
                                  ? tr.successor.handoff.requestId
                                  : tr.terminal!.requestId,
                              dispatchAllowed: true,
                            })),
                          ),
                      }),
                      Effect.provideService(m.jevEvalMod.JevEvaluationStore, {
                        read: () => Effect.succeed(null),
                        abandon: () => Effect.die('Unused'),
                        recordAll: () => Effect.succeed(new Map()),
                      }),
                    )
                  }),
                )
                stageRec.record('jevBatchAndEvalMs', performance.now() - jevStart)
                if (completions.length !== 1 || completions[0]?.jev.status !== 'RECEIVED')
                  return { ok: false, jevCalls, duplicatePaidCalls: Math.max(0, jevCalls - 1) }

                const seedStart = performance.now()
                counter.setOp('cycle-and-decision')
                const intent = yield* exec.intentsDomain.planExecutionIntent(
                  {
                    schemaVersion: exec.contractsMod.intentPlanSchemaVersion,
                    strategyName: 'jev',
                    cycleId,
                    decisionHash: stratDecHash,
                    policyHash,
                    accountId,
                    symbol,
                    side: exec.contractsMod.OrderSide.Buy,
                    orderType: exec.contractsMod.OrderType.Limit,
                    timeInForce: exec.contractsMod.TimeInForce.Day,
                    quantityAtoms: '1000000000',
                    notionalLimitMicros: '100000000',
                    limitPriceMicros: '100000000',
                    protection: {
                      _tag: 'Bracket' as const,
                      stopPriceMicros: '99000000',
                      stopLimitPriceMicros: '98900000',
                      profitLimitPriceMicros: '102000000',
                    },
                    createdAt: unitCreatedAt,
                  },
                  { authority: makePaperAuth(exec.contractsMod, generationHash, unitCreatedAt) },
                )
                const dMat: Omit<RiskDecision, 'decisionId'> = {
                  schemaVersion: 'bayn.paper-risk-decision.v1',
                  inputHash: sha256(`mw-risk-${cycleId}-${symbol}`),
                  intentId: intent.intentId,
                  policyHash,
                  outcome: exec.contractsMod.RiskOutcome.Approved,
                  reasonCodes: [],
                  decidedAt: unitCreatedAt,
                  expiresAt: unitExpiresAt,
                }
                const decision: RiskDecision = { ...dMat, decisionId: Result.getOrThrow(canonicalHashV1Result(dMat)) },
                  sql = counter.sql
                yield* insertActiveCycle(sql, {
                  cycleId,
                  qualificationRunId: sha256(`mw-qual-${args.load}`),
                  protocolHash: common.protocolMod.candidateJevProtocolV61Identity.protocolHash,
                  accountId,
                  execPolicyHash: sha256('mw-exec-pol'),
                  execModelHash: sha256('mw-exec-model'),
                  calendarHash: sha256('mw-cal'),
                  sessionDate,
                  openAt: `${sessionDate}T00:00:00.000Z`,
                  closeAt: `${sessionDate}T23:59:59.999Z`,
                  ordinal: seq,
                  createdAt: unitCreatedAt,
                })
                const doc = {
                  schemaVersion: 'bayn.paper-cycle-decision.v2',
                  mode: 'PAPER',
                  dispatchable: true,
                  contentHash: sha256(`mw-entry-doc-${args.load}-${seq}`),
                  bindings: {
                    accountId,
                    cycleId,
                    authorityGenerationHash: generationHash,
                    strategyName: 'jev',
                    strategyDecisionHash: stratDecHash,
                    policyHash,
                  },
                  targetPlan: {
                    status: 'PLANNED',
                    targets: [{ symbol, referencePriceMicros: intent.limitPriceMicros }],
                  },
                  orderedIntentIds: [intent.intentId],
                  strategyDecision: {
                    schemaVersion: 'bayn.jev-entry-target.v7',
                    exitPolicy: {
                      plans: {
                        [symbol]: {
                          maximumQuantityAtoms: intent.quantityAtoms,
                          levels: {
                            maximumEntryPriceMicros: intent.limitPriceMicros,
                            stopPriceMicros: '99000000',
                            stopLimitPriceMicros: '98900000',
                            profitLimitPriceMicros: '102000000',
                          },
                        },
                      },
                    },
                  },
                  deltaRisk: [
                    {
                      evaluation: {
                        input: { intentId: intent.intentId },
                        decision: { intentId: intent.intentId, decisionId: decision.decisionId, outcome: 'APPROVED' },
                      },
                      facts: { state: { referencePriceMicros: intent.limitPriceMicros } },
                    },
                  ],
                  createdAt: unitCreatedAt,
                }
                yield* sql.withTransaction(
                  Effect.gen(function* () {
                    const [row] = yield* sql<{
                      readonly decision_hash: string
                    }>`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at) VALUES (${cycleId}, 'bayn.paper-cycle-decision.v2', ${sql.json(doc)}, ${unitCreatedAt}::timestamptz) RETURNING decision_hash`
                    yield* sql`UPDATE autonomous_cycles SET decision_hash=${row!.decision_hash},snapshot_id=${sha256(`mw-snap-${seq}`)},state_version=3,updated_at=${unitCreatedAt}::timestamptz WHERE cycle_id=${cycleId}`
                  }),
                )
                stageRec.record('cycleAndDecisionPersistMs', performance.now() - seedStart)

                const unitTimings = new Map<string, ExecutionStageTiming>()
                let brokerSubmitCount = 0
                const verified = yield* Effect.gen(function* () {
                  const intentStore = yield* exec.intentsDomain.IntentStore,
                    mutationStore = yield* exec.mutModelMod.MutationStore
                  const commitStart = performance.now()
                  counter.setOp('intent-commit')
                  yield* intentStore.commit(intent, decision)
                  stageRec.record('intentCommitMs', performance.now() - commitStart)
                  const execStart = performance.now()
                  const baseSnap = m.observedFixture.observedBrokerSnapshotFixture(accountId, unitCreatedAt)
                  const alpacaAccount: AlpacaAccount = {
                    ...baseSnap.snapshot.account.value,
                    id: accountId,
                    status: exec.alpacaModel.AccountStatus.Active,
                    cashMicros: '500000000000',
                    equityMicros: '500000000000',
                    lastEquityMicros: '500000000000',
                    buyingPowerMicros: '500000000000',
                    accountBlocked: false,
                    tradingBlocked: false,
                    tradeSuspendedByUser: false,
                    observedAt: unitCreatedAt,
                  }
                  const ev: ReadEvidence = {
                    requestId: `mw-read-${seq}`,
                    status: 200,
                    contentHash: sha256(`mw-read-${seq}`),
                    observedAt: unitCreatedAt,
                  }
                  const wrap = <A>(value: A) => ({ value, evidence: ev })
                  const asset = {
                    ...m.brokerCacheFixture.brokerAssetFixture(symbol, unitCreatedAt),
                    tradable: true,
                    shortable: true,
                    marginable: true,
                    fractionable: false,
                  }
                  const brokerRead = yield* m.snapshotCache
                    .makeProjectedBrokerRead({
                      account: Effect.succeed(wrap(alpacaAccount)),
                      accountConfiguration: Effect.die('unused'),
                      positions: Effect.succeed(wrap([])),
                      orders: () => Effect.succeed(wrap([])),
                      orderById: () => Effect.die('unused'),
                      orderByClientId: () => Effect.die('unused'),
                      assetBySymbol: (sym) =>
                        Effect.succeed(
                          wrap({ ...m.brokerCacheFixture.brokerAssetFixture(sym, unitCreatedAt), tradable: true }),
                        ),
                      feeActivities: () => Effect.die('unused'),
                      fillActivities: () => Effect.die('unused'),
                      marketCalendar: () => Effect.die('unused'),
                    })
                    .pipe(
                      Effect.provideService(m.observedSnapshotMod.BrokerObservations, {
                        read: Effect.die('unused'),
                        readForReconciliation: Effect.die('unused'),
                        readState: Effect.die('unused'),
                        readForSubmit: () =>
                          Effect.succeed({
                            ...baseSnap,
                            snapshot: { account: wrap(alpacaAccount), positions: wrap([]) },
                          }),
                        invalidate: Effect.void,
                      }),
                    )
                  if (brokerRead.projection !== undefined)
                    yield* brokerRead.projection.fresh.assetBySymbol(
                      symbol,
                      exec.alpacaModel.AssetReadPurpose.EntryEligibility,
                    )
                  const submitClockMs = nowMs + 2
                  yield* Effect.scoped(
                    Effect.gen(function* () {
                      const sc = yield* TestClock.make()
                      yield* sc.setTime(submitClockMs)
                      const replayBroker = yield* m.replayBrokerMod
                        .makeReplayBroker({
                          runId: entryRunId,
                          sourceManifestHash: sha256(`mw-manifest-${seq}`),
                          openingCashMicros: alpacaAccount.cashMicros,
                          protocol: {
                            ...m.jevMarkets.jevMarketForSymbol(symbol),
                            maximumQuoteAgeMs: v61.maximumQuoteAgeMs,
                            executionModel: v61.executionModel,
                          },
                          assumptions: {
                            latencyMs: 0,
                            slippageBps: 0,
                            availableLiquidityPpm: 1_000_000,
                            feeMultiplierPpm: 1_000_000,
                          },
                          submissionTime: Effect.succeed(utcInstantFromEpochMillis(submitClockMs)),
                          advanceToArrival: (ms) => sc.setTime(ms),
                          fractionalTrading: false,
                          shortingEnabled: true,
                          assets: [asset],
                          calendar: [
                            {
                              date: sessionDate,
                              open: '00:00',
                              close: '23:59',
                              session_open: '0000',
                              session_close: '2359',
                            },
                          ],
                          quoteAt: (ticker, atMs) =>
                            Effect.succeed({
                              value: {
                                provider: 'alpaca',
                                universeId: 'test',
                                universeSymbolHash: '0'.repeat(64),
                                feed: 'iex',
                                marketSession: 'regular',
                                delayClass: 'real_time_exchange_only',
                                symbol: ticker,
                                eventAt: utcInstantFromEpochMillis(atMs),
                                ingestedAt: utcInstantFromEpochMillis(atMs),
                                sourceTopic: 'quotes',
                                sourcePartition: 0,
                                sourceOffset: '1',
                                schemaVersion: 1,
                                bidPrice: 100.99,
                                askPrice: 101.0,
                                bidSize: 1000,
                                askSize: 1000,
                              },
                              availableAtMs: atMs,
                              sequence: 1,
                              recordHash: sha256(`mw-quote-${ticker}-${atMs}`),
                            }),
                        })
                        .pipe(Effect.provideService(Clock.Clock, sc))
                      const deps: ExecutionProgramDependencies = {
                        brokerStateCache: {
                          record: () => Effect.void,
                          invalidate: Effect.void,
                          take: () => Effect.succeed(m.brokerCacheFixture.cachedBrokerStateFixture(alpacaAccount)),
                        },
                        verifyBrokerStateVersion: () => Effect.succeed(null),
                        brokerRead,
                        brokerMutation: {
                          submit: (req) =>
                            Effect.gen(function* () {
                              brokerSubmitCount += 1
                              return yield* replayBroker.mutation.submit(req)
                            }),
                          cancel: replayBroker.mutation.cancel,
                        },
                        intentStore,
                        mutationStore,
                        writerFence: { check: Effect.void, transaction: (e) => e },
                        riskPolicy: policy,
                        readFinalExecutionRiskContext: () =>
                          Effect.succeed({
                            dailyTradedNotionalMicros: '0',
                            dayStartEquityMicros: alpacaAccount.equityMicros,
                            peakEquityMicros: alpacaAccount.equityMicros,
                            sessionDrawdown: {
                              highWaterEquityMicros: alpacaAccount.equityMicros,
                              priorDenial: false,
                              maxDrawdownBpsFloor: 0,
                            },
                          }),
                        persistedCapitalGrants: {
                          lockForSubmit: () => Effect.die('unused'),
                          read: () => Effect.die('unused'),
                        },
                        currentUtcInstant: Effect.succeed(unitCreatedAt),
                        isCloseOnlyIntent: () => Effect.succeed(false),
                      }
                      counter.setOp('execution-submit')
                      yield* Result.getOrThrow(exec.runtimeProgramMod.makeExecutionProgram(authority, deps))
                        .submit(intent.intentId, 1000, unitExpiresAt)
                        .pipe(Effect.provideService(Clock.Clock, sc))
                    }),
                  )
                  stageRec.record('executionSubmitMs', performance.now() - execStart)
                  const vStart = performance.now()
                  counter.setOp('verify-persisted')
                  const latest = yield* mutationStore.latest(
                      intent.intentId,
                      m.mutationsModel.MutationOperation.Submit,
                    ),
                    stored = yield* intentStore.read(intent.intentId)
                  stageRec.record('verifyReadbackMs', performance.now() - vStart)
                  return latest?.eventType === exec.mutModelMod.MutationEventType.SubmitAccepted &&
                    Option.isSome(stored) &&
                    stored.value.intent.state === exec.contractsMod.IntentState.Acknowledged
                    ? 1
                    : 0
                }).pipe(Effect.scoped, Effect.provideService(m.telemetryMod.ExecutionStageTimings, unitTimings))
                const ok = verified === 1 && brokerSubmitCount === 1
                return {
                  ok,
                  jevCalls,
                  verifiedReceipts: verified,
                  extraOrders: Math.max(0, brokerSubmitCount - 1),
                  duplicatePaidCalls: Math.max(0, jevCalls - 1),
                  financialMismatches: ok ? 0 : 1,
                  observedStages: unitTimings,
                }
              }),
          })
        }
        const cold = yield* runPhase('cold', args.coldUnits)
        if (args.warmupUnits > 0) yield* runPhase('warm', args.warmupUnits)
        const warm = yield* runPhase('warm', args.warmUnits)
        return { cold: cold.report, warm: warm.report, errorCount: cold.errorCount + warm.errorCount }
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

interface CapturedPost {
  readonly transferIds: readonly string[]
  readonly startedPerf: number
  readonly finishedPerf: number
}
export interface PreparedCloseUnit {
  readonly seq: number
  readonly cycleId: string
  readonly sessionDate: IsoDate
  readonly sessionCalendar: MarketCalendarObservation
  readonly entryDocument: ExecutionDecisionDocument
  readonly entryOrder: Order
  readonly boundCycle: AutonomousCycle
  readonly closeIntent: Intent
  readonly closeAlpacaOrder: AlpacaOrder
  readonly closeOrder: Order
  readonly closeBrokerOrderId: string
  readonly closeObservedAt: string
  readonly reconciledAt: string
  readonly closeRecoveredAt: string
  readonly completionObservedAt: string
  readonly laterReconciledAt: string
}

export interface FillToConfirmationOptions {
  readonly initialUnitIndex?: number
  readonly scheduleClock?: {
    readonly nowMs: () => number
    readonly sleep: (ms: number) => Effect.Effect<void>
  }
  readonly onUnitPrepared?: (ctx: {
    readonly phase: MatchedWorkloadPhase
    readonly unitIndex: number
    readonly prepared: PreparedCloseUnit
  }) => void | Promise<void>
  readonly onBeforeWalStart?: (ctx: {
    readonly phase: MatchedWorkloadPhase
    readonly unitIndex: number
    readonly prepared: PreparedCloseUnit
  }) => void
}

const FILL_UNIT_OFFSETS_MS = [0, 100, 500, 550, 700, 1_000, 1_700, 1_750, 2_700] as const
const FILL_UNIT_DURATION_MS = 2_700
const FILL_UNIT_STEP_MS = 10_000

export const runFillToConfirmationScenario = async (args: ArmArgs, options?: FillToConfirmationOptions) => {
  const initialUnitIndex = options?.initialUnitIndex ?? 0
  const load = makeLoader(args.baynRoot)
  const [common, exec, m] = await Promise.all([
    loadShared(load),
    loadExec(load),
    resolveAll({
      alpacaObs: load<typeof import('../../src/broker/observations')>('src/broker/observations.ts'),
      mutDecisions: load<typeof import('../../src/broker/alpaca-mutations/decisions')>(
        'src/broker/alpaca-mutations/decisions.ts',
      ),
      cycleModel: load<typeof import('../../src/cycle/model')>('src/cycle/model.ts'),
      cycleTag: load<typeof import('../../src/cycle/store/model')>('src/cycle/store/model.ts'),
      closurePg: load<typeof import('../../src/db/execution-cycle-closure-postgres')>(
        'src/db/execution-cycle-closure-postgres.ts',
      ),
      closureTag: load<typeof import('../../src/db/execution-cycle-closure')>('src/db/execution-cycle-closure.ts'),
      execStoreMod: load<typeof import('../../src/db/execution-store')>('src/db/execution-store.ts'),
      execStoreContract: load<typeof import('../../src/db/execution-store/contract')>(
        'src/db/execution-store/contract.ts',
      ),
      jevNativePg: load<typeof import('../../src/db/jev-native-postgres.test-support')>(
        'src/db/jev-native-postgres.test-support.ts',
      ),
      cacheMod: load<typeof import('../../src/execution/broker-state-cache')>('src/execution/broker-state-cache.ts'),
      mutDecMod: load<typeof import('../../src/execution/mutations/decisions')>('src/execution/mutations/decisions.ts'),
      contractsShared: load<typeof import('../../src/contracts')>('src/contracts.ts'),
      ledgerMod: load<typeof import('../../src/ledger')>('src/ledger.ts'),
      boundExec: load<typeof import('../../src/observe-composition/execution-cycle/bound-execution')>(
        'src/observe-composition/execution-cycle/bound-execution.ts',
      ),
      closingBuilder: load<typeof import('../../src/observe-composition/decision-builder/closing')>(
        'src/observe-composition/decision-builder/closing.ts',
      ),
      decBuilderMod: load<typeof import('../../src/observe-composition/decision-builder')>(
        'src/observe-composition/decision-builder.ts',
      ),
      harness: load<typeof import('../../src/observe-composition/observe-composition-harness.test-support')>(
        'src/observe-composition/observe-composition-harness.test-support.ts',
      ),
      entryBrokerReads: load<typeof import('../../src/testing/entry-broker-reads.test-support')>(
        'src/testing/entry-broker-reads.test-support.ts',
      ),
      marketCalFixture: load<typeof import('../../src/testing/market-calendar-fixture')>(
        'src/testing/market-calendar-fixture.ts',
      ),
      streamingFixture: load<typeof import('../../src/testing/streaming-market-fixture')>(
        'src/testing/streaming-market-fixture.ts',
      ),
      jevMarketFixture: load<typeof import('../../src/testing/jev-market-fixture')>(
        'src/testing/jev-market-fixture.ts',
      ),
      recMod: load<typeof import('../../src/db/reconciliation')>('src/db/reconciliation.ts'),
      brokerModel: load<typeof import('../../src/reconciliation/broker-model')>('src/reconciliation/broker-model.ts'),
      cycleConst: load<typeof import('../../src/cycle/construction')>('src/cycle/construction.ts'),
      decSources: load<typeof import('../../src/testing/decision-sources.test-support')>(
        'src/testing/decision-sources.test-support.ts',
      ),
      startupMod: load<typeof import('../../src/observe-composition/startup')>('src/observe-composition/startup.ts'),
    }),
  ])
  const { sha256, canonicalHashV1Result } = common.hash,
    { utcInstantFromEpochMillis } = common.time
  const accountId = m.jevNativePg.replayAccountId,
    generationHash = m.jevNativePg.nativeInput.authorityGenerationHash
  const brokerIdentity = Result.getOrThrow(
    common.identity.makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: common.identity.BrokerProvider.Alpaca,
      environment: common.identity.BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const strategy: ExecutionStrategyIdentity = {
    name: 'jev',
    behaviorHash: common.protocolMod.jevBehaviorHash,
    parameterHash: Result.getOrThrow(canonicalHashV1Result(m.jevNativePg.fixture.protocol)),
    parameterSchemaVersion: m.jevNativePg.fixture.protocol.schemaVersion,
  }
  const protocolHash = Result.getOrThrow(m.contractsShared.makeStrategyProtocolHashResult(strategy))
  const riskPolicy = Result.getOrThrow(
    common.riskPolicy.makeExecutionRiskPolicy(accountId, m.jevNativePg.fixture.protocol.universe),
  )
  const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
  const executionAuthority = Result.getOrThrow(
    exec.authorityMod.makeExecutionAuthority({
      brokerAccess: exec.authorityMod.BrokerAccess.Mutation,
      brokerIdentity,
      capitalAuthority: exec.authorityMod.grantedCapitalAuthority(generationHash),
      strategy,
      observedAt: m.jevNativePg.fixture.observation.payload.observedAt,
    }),
  )
  const baseAccount = m.jevNativePg.fixture.portfolio.brokerState.account,
    baseRec = m.jevNativePg.fixture.portfolio.brokerState.reconciliation
  let unitPosts: CapturedPost[] = []
  const journalService: JournalService = {
    post: (plan: LedgerPlan) =>
      Effect.sync(() => {
        const startedPerf = performance.now()
        unitPosts.push({
          transferIds: plan.transfers.map((t) => String(t.id)),
          startedPerf,
          finishedPerf: performance.now(),
        })
      }),
    verifyAccount: () => Effect.succeed(true),
    journalAndReconcile: () => Effect.die(new Error('unexpected simulation journal call')),
    check: Effect.void,
    checkRun: () => Effect.void,
  }
  const pg = makeCountingPgLayer(args.postgresUrl, 4)
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      common.cyclePg.CycleStoreLive,
      m.closurePg.ExecutionCycleClosureStoreLive,
      exec.intentsPg.IntentStoreLive,
      exec.mutPg.MutationStoreLive,
      m.execStoreMod.ExecutionStoreLive({
        ...common.runtimeFixtures.config,
        execution: {
          brokerIdentity,
          brokerAccess: exec.authorityMod.BrokerAccess.ReadOnly as BrokerAccess.ReadOnly,
          capitalAuthority: exec.authorityMod.noCapitalAuthority,
        },
      }),
    ).pipe(
      Layer.provideMerge(exec.writerFenceMod.WriterFenceLive),
      Layer.provideMerge(Layer.succeed(m.ledgerMod.Journal, journalService)),
      Layer.provideMerge(Logger.layer([])),
      Layer.provideMerge(pg.layer),
    ),
  )
  const toAlpacaSide = (side: Intent['side']): AlpacaOrderSide =>
    side === exec.contractsMod.OrderSide.Buy ? exec.alpacaModel.OrderSide.Buy : exec.alpacaModel.OrderSide.Sell
  const maxObs = (items: readonly { readonly observedAt: string }[], fallback: string) =>
    items.length === 0
      ? fallback
      : items.reduce((mx, x) => (x.observedAt > mx ? x.observedAt : mx), items[0]!.observedAt)
  const makeRec = (
    observedAt: string,
    positions: readonly Position[],
    orders: readonly Order[],
    tradingDate: IsoDate,
  ): ReconciliationPassResult => {
    const account = { ...baseAccount, observedAt },
      positionsObservedAt = maxObs(positions, observedAt),
      ordersObservedAt = maxObs(orders, observedAt)
    const hash = Result.getOrThrow(
      m.brokerModel.reconciledStateHash({
        account,
        positions,
        positionsObservedAt,
        orders,
        ordersObservedAt,
        accountingHash: m.jevNativePg.fixture.portfolio.brokerState.accountingHash,
      }),
    )
    const mat = {
      ...baseRec,
      reconciliationId: sha256(`mw-rec-m-${observedAt}-${positions.length}-${orders.length}`),
      expectedHash: hash,
      observedHash: hash,
      reconciledAt: observedAt,
    }
    const reconciliationId = Result.getOrThrow(
      canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: mat }),
    )
    const exact = {
      ...mat,
      reconciliationId,
      contentHash: Result.getOrThrow(canonicalHashV1Result({ ...mat, reconciliationId })),
    }
    return {
      brokerState: {
        ...m.jevNativePg.fixture.portfolio.brokerState,
        account,
        positions,
        positionsObservedAt,
        orders,
        ordersObservedAt,
        reconciliation: exact,
        unknownOrderCount: 0,
      },
      report: {
        reconciliation: exact,
        metrics: {
          brokerPollAgeMs: 0,
          oldestUnknownMutationAgeMs: 0,
          cashDifferenceMicros: '0',
          positionDifferenceMicros: '0',
          equityDifferenceMicros: '0',
          accountingExact: true,
          discrepancyCount: 0,
        },
      },
      riskContext: {
        tradingDate,
        authority: makePaperAuth(exec.contractsMod, generationHash, observedAt),
        authorityObservedAt: observedAt,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: account.equityMicros,
        peakEquityMicros: account.equityMicros,
      },
    }
  }
  const makeFilledOrderPair = (p: {
    readonly intent: Intent
    readonly brokerOrderId: string
    readonly createdAt: string
    readonly observedAt: string
    readonly assetId: string
    readonly extendedHours: boolean
  }): { readonly alpaca: AlpacaOrder; readonly domain: Order } => ({
    alpaca: {
      accountId,
      brokerOrderId: p.brokerOrderId,
      clientOrderId: p.intent.clientOrderId,
      createdAt: p.createdAt,
      updatedAt: p.observedAt,
      assetId: p.assetId,
      assetClass: exec.alpacaModel.AssetClass.UsEquity,
      symbol: p.intent.symbol,
      quantityAtoms: p.intent.quantityAtoms,
      filledQuantityAtoms: p.intent.quantityAtoms,
      orderClass: exec.alpacaModel.OrderClass.Simple,
      orderType: exec.alpacaModel.OrderType.Limit,
      side: toAlpacaSide(p.intent.side),
      timeInForce: exec.alpacaModel.TimeInForce.Day,
      limitPriceMicros: p.intent.limitPriceMicros,
      status: exec.alpacaModel.OrderStatus.Filled,
      extendedHours: p.extendedHours,
      observedAt: p.observedAt,
    },
    domain: {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: p.brokerOrderId,
      clientOrderId: p.intent.clientOrderId,
      intentId: p.intent.intentId,
      symbol: p.intent.symbol,
      side: p.intent.side,
      orderType: p.intent.orderType,
      timeInForce: p.intent.timeInForce,
      quantityAtoms: p.intent.quantityAtoms,
      filledQuantityAtoms: p.intent.quantityAtoms,
      limitPriceMicros: p.intent.limitPriceMicros,
      status: exec.contractsMod.OrderStatus.Filled,
      observedAt: p.observedAt,
    },
  })
  const makeSubmitIds = (tag: string, s: number, intentId: string) => ({
    start: sha256(`mw-${tag}s-${s}`),
    accepted: sha256(`mw-${tag}a-${s}`),
    mutation: Result.getOrThrow(m.mutDecMod.mutationIdResult(intentId, 'SUBMIT' as MutationOperation)),
    req: `req-${tag}-${s}`,
    resp: sha256(`mw-${tag}r-${s}`),
  })
  const firstPlanned = (doc: ExecutionDecisionDocument, label: string) => {
    const target = doc.targetPlan.status === 'PLANNED' ? doc.targetPlan.intentTargets[0] : undefined,
      risk = doc.deltaRisk[0]
    if (target === undefined || risk === undefined)
      throw new Error(`Expected PLANNED ${label} target for cycle ${doc.bindings.cycleId}`)
    return { target, risk }
  }
  const makeSessionDecisionBrokerRead = (calendar: MarketCalendarObservation, observedAt: string): BrokerReadShape => {
    const unused = Effect.die(new Error('decision building must not use unrelated broker reads'))
    return {
      ...m.entryBrokerReads.longEntryBrokerReads({ ...baseAccount, observedAt }, observedAt),
      positions: unused,
      orders: () => unused,
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: {
            requestId: 'mw-cal',
            status: 200,
            contentHash: calendar.normalizedResponseHash,
            observedAt,
          },
        }),
    }
  }
  const withDecisionTestServices = <A, E, R>(eff: Effect.Effect<A, E, R>, brokerRead: BrokerReadShape) => {
    const base = eff.pipe(
      Effect.provideService(exec.alpacaModel.BrokerRead, brokerRead),
      m.harness.withExecutionStores(m.harness.unusedExecutionStores, {
        restrictAuthority: () => Effect.die('unexpected restrictAuthority'),
      }),
      m.harness.withEmptyCandidateObservations,
      m.harness.provideJevTestServices,
    )
    return base
  }
  const intradayMarketData: IntradayMarketDataService = {
    check: Effect.void,
    loadSnapshot: (query) =>
      Effect.sync(
        () =>
          m.streamingFixture.streamingFixtureFromRaw(
            m.jevMarketFixture.makeJevMarketTestSnapshot(
              m.harness.currentIntradayProtocol,
              { ...query, archiveWatermarks: [] },
              { NVDA: 0.02 },
              10,
            ),
            query,
          ).snapshot,
      ),
    verifyReference: m.streamingFixture.fixtureStreamingReference,
  }

  try {
    const templateFixture = await m.harness.executionLifecycleFixture(undefined, m.jevNativePg.retainedRuntime)
    const firstSessionStartAt = utcInstantFromEpochMillis(
      Math.max(
        Date.parse(templateFixture.document.createdAt),
        Date.parse(m.jevNativePg.fixture.observation.payload.observedAt),
      ) + 30_000,
    )
    const sessionPlanBase = {
      firstSessionDate: templateFixture.boundCycle.window.executionSessionDate,
      firstSessionOpenAt: templateFixture.boundCycle.window.executionOpenAt,
      firstSessionCloseAt: templateFixture.boundCycle.window.executionCloseAt,
      firstSessionStartAt,
      warmupAfterOpenMs: templateFixture.boundCycle.identity.executionPolicy.warmupAfterOpenMs,
      submissionCutoffBeforeCloseMs: templateFixture.boundCycle.identity.executionPolicy.submissionCutoffBeforeCloseMs,
      flattenBeforeCloseMs: m.jevNativePg.fixture.protocol.flattenBeforeCloseMinutes * 60_000,
      stepMs: FILL_UNIT_STEP_MS,
      unitDurationMs: FILL_UNIT_DURATION_MS,
    }
    const lastPlannedUnitIndex = initialUnitIndex + Math.max(0, args.coldUnits + args.warmupUnits + args.warmUnits - 1)
    planFillUnitSessionSlot({ ...sessionPlanBase, unitIndex: initialUnitIndex })
    planFillUnitSessionSlot({ ...sessionPlanBase, unitIndex: lastPlannedUnitIndex })

    let cachedSession:
      | {
          readonly sessionDate: string
          readonly calendar: MarketCalendarObservation
          readonly executionCalendar: ReturnType<
            typeof m.cycleConst.makeExecutionCalendarObservation
          > extends Result.Result<infer T, unknown>
            ? T
            : never
          readonly window: typeof templateFixture.boundCycle.window
        }
      | undefined
    const getSessionContext = (slot: FillUnitSessionSlot) => {
      if (cachedSession?.sessionDate === slot.sessionDate) return cachedSession
      const calendarMaterial = m.marketCalFixture.withProviderSessions({
        schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
        source: 'alpaca-v2-calendar' as const,
        requestedRange: { start: slot.previousSessionDate, end: slot.calendarRangeEndDate },
        timeZone: 'UTC' as const,
        sessions: [
          {
            date: slot.previousSessionDate,
            openAt: slot.previousExecutionOpenAt,
            closeAt: slot.previousExecutionCloseAt,
          },
          {
            date: slot.sessionDate,
            openAt: slot.executionOpenAt,
            closeAt: slot.executionCloseAt,
          },
        ],
      })
      const calendar: MarketCalendarObservation = {
        ...calendarMaterial,
        normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)),
      }
      const executionCalendar = Result.getOrThrow(
        m.cycleConst.makeExecutionCalendarObservation({
          schemaVersion: calendar.schemaVersion,
          source: calendar.source,
          date: slot.sessionDate,
          openAt: slot.executionOpenAt,
          closeAt: slot.executionCloseAt,
        }),
      )
      const window = Result.getOrThrow(
        m.cycleConst.makeIntradayCycleWindow(executionCalendar, templateFixture.boundCycle.identity.executionPolicy),
      )
      cachedSession = { sessionDate: slot.sessionDate, calendar, executionCalendar, window }
      return cachedSession
    }
    return await runtime.runPromise(
      Effect.gen(function* () {
        const counter = pg.get(),
          baseSql = counter.rawSql
        const cycleStore = yield* m.cycleTag.CycleStore,
          closureStore = yield* m.closureTag.ExecutionCycleClosureStore
        const brokerEvents = yield* m.execStoreContract.BrokerEventStore,
          accounting = yield* m.execStoreContract.FillAccountingStore
        const intentStore = yield* exec.intentsDomain.IntentStore,
          mutationStore = yield* exec.mutModelMod.MutationStore,
          writerFence = yield* exec.writerFenceMod.WriterFence
        const obsAt = m.jevNativePg.fixture.observation.payload.observedAt
        yield* baseSql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at) VALUES (${accountId}, ${'e'.repeat(64)}, ${m.jevNativePg.fixture.draft.window.executionOpenAt})`
        yield* seedActivePaperAuthority(baseSql, {
          accountId,
          generationHash,
          parentGenerationHash: '7'.repeat(64),
          behaviorHash: strategy.behaviorHash,
          parameterHash: strategy.parameterHash,
          parameterSchemaVersion: strategy.parameterSchemaVersion,
          protocolHash,
          policyHash: riskPolicyHash,
          reconciliationId: baseRec.reconciliationId,
          reconciliationSchemaVersion: baseRec.schemaVersion,
          reconciliationContentHash: baseRec.contentHash,
          expectedHash: baseRec.expectedHash,
          observedHash: baseRec.observedHash,
          activatedAt: obsAt,
          initialAt: utcInstantFromEpochMillis(Date.parse(obsAt) - 1),
        })
        const observeInputBase = {
          accountId,
          brokerEnvironment: common.identity.BrokerEnvironment.Sandbox,
          authorityGenerationHash: generationHash,
          reconciliationIntervalMs: 30_000,
          reconciliationPassTimeoutMs: 30_000,
          strategy: m.jevNativePg.retainedRuntime,
          intradayMarketData,
          executionCycleClosureStore: closureStore,
        }
        const preparation = Result.getOrThrow(m.startupMod.prepareObserveStartup(observeInputBase))
        const ingestOrderAndFill = (
          intent: Intent,
          alpacaOrder: AlpacaOrder,
          ev: ReadEvidence,
          activityId: string,
          observedAt: string,
        ) =>
          Effect.gen(function* () {
            const fillEv = Result.getOrThrow(
              m.alpacaObs.fillObservation(
                {
                  accountId,
                  activityId,
                  brokerOrderId: alpacaOrder.brokerOrderId,
                  symbol: intent.symbol,
                  side: toAlpacaSide(intent.side),
                  transactionTime: observedAt.replace('Z', '000000Z'),
                  quantityAtoms: intent.quantityAtoms,
                  priceAtoms: String(BigInt(intent.limitPriceMicros) * 1000n),
                },
                alpacaOrder,
                ev,
                { intentId: intent.intentId, feeMicros: '0' },
              ),
            )
            yield* brokerEvents.ingest(
              Result.getOrThrow(m.alpacaObs.orderObservation(alpacaOrder, ev, intent.intentId)),
            )
            yield* brokerEvents.ingest(fillEv)
            return fillEv
          })

        let seq = 0
        let nextUnitIndex = initialUnitIndex
        const buildUnitFixture = (unitIndex: number) =>
          Effect.gen(function* () {
            const slot = planFillUnitSessionSlot({ ...sessionPlanBase, unitIndex })
            seq += 1
            const s = seq,
              baseMs = slot.entryAtMs,
              at = (off: number) => utcInstantFromEpochMillis(baseMs + off)
            const session = getSessionContext(slot)
            // Offset closeRecoveredAt (+1700) past submit accepted (+550) + consistencyDelayMs (1000).
            const [
              entryAt,
              entrySettledAt,
              closeCreatedAt,
              closeAcceptedAt,
              closeObservedAt,
              reconciledAt,
              closeRecoveredAt,
              completionObservedAt,
              laterReconciledAt,
            ] = FILL_UNIT_OFFSETS_MS.map(at) as [string, string, string, string, string, string, string, string, string]
            const { cycleId: _omit, ...baseIdentity } = templateFixture.boundCycle.identity
            const draft = Result.getOrThrow(
              m.cycleConst.makeCycleDraft(
                Result.getOrThrow(
                  m.cycleConst.makeCycleIdentity({
                    ...baseIdentity,
                    accountId,
                    strategyProtocolHash: protocolHash,
                    qualificationRunId: m.jevNativePg.fixture.draft.identity.qualificationRunId,
                    executionSessionDate: slot.sessionDate,
                    executionCalendarSchemaVersion: session.executionCalendar.executionCalendarSchemaVersion,
                    executionCalendarSource: session.executionCalendar.executionCalendarSource,
                    executionCalendarHash: session.executionCalendar.executionCalendarHash,
                    entryAttemptOrdinal: slot.entryAttemptOrdinal,
                  }),
                ),
                session.window,
              ),
            )
            const cycleId = draft.identity.cycleId,
              auth = makePaperAuth(exec.contractsMod, generationHash, entryAt)
            const activeCycle = m.harness.decodeFixtureCycle({
              ...draft,
              state: m.cycleModel.CycleState.Active,
              bindings: {},
              stateVersion: 2,
              createdAt: entryAt,
              updatedAt: entryAt,
            })
            const entryDecisionBrokerRead = makeSessionDecisionBrokerRead(session.calendar, entryAt)
            const entryDocument = yield* Effect.scoped(
              Effect.gen(function* () {
                const ec = yield* TestClock.make()
                yield* ec.setTime(Date.parse(entryAt))
                return yield* m.decBuilderMod
                  .buildMutationShadowCycleDecision({
                    authorityGenerationHash: generationHash,
                    cycle: activeCycle,
                    executionModel: m.jevNativePg.fixture.protocol.executionModel,
                    policy: riskPolicy,
                    strategy: m.jevNativePg.retainedRuntime,
                    reconcile: Effect.succeed(makeRec(entryAt, [], [], slot.sessionDate)),
                    intradayMarketData,
                  })
                  .pipe(Effect.provideService(Clock.Clock, ec))
              }),
            ).pipe((e) =>
              withDecisionTestServices(e, entryDecisionBrokerRead).pipe(
                Effect.provideService(exec.writerFenceMod.WriterFence, { check: Effect.void, transaction: (x) => x }),
              ),
            )
            const entry = firstPlanned(entryDocument, 'entry')
            const entryIntent = yield* exec.intentsDomain.planExecutionIntent(
              {
                schemaVersion: 'bayn.intent-plan.v3',
                ...entry.target,
                notionalLimitMicros: entry.risk.notionalLimitMicros,
                limitPriceMicros: entry.risk.limitPriceMicros,
                ...(entry.risk.protection === undefined ? {} : { protection: entry.risk.protection }),
              },
              { authority: auth },
            )
            const entryOrderId = `mw-entry-ord-${s}`,
              entryBody = Result.getOrThrow(m.mutDecisions.orderRequestBody(entryIntent)),
              entryRequestHash = Result.getOrThrow(canonicalHashV1Result(entryBody))
            const entryOrders = makeFilledOrderPair({
              intent: entryIntent,
              brokerOrderId: entryOrderId,
              createdAt: entryAt,
              observedAt: entrySettledAt,
              assetId: `asset-e-${s}`,
              extendedHours: entryBody.extended_hours,
            })
            const boundCyclePreview = m.harness.decodeFixtureCycle({
              ...activeCycle,
              bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
              stateVersion: 3,
              updatedAt: entryAt,
            })
            const signedQty =
              BigInt(entry.target.quantityAtoms) * (entry.target.side === exec.contractsMod.OrderSide.Buy ? 1n : -1n)
            const notional = ((signedQty * BigInt(entryIntent.limitPriceMicros)) / 1_000_000_000n).toString()
            const openPos: Position = {
              schemaVersion: 'bayn.position.v2',
              accountId,
              symbol: entry.target.symbol,
              quantityAtoms: signedQty.toString(),
              averageEntryPriceMicros: entryIntent.limitPriceMicros,
              costBasisMicros: notional,
              marketPriceMicros: entryIntent.limitPriceMicros,
              marketValueMicros: notional,
              unrealizedPnlMicros: '0',
              observedAt: closeCreatedAt,
            }
            const closeDecisionBrokerRead = makeSessionDecisionBrokerRead(session.calendar, closeCreatedAt)
            const closeDoc = (yield* Effect.scoped(
              Effect.gen(function* () {
                const cc = yield* TestClock.make()
                yield* cc.setTime(Date.parse(closeCreatedAt))
                return yield* m.closingBuilder
                  .prepareClosingExecutionCycleDecision({
                    input: observeInputBase,
                    preparation,
                    policy: riskPolicy,
                    cycle: boundCyclePreview,
                    entryDocument,
                    reconcile: Effect.succeed(
                      makeRec(closeCreatedAt, [openPos], [entryOrders.domain], slot.sessionDate),
                    ),
                    closeExpiresAt: boundCyclePreview.window.executionCloseAt,
                  })
                  .pipe(Effect.provideService(Clock.Clock, cc))
              }),
            ).pipe((e) =>
              withDecisionTestServices(e, closeDecisionBrokerRead).pipe(
                Effect.provideService(exec.writerFenceMod.WriterFence, { check: Effect.void, transaction: (x) => x }),
              ),
            )).document
            const close = firstPlanned(closeDoc, 'close')
            const closeIntentPlanned = yield* exec.intentsDomain.planExecutionIntent(
              {
                schemaVersion: 'bayn.intent-plan.v3',
                ...close.target,
                notionalLimitMicros: close.risk.notionalLimitMicros,
                limitPriceMicros: close.risk.limitPriceMicros,
              },
              { authority: { ...auth, updatedAt: closeCreatedAt } },
            )
            const closeRisk = close.risk.evaluation.decision
            const closeOrderId = `mw-close-ord-${s}`,
              closeBody = Result.getOrThrow(m.mutDecisions.orderRequestBody(closeIntentPlanned)),
              closeRequestHash = Result.getOrThrow(canonicalHashV1Result(closeBody))
            const closeOrders = makeFilledOrderPair({
              intent: closeIntentPlanned,
              brokerOrderId: closeOrderId,
              createdAt: closeCreatedAt,
              observedAt: closeObservedAt,
              assetId: `asset-c-${s}`,
              extendedHours: closeBody.extended_hours,
            })
            return {
              s,
              slot,
              session,
              draft,
              cycleId,
              entryAt,
              entryApprovedAt: at(10),
              entryIoStartedAt: at(20),
              entryAcceptedAt: at(30),
              entrySettledAt,
              entryDocument,
              entryRisk: entry.risk.evaluation.decision,
              entryIntent,
              entryOrderId,
              entryBody,
              entryRequestHash,
              entryOrders,
              closeCreatedAt,
              closeApprovedAt: at(510),
              closeIoStartedAt: at(520),
              closeAcceptedAt,
              closeDoc,
              closeRisk,
              closeIntentPlanned,
              closeOrderId,
              closeBody,
              closeRequestHash,
              closeOrders,
              closeObservedAt,
              reconciledAt,
              closeRecoveredAt,
              completionObservedAt,
              laterReconciledAt,
            }
          })
        type PrebuiltFillFixture = Effect.Success<ReturnType<typeof buildUnitFixture>>
        const seedUnitInPostgres = (f: PrebuiltFillFixture) =>
          Effect.gen(function* () {
            yield* baseSql`UPDATE simulated_execution_clocks SET observed_at=${f.entryAt} WHERE account_id=${accountId}`
            yield* cycleStore.acquire(f.draft, f.entryAt)
            yield* cycleStore.activate(f.cycleId, f.entryAt)
            yield* m.decSources.recordDecisionSources(baseSql, f.entryDocument)
            yield* baseSql.withTransaction(
              Effect.gen(function* () {
                yield* baseSql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at) VALUES (${f.cycleId}, ${f.entryDocument.schemaVersion}, ${baseSql.json(f.entryDocument)}, ${f.entryAt})`
                yield* baseSql`UPDATE autonomous_cycles SET snapshot_id=${f.entryDocument.bindings.snapshotId},decision_hash=${f.entryDocument.contentHash},state_version=state_version+1,updated_at=${f.entryAt} WHERE cycle_id=${f.cycleId}`
              }),
            )
            yield* insertSubmittedIntent(baseSql, {
              intent: f.entryIntent,
              risk: f.entryRisk,
              cycleId: f.cycleId,
              generationHash,
              policyHash: riskPolicyHash,
              createdAt: f.entryAt,
              approvedAt: f.entryApprovedAt,
              ioStartedAt: f.entryIoStartedAt,
              acceptedAt: f.entryAcceptedAt,
              brokerOrderId: f.entryOrderId,
              requestBody: f.entryBody,
              requestHash: f.entryRequestHash,
              ids: makeSubmitIds('e', f.s, f.entryIntent.intentId),
              terminalAt: f.entrySettledAt,
            })
            yield* accounting.accountMany([
              yield* ingestOrderAndFill(
                f.entryIntent,
                f.entryOrders.alpaca,
                {
                  requestId: `req-e-o-${f.s}`,
                  status: 200,
                  contentHash: sha256(`eo-${f.s}`),
                  observedAt: f.entrySettledAt,
                },
                `mw-ef-${f.s}`,
                f.entrySettledAt,
              ),
            ])
            const boundCycle = Option.getOrThrow(yield* cycleStore.read(f.cycleId))
            yield* closureStore.bind(
              Result.getOrThrow(
                m.closureTag.makeExecutionCycleClosure({
                  schemaVersion: 'bayn.paper-cycle-closure.v1',
                  cycleId: f.cycleId,
                  entryDecisionHash: f.entryDocument.contentHash,
                  document: f.closeDoc,
                  createdAt: f.closeDoc.createdAt,
                  expiresAt: f.closeDoc.expiresAt,
                }),
              ),
            )
            yield* baseSql`UPDATE simulated_execution_clocks SET observed_at=${f.closeCreatedAt} WHERE account_id=${accountId}`
            yield* insertSubmittedIntent(baseSql, {
              intent: f.closeIntentPlanned,
              risk: f.closeRisk,
              cycleId: f.cycleId,
              generationHash,
              policyHash: riskPolicyHash,
              createdAt: f.closeCreatedAt,
              approvedAt: f.closeApprovedAt,
              ioStartedAt: f.closeIoStartedAt,
              acceptedAt: f.closeAcceptedAt,
              brokerOrderId: f.closeOrderId,
              requestBody: f.closeBody,
              requestHash: f.closeRequestHash,
              ids: makeSubmitIds('c', f.s, f.closeIntentPlanned.intentId),
            })
            return {
              seq: f.s,
              cycleId: f.cycleId,
              sessionDate: f.slot.sessionDate,
              sessionCalendar: f.session.calendar,
              entryDocument: f.entryDocument,
              entryOrder: f.entryOrders.domain,
              boundCycle,
              closeIntent: { ...f.closeIntentPlanned, riskDecisionId: f.closeRisk.decisionId },
              closeAlpacaOrder: f.closeOrders.alpaca,
              closeOrder: f.closeOrders.domain,
              closeBrokerOrderId: f.closeOrderId,
              closeObservedAt: f.closeObservedAt,
              reconciledAt: f.reconciledAt,
              closeRecoveredAt: f.closeRecoveredAt,
              completionObservedAt: f.completionObservedAt,
              laterReconciledAt: f.laterReconciledAt,
            } satisfies PreparedCloseUnit
          })

        const settleCloseUnit = (unit: PreparedCloseUnit, settleOpts: { readonly recordMetrics: boolean }) =>
          Effect.gen(function* () {
            const sqlForOps = settleOpts.recordMetrics ? counter.sql : baseSql
            const fillStart = performance.now()
            if (settleOpts.recordMetrics) counter.setOp('order-and-fill-ingest')
            const closeFillEv = yield* ingestOrderAndFill(
              unit.closeIntent,
              unit.closeAlpacaOrder,
              {
                requestId: `req-c-o-${unit.seq}`,
                status: 200,
                contentHash: sha256(`co-${unit.seq}`),
                observedAt: unit.closeObservedAt,
              },
              `mw-cf-${unit.seq}`,
              unit.closeObservedAt,
            )
            const orderAndFillIngestMs = performance.now() - fillStart
            if (settleOpts.recordMetrics) stageRecRef.record('orderAndFillIngestMs', orderAndFillIngestMs)
            unitPosts = []
            const acctStart = performance.now()
            if (settleOpts.recordMetrics) counter.setOp('accounting-accountMany')
            const receipts = yield* accounting.accountMany([closeFillEv])
            const acctEnd = performance.now()
            const post = unitPosts.length === 1 ? unitPosts[0]! : undefined
            const accountingPrepareMs = post !== undefined ? post.startedPerf - acctStart : null,
              ledgerPostMs = post !== undefined ? post.finishedPerf - post.startedPerf : null,
              receiptPersistMs = post !== undefined ? acctEnd - post.finishedPerf : null
            if (settleOpts.recordMetrics) {
              if (accountingPrepareMs !== null) stageRecRef.record('accountingPrepareMs', accountingPrepareMs)
              if (ledgerPostMs !== null) stageRecRef.record('ledgerPostMs', ledgerPostMs)
              if (receiptPersistMs !== null) stageRecRef.record('receiptPersistMs', receiptPersistMs)
            }

            const recStart = performance.now()
            if (settleOpts.recordMetrics) counter.setOp('reconciliation-cut')
            const initialRec = makeRec(unit.reconciledAt, [], [unit.entryOrder, unit.closeOrder], unit.sessionDate)
            yield* insertReconciliationCut(sqlForOps, { ...initialRec.report.reconciliation })
            yield* sqlForOps`UPDATE simulated_execution_clocks SET observed_at=${unit.closeRecoveredAt} WHERE account_id=${accountId}`
            const baseBrokerRead: BrokerReadShape = {
              ...makeSessionDecisionBrokerRead(unit.sessionCalendar, unit.closeRecoveredAt),
              orderByClientId: () =>
                Effect.succeed({
                  value: unit.closeAlpacaOrder,
                  evidence: {
                    requestId: `req-c-r-${unit.seq}`,
                    status: 200,
                    contentHash: sha256(`cr-${unit.seq}`),
                    observedAt: unit.closeRecoveredAt,
                  },
                }),
            }
            const brokerRead: BrokerReadShape = {
              ...baseBrokerRead,
              projection: {
                fresh: baseBrokerRead,
                invalidate: Effect.void,
                withMutation: (e) => e,
                submissionSnapshot: () => Effect.die('unused'),
                reconciliationSnapshot: Effect.die('unused'),
                healthSnapshot: Effect.succeed({ status: 'ok' } as unknown as ObservedBrokerState),
              },
            }
            const cache = m.cacheMod.makeBrokerStateCache(accountId, generationHash)
            yield* cache.record(initialRec)
            const program = Result.getOrThrow(
              exec.runtimeProgramMod.makeExecutionProgram(executionAuthority, {
                brokerStateCache: cache,
                verifyBrokerStateVersion: () => Effect.succeed(null),
                brokerRead,
                brokerMutation: {
                  submit: () => Effect.die('unexpected submit'),
                  cancel: () => Effect.die('unexpected cancel'),
                },
                intentStore,
                mutationStore,
                writerFence,
                riskPolicy,
                readFinalExecutionRiskContext: (now) =>
                  m.recMod.readFinalExecutionRiskContext(sqlForOps, accountId, now),
                persistedCapitalGrants: {
                  lockForSubmit: () => Effect.die('unused'),
                  read: () => Effect.die('unused'),
                },
                currentUtcInstant: Effect.succeed(unit.closeRecoveredAt),
                isCloseOnlyIntent: () => Effect.succeed(true),
              }),
            )
            let currentRec = initialRec,
              passes = 0,
              refreshes = 0,
              waits = 0,
              delayMs = 0,
              complete = false,
              clockMs = Date.parse(unit.closeRecoveredAt)
            const refreshRec = Effect.gen(function* () {
              refreshes += 1
              const r = makeRec(
                unit.laterReconciledAt,
                [],
                [
                  { ...unit.entryOrder, observedAt: unit.laterReconciledAt },
                  { ...unit.closeOrder, observedAt: unit.laterReconciledAt },
                ],
                unit.sessionDate,
              )
              yield* insertReconciliationCut(sqlForOps, { ...r.report.reconciliation })
              yield* sqlForOps`UPDATE simulated_execution_clocks SET observed_at=${unit.laterReconciledAt} WHERE account_id=${accountId}`
              yield* cache.record(r)
              currentRec = r
              clockMs = Date.parse(unit.laterReconciledAt)
              return r
            })
            yield* Effect.scoped(
              Effect.gen(function* () {
                const cc = yield* TestClock.make()
                for (let pass = 0; pass < 4; pass++) {
                  passes += 1
                  yield* cc.setTime(clockMs)
                  if (settleOpts.recordMetrics) counter.setOp('controller-close-recovery')
                  const outcome = yield* m.boundExec
                    .executeBoundExecutionCycle(
                      { ...observeInputBase, executionCycleClosureStore: closureStore },
                      preparation,
                      riskPolicy,
                      unit.boundCycle,
                      unit.entryDocument,
                      { read: Effect.succeed(currentRec), refresh: refreshRec.pipe(Effect.orDie) },
                      { _tag: 'Mutation', executionProgram: program },
                    )
                    .pipe(Effect.provideService(Clock.Clock, cc), (e) => withDecisionTestServices(e, brokerRead))
                  if (outcome._tag === 'Complete') {
                    complete = true
                    break
                  }
                  if (outcome._tag === 'PostMutationReconciliation') {
                    waits += 1
                    delayMs += outcome.delayMs
                    if (outcome.brokerRefreshRequired !== false) yield* refreshRec
                    continue
                  }
                  break
                }
              }),
            )
            const closeRecoveryAndReconcileMs = performance.now() - recStart
            if (settleOpts.recordMetrics) stageRecRef.record('closeRecoveryAndReconcileMs', closeRecoveryAndReconcileMs)
            const finishStart = performance.now()
            let cycleCompleted = false
            if (complete) {
              if (settleOpts.recordMetrics) counter.setOp('cycle-finish')
              const fx = yield* Effect.exit(
                cycleStore.finish(
                  unit.cycleId,
                  m.cycleModel.CycleState.Completed,
                  refreshes > 0 ? unit.laterReconciledAt : unit.completionObservedAt,
                ),
              )
              cycleCompleted = fx._tag === 'Success' && fx.value.cycle.state === m.cycleModel.CycleState.Completed
            }
            const confirmEnd = performance.now(),
              cycleFinishMs = confirmEnd - finishStart

            if (!settleOpts.recordMetrics) {
              const [intRow] = yield* baseSql<{
                readonly state: string
              }>`SELECT state FROM intents WHERE intent_id=${unit.closeIntent.intentId}`
              const [cycRow] = yield* baseSql<{
                readonly state: string
              }>`SELECT state FROM autonomous_cycles WHERE cycle_id=${unit.cycleId}`
              if (!complete || !cycleCompleted || cycRow?.state !== 'COMPLETED' || intRow?.state !== 'TERMINAL') {
                return yield* new ReleasePreparedUnitError({
                  message: `Failed to release prepared close unit ${unit.cycleId}: complete=${complete} cycleCompleted=${cycleCompleted} cycleState=${cycRow?.state ?? 'missing'} intentState=${intRow?.state ?? 'missing'}`,
                })
              }
              return {
                ok: true,
                verifiedReceipts: 0,
                transferIdsVerifiedCount: 0,
                incompleteCycles: 0,
                financialMismatches: 0,
              } satisfies ScheduledUnitOutcome
            }

            stageRecRef.record('cycleFinishMs', cycleFinishMs)
            closeRecoveryRef.totalControllerPasses += passes
            closeRecoveryRef.totalReconciliationRefreshes += refreshes
            closeRecoveryRef.totalPostMutationWaits += waits
            closeRecoveryRef.totalScheduledPostMutationDelayMs += delayMs

            const verifyStart = performance.now()
            const [ordRow] = yield* baseSql<{
              readonly status: string
              readonly filled_quantity_atoms: string
              readonly intent_id: string | null
              readonly broker_order_id: string
            }>`SELECT status, filled_quantity_atoms::text, intent_id, broker_order_id FROM orders WHERE broker_order_id=${unit.closeBrokerOrderId} LIMIT 1`
            const [intRow] = yield* baseSql<{
              readonly state: string
              readonly terminal_outcome: string | null
            }>`SELECT state, terminal_outcome FROM intents WHERE intent_id=${unit.closeIntent.intentId}`
            const [mutRow] = yield* baseSql<{
              readonly event_type: string
              readonly broker_order_id: string | null
            }>`SELECT event_type, broker_order_id FROM mutation_events WHERE intent_id=${unit.closeIntent.intentId} AND operation='SUBMIT' ORDER BY sequence DESC LIMIT 1`
            const [rcpRow] = yield* baseSql<{
              readonly transfer_ids: readonly string[]
            }>`SELECT transfer_ids::text[] AS transfer_ids FROM accounting_receipts WHERE receipt_id=${receipts[0]?.receiptId ?? ''}`
            const [cycRow] = yield* baseSql<{
              readonly state: string
              readonly terminal_at: string | null
            }>`SELECT state, terminal_at::text FROM autonomous_cycles WHERE cycle_id=${unit.cycleId}`
            stageRecRef.record('verifyReadbackMs', performance.now() - verifyStart)

            const orderOk =
              ordRow?.status === 'FILLED' &&
              ordRow.filled_quantity_atoms === unit.closeIntent.quantityAtoms &&
              ordRow.intent_id === unit.closeIntent.intentId &&
              ordRow.broker_order_id === unit.closeBrokerOrderId
            const intentOk = intRow?.state === 'TERMINAL' && intRow.terminal_outcome === 'FILLED'
            const mutOk = mutRow?.event_type === 'RECOVERY_FOUND' && mutRow.broker_order_id === unit.closeBrokerOrderId
            const cycleOk = cycleCompleted && cycRow?.state === 'COMPLETED' && cycRow.terminal_at !== null
            const transfersOk =
              receipts.length === 1 &&
              post !== undefined &&
              rcpRow !== undefined &&
              verifyTransferIdMatch({
                capturedJournalTransferIds: post.transferIds,
                receiptTransferIds: receipts[0]!.transferIds,
                persistedTransferIds: rcpRow.transfer_ids,
              })
            if (cycleOk) closeRecoveryRef.completedCyclesVerified += 1
            const financialOk = orderOk && intentOk && mutOk && transfersOk
            const ok = financialOk && cycleOk
            fillBoundarySamplesRef.push({
              fillToReceiptMs: acctEnd - fillStart,
              finalFillToConfirmationMs: cycleOk ? confirmEnd - fillStart : null,
              measuredStagesMs: {
                orderAndFillIngest: orderAndFillIngestMs,
                accountingPrepare: accountingPrepareMs,
                ledgerPost: ledgerPostMs,
                receiptPersist: receiptPersistMs,
                closeRecoveryAndReconcile: closeRecoveryAndReconcileMs,
                cycleFinish: cycleFinishMs,
              },
              transferIdsVerified: transfersOk,
              invalidClock: acctEnd - fillStart < 0 || cycleFinishMs < 0,
            })
            return {
              ok,
              verifiedReceipts: rcpRow !== undefined ? 1 : 0,
              transferIdsVerifiedCount: transfersOk ? 1 : 0,
              incompleteCycles: cycleOk ? 0 : 1,
              financialMismatches: financialOk ? 0 : 1,
            } satisfies ScheduledUnitOutcome
          })

        let stageRecRef = makeStageRecorder()
        let fillBoundarySamplesRef: FillBoundarySample[] = []
        let closeRecoveryRef = {
          totalControllerPasses: 0,
          totalReconciliationRefreshes: 0,
          totalPostMutationWaits: 0,
          totalScheduledPostMutationDelayMs: 0,
          completedCyclesVerified: 0,
        }
        const runPhase = (phase: MatchedWorkloadPhase, units: number) =>
          Effect.gen(function* () {
            const stageRec = makeStageRecorder(),
              fillBoundarySamples: FillBoundarySample[] = []
            const closeRecovery = {
              totalControllerPasses: 0,
              totalReconciliationRefreshes: 0,
              totalPostMutationWaits: 0,
              totalScheduledPostMutationDelayMs: 0,
              completedCyclesVerified: 0,
            }
            stageRecRef = stageRec
            fillBoundarySamplesRef = fillBoundarySamples
            closeRecoveryRef = closeRecovery
            const phaseStartUnitIndex = nextUnitIndex
            const fixtures: PrebuiltFillFixture[] = []
            for (let u = 0; u < units; u++) fixtures.push(yield* buildUnitFixture(phaseStartUnitIndex + u))
            nextUnitIndex += units
            return yield* runScheduledPhase({
              scenario: args.scenario,
              load: args.load,
              phase,
              units,
              tailFloor: args.tailFloor,
              counter,
              baseSql,
              stageRec,
              ...(options?.scheduleClock === undefined ? {} : options.scheduleClock),
              prepareUnit: (u) =>
                Effect.gen(function* () {
                  const prepared = yield* seedUnitInPostgres(fixtures[u]!)
                  const maybePromise = options?.onUnitPrepared?.({
                    phase,
                    unitIndex: phaseStartUnitIndex + u,
                    prepared,
                  })
                  if (maybePromise !== undefined) yield* Effect.promise(() => maybePromise)
                  return prepared
                }),
              releasePreparedUnit: (_u, unit: PreparedCloseUnit) =>
                settleCloseUnit(unit, { recordMetrics: false }).pipe(Effect.asVoid),
              ...(options?.onBeforeWalStart === undefined
                ? {}
                : {
                    onBeforeWalStart: (u: number, prepared: PreparedCloseUnit) =>
                      options.onBeforeWalStart?.({ phase, unitIndex: phaseStartUnitIndex + u, prepared }),
                  }),
              executeUnit: (_u, unit: PreparedCloseUnit) => settleCloseUnit(unit, { recordMetrics: true }),
              finalize: (report): MatchedArmPhaseReport => ({
                ...report,
                fillBoundaries: summarizeFillBoundaries(fillBoundarySamples, units, args.tailFloor),
                closeRecovery: { ...closeRecovery },
              }),
            })
          })
        const cold = yield* runPhase('cold', args.coldUnits)
        if (args.warmupUnits > 0) yield* runPhase('warm', args.warmupUnits)
        const warm = yield* runPhase('warm', args.warmUnits)
        return { cold: cold.report, warm: warm.report, errorCount: cold.errorCount + warm.errorCount }
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

const main = async (): Promise<number> => {
  const args = parseArmArgs(process.argv.slice(2)),
    profile = SCENARIO_PROFILES[args.scenario]
  const result =
    args.scenario === 'managed-positions-exit-advice'
      ? await runManagedPositionsScenario(args)
      : args.scenario === 'entry-due-to-submit'
        ? await runEntryDueToSubmitScenario(args)
        : await runFillToConfirmationScenario(args)
  const output: MatchedArmRunOutput = {
    schemaVersion: MATCHED_WORKLOAD_ARM_SCHEMA_VERSION,
    arm: args.arm,
    pairIndex: args.pairIndex,
    scenario: args.scenario,
    load: args.load,
    baynRoot: args.baynRoot,
    sourceRevision: readGitRevision(args.baynRoot),
    measurementBoundary: profile.measurementBoundary,
    boundaryKind: profile.boundaryKind,
    cold: result.cold,
    warm: result.warm,
    errorCount: result.errorCount,
  }
  console.log(`MATCHED_WORKLOAD_ARM_JSON:${JSON.stringify(output)}`)
  return result.errorCount > 0 ? 1 : 0
}

if (import.meta.main) process.exitCode = await main()
