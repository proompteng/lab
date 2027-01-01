import type { PgClient } from '@effect/sql-pg'

import { ClosureDocumentPaths, jsonbText, jsonbTimestamptz, jsonbValue } from './jsonb-paths'

/** Immutable entry, closure and residual-close instructions; callers apply their account and window scope. */
export const executionDecisionRows = (sql: PgClient.PgClient) => sql`
            SELECT
              cycle.cycle_id,
              decision.decision_hash,
              cycle_decision_document(decision.document) AS document,
              decision.created_at
            FROM autonomous_cycles AS cycle
            JOIN autonomous_cycle_shadow_decisions AS decision
              ON decision.cycle_id = cycle.cycle_id
              AND decision.decision_hash = cycle.decision_hash
            WHERE decision.schema_version IN ('bayn.observe-shadow-decision.v1', 'bayn.paper-cycle-decision.v1', 'bayn.observe-shadow-decision.v2', 'bayn.paper-cycle-decision.v2')
            UNION ALL
            SELECT
              cycle.cycle_id,
              ${jsonbText('closure.document', ClosureDocumentPaths.contentHash)} AS decision_hash,
              ${jsonbValue('closure.document', ClosureDocumentPaths.document)} AS document,
              ${jsonbTimestamptz('closure.document', ClosureDocumentPaths.createdAt)} AS created_at
            FROM autonomous_cycles AS cycle
            JOIN autonomous_cycle_paper_closures AS closure ON closure.cycle_id = cycle.cycle_id
            WHERE ${jsonbText('closure.document', ClosureDocumentPaths.schemaVersion)} IN ('bayn.paper-cycle-decision.v1', 'bayn.paper-cycle-decision.v2')
            UNION ALL
            SELECT
              cycle.cycle_id,
              ${jsonbText('replan.document', ClosureDocumentPaths.contentHash)} AS decision_hash,
              ${jsonbValue('replan.document', ClosureDocumentPaths.document)} AS document,
              ${jsonbTimestamptz('replan.document', ClosureDocumentPaths.createdAt)} AS created_at
            FROM autonomous_cycles AS cycle
            JOIN autonomous_cycle_paper_close_replans AS replan ON replan.cycle_id = cycle.cycle_id
            WHERE ${jsonbText('replan.document', ClosureDocumentPaths.schemaVersion)} IN ('bayn.paper-cycle-decision.v1', 'bayn.paper-cycle-decision.v2')
`
