import { continuousMarketHours } from '../market-hours'
import { JevPurpose } from '../jev/portfolio'
import { JevBatchPlanVersion } from '../jev/batch'
import { entryAblationStrategyIdentity, makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Option, Result, Schema } from 'effect'

import { operationalError } from '../errors'
import { formatRecordedEntryFeatureFlags } from '../feature-flags/catalog'
import {
  CandidateObservationStore,
  type CandidateObservation,
  type XenonWindowRead,
} from '../observe-composition/candidate-observation'
import { PositiveMicrosSchema, Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { reproduceJevCandidateObservation } from '../jev/observation'
import { verifyJevPortfolioSources } from './jev-position-postgres'
import {
  DecisionDocumentPaths,
  ObservationPayloadPaths,
  ProtectionJsonbPaths,
  jsonbText,
  jsonbTimestamptz,
  jsonbValue,
} from './jsonb-paths'
import { jevBehaviorHashForProtocol, qualifyingJevProtocolHash } from '../jev/protocol'
import { xenonEntryWindow } from '../jev/xenon-window'
import {
  alphaObservationVersion,
  decodeIntradayAlphaPolicy,
  intradayAlphaStrategyIdentity,
  type IntradayAlphaPolicy,
} from '../strategy/intraday-alpha/policy'
import { IntradayAlphaPhase } from '../strategy/intraday-alpha/policy'
import { isIntradayAlphaObservation, reproduceIntradayAlphaObservation } from '../strategy/intraday-alpha/observation'
import {
  decodeRepeatedMomentumPolicy,
  repeatedMomentumStrategyIdentity,
  type RepeatedMomentumPolicy,
} from '../strategy/repeated-momentum/policy'

type ReproducedJevObservation = Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
type ReproducedIntradayAlphaObservation = Result.Result.Success<ReturnType<typeof reproduceIntradayAlphaObservation>>

const recordCandidateObservation = (
  sql: PgClient.PgClient,
  { contentHash, payload }: CandidateObservation,
  reproduced: ReproducedJevObservation | ReproducedIntradayAlphaObservation | undefined,
  policy: JevBatchPlanVersion | RepeatedMomentumPolicy | IntradayAlphaPolicy,
) =>
  Effect.gen(function* () {
    if (reproduced !== undefined) {
      const control =
        policy === JevBatchPlanVersion.Ablation
          ? yield* Effect.fromResult(entryAblationStrategyIdentity(makeEntryAblationPolicy(reproduced.protocol)))
          : typeof policy !== 'string'
            ? policy.schemaVersion !== 'bayn.repeated-momentum-policy.v1'
              ? yield* Effect.fromResult(intradayAlphaStrategyIdentity(policy))
              : yield* Effect.fromResult(repeatedMomentumStrategyIdentity(policy))
            : null
      const parameterHash =
        control?.strategy.parameterHash ?? (yield* Effect.fromResult(canonicalHashV1Result(reproduced.protocol)))
      const protocolHash =
        control?.protocolHash ??
        (yield* Effect.fromResult(
          makeStrategyProtocolHashResult({
            name: 'jev',
            behaviorHash: jevBehaviorHashForProtocol(reproduced.protocol),
            parameterHash,
            parameterSchemaVersion: reproduced.protocol.schemaVersion,
          }),
        ))
      const state = reproduced.portfolio.brokerState
      const reconciliation = state.reconciliation
      yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
        strictParseOptions,
      )(
        yield* sql`
        SELECT EXISTS (
          SELECT 1 FROM autonomous_cycles AS cycle
          JOIN authority_generations AS generation ON generation.generation_hash = ${reproduced.authorityGenerationHash}
          JOIN reconciliations AS evidence ON evidence.reconciliation_id = ${reconciliation.reconciliationId}
          WHERE cycle.cycle_id = ${reproduced.cycleId} AND cycle.strategy_name = 'jev'
            AND cycle.account_id = ${state.account.accountId} AND cycle.strategy_protocol_hash = ${protocolHash}
            AND (generation.account_id IS NULL OR generation.account_id = cycle.account_id)
            AND (generation.strategy_parameter_hash IS NULL OR generation.strategy_parameter_hash = ${parameterHash})
            AND evidence.account_id = cycle.account_id AND evidence.expected_hash = ${reconciliation.expectedHash}
            AND evidence.observed_hash = ${reconciliation.observedHash} AND evidence.content_hash = ${reconciliation.contentHash}
            AND evidence.status = 'EXACT' AND evidence.reconciled_at = ${reconciliation.reconciledAt}::timestamptz
            AND evidence.discrepancies = '[]'::jsonb
        ) AS matches
      `,
      )
      yield* verifyJevPortfolioSources(sql, reproduced.cycleId, reproduced.portfolio, {
        skipReconciliationCheck: true,
      })
    }
    const inserted = yield* sql`
      INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
      VALUES (${contentHash}, ${payload.cycleId}, ${payload.observedAt}::timestamptz, ${sql.json(payload)})
      ON CONFLICT (content_hash) DO NOTHING
      RETURNING content_hash
    `
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ content_hash: Sha256Schema })),
      strictParseOptions,
    )(inserted)
    if (rows.length === 1 && rows[0]?.content_hash === contentHash) return
    const existing = yield* sql`
      SELECT candidate_observation_payload(payload) = ${sql.json(payload)} AS matches
      FROM intraday_candidate_observations WHERE content_hash = ${contentHash}
    `
    yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
      strictParseOptions,
    )(existing)
  }).pipe(
    Effect.mapError((cause) =>
      operationalError({
        component: 'database',
        operation: 'candidate-observation',
        message: 'candidate observation was not durably recorded',
        cause,
      }),
    ),
  )

export const recordReproducedJevObservation = (
  sql: PgClient.PgClient,
  source: ReproducedJevObservation,
  policy: JevBatchPlanVersion | RepeatedMomentumPolicy,
) => {
  const { snapshot, contentHash, ...payload } = source
  return recordCandidateObservation(
    sql,
    { contentHash, payload: { ...payload, manifest: snapshot.manifest } },
    source,
    policy,
  )
}

const entryWindowCycleIds = (sql: PgClient.PgClient, cycleId: string) => sql`
  SELECT previous.cycle_id FROM autonomous_cycles AS current
  JOIN autonomous_cycles AS previous ON (
    previous.cycle_id = current.cycle_id OR (
      previous.schema_version = current.schema_version AND
      previous.identity_schema_version = current.identity_schema_version AND
      previous.strategy_name = current.strategy_name AND
      previous.strategy_protocol_hash = current.strategy_protocol_hash AND
      previous.qualification_run_id = current.qualification_run_id AND
      previous.account_id = current.account_id AND
      previous.execution_policy_hash = current.execution_policy_hash AND
      previous.execution_calendar_schema_version = current.execution_calendar_schema_version AND
      previous.execution_calendar_source = current.execution_calendar_source AND (
        (current.execution_calendar_schema_version = ${continuousMarketHours.schemaVersion} AND
         current.execution_calendar_source = ${continuousMarketHours.source}) OR (
          previous.execution_calendar_hash = current.execution_calendar_hash AND
          previous.execution_session_date = current.execution_session_date
        )
      )
    )
  ) WHERE current.cycle_id = ${cycleId}
`

export const latestJevObservationWindowQuery = (
  sql: PgClient.PgClient,
  { cycleId, purpose, schemaVersion }: Parameters<CandidateObservationStore['Service']['latestJevWindowEnd']>[0],
) => {
  const schema =
    schemaVersion === 'bayn.intraday-alpha-observation.v4'
      ? sql`'bayn.intraday-alpha-observation.v4'`
      : schemaVersion === 'bayn.intraday-alpha-observation.v3'
        ? sql`'bayn.intraday-alpha-observation.v3'`
        : schemaVersion === 'bayn.intraday-alpha-observation.v2'
          ? sql`'bayn.intraday-alpha-observation.v2'`
          : schemaVersion === 'bayn.intraday-alpha-observation.v1'
            ? sql`'bayn.intraday-alpha-observation.v1'`
            : sql`'bayn.jev-observation.v1'`
  return purpose !== JevPurpose.Entry
    ? sql`
        SELECT max(${jsonbText('payload', ObservationPayloadPaths.manifestRangeEndAt)}) AS at FROM intraday_candidate_observations
        WHERE cycle_id = ${cycleId}
          AND ${jsonbText('payload', ObservationPayloadPaths.schemaVersion)} = ${schema}
          AND ${jsonbText('payload', ObservationPayloadPaths.portfolioPurpose)} = ${purpose}
      `
    : sql`
        SELECT max(latest.at) AS at FROM (
          SELECT ${jsonbText('observation.payload', ObservationPayloadPaths.manifestRangeEndAt)} AS at
          FROM intraday_candidate_observations AS observation
          WHERE ${jsonbText('observation.payload', ObservationPayloadPaths.schemaVersion)} = ${schema}
            AND ${jsonbText('observation.payload', ObservationPayloadPaths.portfolioPurpose)} = ${purpose}
            AND ${jsonbText('observation.payload', ObservationPayloadPaths.manifestRangeEndAt)} IS NOT NULL
            AND observation.cycle_id = ANY(ARRAY(
              ${entryWindowCycleIds(sql, cycleId)}
            ))
          ORDER BY ${jsonbText('observation.payload', ObservationPayloadPaths.manifestRangeEndAt)} DESC LIMIT 1
        ) AS latest
      `
}

// A cancel request can race a fill. Only skip observations proven to have submitted zero orders
// or ended in a terminal zero-fill outcome; leave uncertain, pending, or filled attempts fail-closed.
const confirmedUnfilledAttempt = (
  sql: PgClient.PgClient,
  cycleId: string,
  window: NonNullable<ReturnType<typeof xenonEntryWindow>>,
) => sql`(
  (
    NOT EXISTS (SELECT 1 FROM intents i WHERE i.cycle_id = c.cycle_id)
    AND (
      (
        c.state = 'NO_TRADE'
        AND d.cycle_id IS NOT NULL
        AND jsonb_array_length(COALESCE(${jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds)}, '[]'::jsonb)) = 0
      )
      OR (
        c.decision_hash IS NULL
        AND NOT EXISTS (SELECT 1 FROM autonomous_cycle_shadow_decisions sd WHERE sd.cycle_id = c.cycle_id)
        AND (c.state = 'BLOCKED' OR (c.cycle_id = ${cycleId} AND c.state = 'ACTIVE'))
      )
    )
  )
  OR (
    d.cycle_id IS NULL
    AND c.decision_hash IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM autonomous_cycle_shadow_decisions d_bound
      JOIN intraday_candidate_observations o2
        ON o2.cycle_id = c.cycle_id
        AND o2.content_hash = coalesce(d_bound.observation_hash, ${jsonbText('d_bound.document', DecisionDocumentPaths.strategyObservationHash)})
      WHERE d_bound.cycle_id = c.cycle_id
        AND d_bound.decision_hash = c.decision_hash
        AND ${jsonbText('d_bound.document', DecisionDocumentPaths.mode)} = 'PAPER'
        AND o2.content_hash <> o.content_hash
        AND ${jsonbText('o2.payload', ObservationPayloadPaths.schemaVersion)} = 'bayn.jev-observation.v1'
        AND ${jsonbText('o2.payload', ObservationPayloadPaths.portfolioPurpose)} = 'ENTRY'
        AND ${jsonbText('o2.payload', ObservationPayloadPaths.authorityGenerationHash)} = ${jsonbText('o.payload', ObservationPayloadPaths.authorityGenerationHash)}
        AND ${jsonbText('o2.payload', ObservationPayloadPaths.manifestRangeEndAt)} BETWEEN ${window.startAt} AND ${window.endAt}
        AND ${jsonbText('o2.payload', ObservationPayloadPaths.manifestRangeEndAt)} > ${jsonbText('o.payload', ObservationPayloadPaths.manifestRangeEndAt)}
    )
  )
  OR (
    c.state = 'COMPLETED'
    AND d.cycle_id IS NOT NULL
    AND entry.state = 'TERMINAL'
    AND jsonb_array_length(${jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds)}) = 1
    AND NOT EXISTS (SELECT 1 FROM intents i2 WHERE i2.cycle_id = c.cycle_id AND i2.intent_id <> entry.intent_id)
    AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.intent_id = entry.intent_id)
    AND (
      (
        entry.terminal_outcome = 'REJECTED'
        AND NOT EXISTS (
          SELECT 1 FROM orders ord WHERE ord.intent_id = entry.intent_id AND ord.account_id = entry.account_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM mutation_events m WHERE m.intent_id = entry.intent_id AND m.operation <> 'SUBMIT'
        )
        AND (
          SELECT m.event_type IN ('SUBMIT_REJECTED', 'SUBMIT_DENIED') AND m.broker_order_id IS NULL
          FROM mutation_events m
          WHERE m.intent_id = entry.intent_id AND m.operation = 'SUBMIT'
          ORDER BY m.sequence DESC LIMIT 1
        )
      )
      OR (
        entry.terminal_outcome IN ('CANCELED', 'EXPIRED', 'REJECTED')
        AND EXISTS (
          WITH latest AS (
            SELECT DISTINCT ON (ord.broker_order_id) ord.*
            FROM orders ord JOIN broker_events e USING (event_id)
            WHERE ord.intent_id = entry.intent_id AND ord.account_id = entry.account_id AND e.account_id = entry.account_id
            ORDER BY ord.broker_order_id, ord.broker_updated_at COLLATE "C" DESC,
              e.source_sequence DESC, e.event_id COLLATE "C" DESC
          )
          SELECT 1 FROM latest root
          WHERE root.parent_broker_order_id IS NULL AND root.client_order_id = entry.client_order_id
            AND root.symbol = entry.symbol AND root.side = entry.side AND root.quantity_atoms = entry.quantity_atoms
            AND (SELECT m.event_type IN ('SUBMIT_ACCEPTED','RECOVERY_FOUND') AND m.broker_order_id = root.broker_order_id
                 FROM mutation_events m WHERE m.intent_id = entry.intent_id AND m.operation = 'SUBMIT'
                 ORDER BY m.sequence DESC LIMIT 1)
            AND (CASE WHEN EXISTS (
                   SELECT 1 FROM mutation_events m WHERE m.intent_id = entry.intent_id AND m.operation = 'CANCEL'
                 ) THEN (
                   SELECT m.event_type = 'RECOVERY_FOUND' AND m.broker_order_id = root.broker_order_id
                   FROM mutation_events m WHERE m.intent_id = entry.intent_id AND m.operation = 'CANCEL'
                   ORDER BY m.sequence DESC LIMIT 1
                 ) ELSE root.status = entry.terminal_outcome END)
            AND NOT EXISTS (
              SELECT 1 FROM latest leg WHERE (
                leg.status IN ('CANCELED', 'EXPIRED', 'REJECTED') AND leg.filled_quantity_atoms = 0 AND leg.symbol = root.symbol
                AND (leg.broker_order_id = root.broker_order_id OR leg.parent_broker_order_id = root.broker_order_id)
              ) IS NOT TRUE
            )
        )
      )
    )
  )
)`

const waterfillFeatureFlags = formatRecordedEntryFeatureFlags({ xenonTripleRisk: true, xenonObservedRanking: true })

const readXenonWindowQuery = (
  sql: PgClient.PgClient,
  { cycleId, session }: XenonWindowRead,
  protocolHash: string,
  window: NonNullable<ReturnType<typeof xenonEntryWindow>>,
) => sql`
    SELECT c.cycle_id AS "cycleId", ${jsonbText('o.payload', ObservationPayloadPaths.authorityGenerationHash)} AS "authorityGenerationHash",
      ${jsonbText('o.payload', ObservationPayloadPaths.manifestRangeEndAt)} AS "rangeEndAt",
      (${confirmedUnfilledAttempt(sql, cycleId, window)}) IS TRUE AS "skippedUnfilled",
      CASE WHEN c.state = 'ACTIVE' AND entry.state = 'TERMINAL'
        AND entry.terminal_outcome IN ('FILLED', 'CANCELED', 'EXPIRED')
        AND EXISTS (
          SELECT 1 FROM fills f WHERE f.intent_id = entry.intent_id AND f.side = entry.side
            AND f.account_id = entry.account_id AND f.symbol = entry.symbol AND f.quantity_atoms > 0
        ) THEN entry.symbol END AS symbol,
      CASE WHEN c.state = 'ACTIVE' AND entry.state = 'TERMINAL'
        AND entry.terminal_outcome = 'FILLED'
        AND entry.quantity_atoms IS NOT NULL
        AND entry.quantity_atoms > 0
        AND COALESCE((
          SELECT SUM(f.quantity_atoms) FROM fills f WHERE f.intent_id = entry.intent_id AND f.side = entry.side
            AND f.account_id = entry.account_id AND f.symbol = entry.symbol
        ), 0) = entry.quantity_atoms
        AND ${jsonbValue('d.document', DecisionDocumentPaths.strategyFeatureFlags)} = ${sql.json(waterfillFeatureFlags)}
      THEN entry.quantity_atoms::text END AS "waterfillAllocatedQuantityAtoms",
      ARRAY(
        SELECT i.intent_id FROM intents i
        WHERE i.cycle_id = c.cycle_id AND i.account_id = c.account_id AND i.symbol = entry.symbol
          AND i.authority_generation_hash = entry.authority_generation_hash
          AND (${jsonbText('i.protection', ProtectionJsonbPaths.tag)} IN ('Bracket','EquityShortBracket')
               OR ${jsonbText('i.protection', ProtectionJsonbPaths.entryDecisionHash)} = c.decision_hash)
      ) AS "protectionIntentIds"
    FROM intraday_candidate_observations o
    JOIN autonomous_cycles c ON c.cycle_id = o.cycle_id
    JOIN autonomous_cycles current ON current.cycle_id = ${cycleId}
      AND current.execution_session_date = ${session.date}
      AND current.execution_open_at = ${session.openAt} AND current.execution_close_at = ${session.closeAt}
    LEFT JOIN autonomous_cycle_shadow_decisions d
      ON d.cycle_id = c.cycle_id AND d.decision_hash = c.decision_hash
      AND c.execution_open_at = current.execution_open_at AND c.execution_close_at = current.execution_close_at
      AND c.execution_session_date = current.execution_session_date
      AND ${jsonbTimestamptz('o.payload', ObservationPayloadPaths.manifestRangeStartAt)} = current.execution_open_at
      AND ${jsonbText('d.document', DecisionDocumentPaths.mode)} = 'PAPER'
      AND coalesce(d.observation_hash, ${jsonbText('d.document', DecisionDocumentPaths.strategyObservationHash)}) = o.content_hash
    LEFT JOIN intents entry
      ON entry.cycle_id = c.cycle_id AND entry.account_id = c.account_id
      AND ${jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds)} ? entry.intent_id
      AND entry.symbol = ${jsonbText('d.document', DecisionDocumentPaths.strategyFirstSelectedSymbol)}
      AND entry.authority_generation_hash = ${jsonbText('o.payload', ObservationPayloadPaths.authorityGenerationHash)}
    WHERE o.cycle_id = ANY(ARRAY(${entryWindowCycleIds(sql, cycleId)}))
      AND c.strategy_protocol_hash = ${protocolHash}
      AND ${jsonbText('o.payload', ObservationPayloadPaths.schemaVersion)} = 'bayn.jev-observation.v1'
      AND ${jsonbText('o.payload', ObservationPayloadPaths.portfolioPurpose)} = 'ENTRY'
      AND ${jsonbText('o.payload', ObservationPayloadPaths.manifestRangeEndAt)} BETWEEN ${window.startAt} AND ${window.endAt}
    ORDER BY c.cycle_id
  `

export const makeCandidateObservationStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return {
    latestJevWindowEnd: (input) =>
      latestJevObservationWindowQuery(sql, input).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ at: Schema.NullOr(UtcInstantSchema) })]),
            strictParseOptions,
          ),
        ),
        Effect.map(([row]) => Option.fromNullishOr(row.at)),
        Effect.mapError((cause) =>
          operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Could not read the prior Jev observation window',
            cause,
          }),
        ),
      ),
    readXenonWindow: (input: XenonWindowRead) =>
      Effect.gen(function* () {
        const window = xenonEntryWindow(input.session, input.protocol, input.rangeEndAt, input.setupSchedule)
        if (window === null) return null
        const protocolHash = qualifyingJevProtocolHash(input.protocol)
        if (protocolHash === null) return null
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              cycleId: Sha256Schema,
              authorityGenerationHash: Sha256Schema,
              rangeEndAt: UtcInstantSchema,
              symbol: Schema.NullOr(SymbolSchema),
              waterfillAllocatedQuantityAtoms: Schema.NullOr(PositiveMicrosSchema),
              skippedUnfilled: Schema.Boolean,
              protectionIntentIds: Schema.Array(Sha256Schema),
            }),
          ),
          strictParseOptions,
        )(yield* readXenonWindowQuery(sql, input, protocolHash, window))
        if (rows.length === 0) return null
        const authority = input.authorityGenerationHash ?? rows[0]?.authorityGenerationHash
        const fills = []
        for (const { skippedUnfilled, rangeEndAt, symbol, waterfillAllocatedQuantityAtoms, ...row } of rows) {
          if (row.authorityGenerationHash !== authority) return null
          if (skippedUnfilled) {
            if (rangeEndAt === input.rangeEndAt) return null
            continue
          }
          if (symbol === null || row.protectionIntentIds.length === 0) return null
          fills.push({
            ...row,
            symbol,
            ...(waterfillAllocatedQuantityAtoms === null ? {} : { waterfillAllocatedQuantityAtoms }),
          })
        }
        return new Set(fills.map((fill) => fill.symbol)).size === fills.length ? fills : null
      }).pipe(
        Effect.mapError((cause) =>
          operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Could not verify previous Xenon entry fills for this window',
            cause,
          }),
        ),
      ),
    readIntradayAlphaSessionState: ({ accountId, sessionDate, strategyProtocolHash }) =>
      Effect.gen(function* () {
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              phase: Schema.NullOr(Schema.String),
              selectedSymbols: Schema.Array(Schema.String),
            }),
          ),
          strictParseOptions,
        )(
          yield* sql`
            SELECT
              ${jsonbText('d.document', DecisionDocumentPaths.strategyPhase)} AS phase,
              COALESCE(${jsonbValue('d.document', DecisionDocumentPaths.strategySelectedSymbols)}, '[]'::jsonb) AS "selectedSymbols"
            FROM autonomous_cycle_shadow_decisions AS d
            JOIN autonomous_cycles AS c ON c.cycle_id = d.cycle_id
            WHERE c.account_id = ${accountId}
              AND c.execution_session_date = ${sessionDate}
              AND c.strategy_protocol_hash = ${strategyProtocolHash}
              AND ${jsonbText('d.document', DecisionDocumentPaths.strategySchemaVersion)} IN ('bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
              AND jsonb_array_length(COALESCE(${jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds)}, '[]'::jsonb)) > 0
          `,
        )
        const morningOrbTakenSymbols = [
          ...new Set(
            rows.filter((row) => row.phase === IntradayAlphaPhase.MorningOrb).flatMap((row) => row.selectedSymbols),
          ),
        ].sort()
        const middayReversionCompleted = rows.some((row) => row.phase === IntradayAlphaPhase.MiddayReversion)
        const noiseAreaTakenSymbols = [
          ...new Set(
            rows.filter((row) => row.phase === IntradayAlphaPhase.NoiseAreaTrend).flatMap((row) => row.selectedSymbols),
          ),
        ].sort()
        return { morningOrbTakenSymbols, middayReversionCompleted, noiseAreaTakenSymbols }
      }).pipe(
        Effect.mapError((cause) =>
          operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Could not read prior intraday alpha session state',
            cause,
          }),
        ),
      ),
    record: (observation: CandidateObservation, policy?: RepeatedMomentumPolicy | IntradayAlphaPolicy) =>
      Effect.gen(function* () {
        const isNativeObservation =
          observation.payload.schemaVersion === 'bayn.jev-observation.v1' ||
          isIntradayAlphaObservation(observation.payload)
        if (isNativeObservation && Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
          return yield* operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Jev observations must commit before inference',
          })
        if (isIntradayAlphaObservation(observation.payload)) {
          const reproduced = yield* Effect.fromResult(reproduceIntradayAlphaObservation(observation.payload)).pipe(
            Effect.mapError((cause) =>
              operationalError({
                component: 'database',
                operation: 'candidate-observation',
                message: 'Intraday alpha observation could not be reproduced before persistence',
                cause,
              }),
            ),
          )
          if (reproduced.contentHash !== observation.contentHash)
            return yield* operationalError({
              component: 'database',
              operation: 'candidate-observation',
              message: 'Intraday alpha observation does not reproduce its content hash',
            })
          if (
            policy === undefined ||
            policy.schemaVersion === 'bayn.repeated-momentum-policy.v1' ||
            alphaObservationVersion(policy) !== reproduced.schemaVersion
          )
            return yield* operationalError({
              component: 'database',
              operation: 'candidate-observation',
              message: 'Intraday alpha observation requires its matching policy',
            })
          const verified = yield* Effect.fromResult(decodeIntradayAlphaPolicy(policy))
          const supplied = yield* Effect.fromResult(canonicalHashV1Result(verified.sharedProtocol))
          const original = yield* Effect.fromResult(canonicalHashV1Result(reproduced.protocol))
          if (supplied !== original)
            return yield* operationalError({
              component: 'database',
              operation: 'candidate-observation',
              message: 'Intraday alpha policy differs from its source protocol',
            })
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT cycle_id FROM autonomous_cycles WHERE cycle_id = ${reproduced.cycleId} FOR UPDATE`
              const prior = yield* sql`SELECT content_hash FROM intraday_candidate_observations
              WHERE cycle_id = ${reproduced.cycleId}
                AND ${jsonbText('payload', ObservationPayloadPaths.schemaVersion)} = ${reproduced.schemaVersion}
                AND ${jsonbText('payload', ObservationPayloadPaths.portfolioPurpose)} = ${reproduced.portfolio.purpose}
                AND ${jsonbText('payload', ObservationPayloadPaths.manifestRangeEndAt)} >= ${reproduced.snapshot.manifest.rangeEndAt}
                AND content_hash <> ${reproduced.contentHash}`
              if (prior.length !== 0)
                return yield* operationalError({
                  component: 'database',
                  operation: 'candidate-observation',
                  message: 'Intraday alpha observation window already has a committed source',
                })
              yield* recordCandidateObservation(sql, observation, reproduced, verified)
            }),
          )
        }
        if (observation.payload.schemaVersion !== 'bayn.jev-observation.v1')
          return yield* recordCandidateObservation(sql, observation, undefined, JevBatchPlanVersion.V8)
        const reproduced = yield* Effect.fromResult(reproduceJevCandidateObservation(observation.payload)).pipe(
          Effect.mapError((cause) =>
            operationalError({
              component: 'database',
              operation: 'candidate-observation',
              message: 'Jev observation could not be reproduced before persistence',
              cause,
            }),
          ),
        )
        if (reproduced.contentHash !== observation.contentHash)
          return yield* operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Jev observation does not reproduce its content hash',
          })
        if (policy !== undefined && policy.schemaVersion === 'bayn.repeated-momentum-policy.v1') {
          const verified = yield* Effect.fromResult(decodeRepeatedMomentumPolicy(policy))
          const supplied = yield* Effect.fromResult(canonicalHashV1Result(verified.sharedProtocol))
          const original = yield* Effect.fromResult(canonicalHashV1Result(reproduced.protocol))
          if (supplied !== original)
            return yield* operationalError({
              component: 'database',
              operation: 'candidate-observation',
              message: 'Momentum policy differs from its source protocol',
            })
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT cycle_id FROM autonomous_cycles WHERE cycle_id = ${reproduced.cycleId} FOR UPDATE`
              const prior = yield* sql`SELECT content_hash FROM intraday_candidate_observations
              WHERE cycle_id = ${reproduced.cycleId} AND ${jsonbText('payload', ObservationPayloadPaths.schemaVersion)} = 'bayn.jev-observation.v1'
                AND ${jsonbText('payload', ObservationPayloadPaths.portfolioPurpose)} = ${reproduced.portfolio.purpose}
                AND ${jsonbText('payload', ObservationPayloadPaths.manifestRangeEndAt)} >= ${reproduced.snapshot.manifest.rangeEndAt}
                AND content_hash <> ${reproduced.contentHash}`
              if (prior.length !== 0)
                return yield* operationalError({
                  component: 'database',
                  operation: 'candidate-observation',
                  message: 'Momentum observation window already has a committed source',
                })
              yield* recordReproducedJevObservation(sql, reproduced, verified)
            }),
          )
        }
        return yield* recordReproducedJevObservation(sql, reproduced, JevBatchPlanVersion.V8)
      }).pipe(
        Effect.mapError((cause) =>
          operationalError({
            component: 'database',
            operation: 'candidate-observation',
            message: 'Observation policy could not be durably bound',
            cause,
          }),
        ),
      ),
  } satisfies CandidateObservationStore['Service']
})

export const CandidateObservationStoreLive = Layer.effect(CandidateObservationStore, makeCandidateObservationStore)
