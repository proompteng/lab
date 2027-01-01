import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'
import type { Fragment } from 'effect/sql/Statement'
import { pendingPostedCashFeeCount } from '../accounting/broker-fees'
import { FeeDataJsonbPaths, jsonbTimestamptz } from './jsonb-paths'
import type { FeeActivity } from '../broker/alpaca/model'
import { PositiveMicrosSchema, StrictNonEmptyStringSchema, strictParseOptions } from '../schemas'
import type { BrokerSnapshot } from './reconciliation/types'

export enum FeePostingKind {
  Accrual = 'ACCRUAL',
  Activity = 'ACTIVITY',
}

export const readAcknowledgedFeePostings = (sql: PgClient.PgClient, accountId: string, kind: FeePostingKind) =>
  sql`SELECT source_id FROM broker_fee_posting_acknowledgements
    WHERE account_id=${accountId} AND source_kind=${kind}`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ source_id: StrictNonEmptyStringSchema })),
        strictParseOptions,
      ),
    ),
    Effect.map((rows) => new Set(rows.map((row) => row.source_id))),
  )

export const acknowledgeFeePosting = (
  sql: PgClient.PgClient,
  accountId: string,
  kind: FeePostingKind,
  sourceId: string,
  planHash: string,
) => sql`INSERT INTO broker_fee_posting_acknowledgements(account_id,source_kind,source_id,ledger_plan_hash)
  VALUES(${accountId},${kind},${sourceId},${planHash})`

export const feeActivitiesCovered = (sql: PgClient.PgClient, accountId: string, through: Fragment) =>
  sql`NOT EXISTS (SELECT 1 FROM broker_fee_accounting f WHERE f.account_id = ${accountId}
    AND (f.posted_at IS NULL OR f.first_observed_at > ${through}))`

// The first REST observation is immutable. A re-read or a later posting acknowledgement cannot revive a
// fee covered by the latest completed reconciliation. Never search past a discrepancy for an older exact cut.
const unreconciledFeePostings = (sql: PgClient.PgClient, accountId: string, includePreviousCash: boolean) => sql`
  WITH previous AS (
    SELECT account_id, account_event_id, status, reconciled_at FROM reconciliations
    WHERE account_id = ${accountId}
    ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1
  )
  SELECT f.activity_id, f.first_observed_at,
    ${includePreviousCash ? sql`a.cash_micros AS previous_cash_micros,` : sql``}
    f.net_amount_micros < 0 AND NOT (f.data ? 'cryptoCashFee' OR f.data ? 'coinDebit') AS cash_debit,
    (f.posted_at IS NOT NULL AND ack.source_id IS NOT NULL
      AND f.first_observed_at = ${jsonbTimestamptz('f.read_evidence', FeeDataJsonbPaths.observedAt)}
      AND NOT EXISTS (SELECT 1 FROM broker_fee_accrual_matches m
        WHERE m.account_id = f.account_id AND m.activity_id = f.activity_id)) AS confirmed
  FROM previous r
  ${includePreviousCash ? sql`JOIN account_snapshots a ON a.account_id = r.account_id AND a.event_id = r.account_event_id` : sql``}
  JOIN broker_fee_accounting f ON f.account_id = r.account_id AND f.first_observed_at > r.reconciled_at
  LEFT JOIN broker_fee_posting_acknowledgements ack ON ack.account_id = f.account_id
    AND ack.source_kind = 'ACTIVITY' AND ack.source_id = f.activity_id AND ack.ledger_plan_hash = f.ledger_plan_hash
  WHERE r.status = 'EXACT' AND r.account_event_id IS NOT NULL
`

export const unreconciledCashFeeCount = (sql: PgClient.PgClient, accountId: string) => sql`(
  SELECT CASE WHEN bool_and(confirmed AND cash_debit) THEN count(*)::integer ELSE 0 END
  FROM (${unreconciledFeePostings(sql, accountId, false)}) fees
)`

const decodeUnreconciledPostings = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ activityId: StrictNonEmptyStringSchema, confirmed: Schema.Boolean })),
  strictParseOptions,
)

export const readPendingPostedCashFeeCount = (
  sql: PgClient.PgClient,
  { account, reconciledAt }: Pick<BrokerSnapshot, 'account' | 'reconciledAt'>,
  fees: readonly FeeActivity[],
  cashDifferenceMicros: string,
) =>
  sql`
    SELECT activity_id AS "activityId", confirmed AND first_observed_at <= ${reconciledAt}::timestamptz AS confirmed
    FROM (${unreconciledFeePostings(sql, account.accountId, true)}) postings
    WHERE previous_cash_micros = ${account.cashMicros}::numeric
  `.pipe(
    Effect.flatMap(decodeUnreconciledPostings),
    Effect.map((postings) => pendingPostedCashFeeCount(fees, postings, cashDifferenceMicros)),
  )

// A prior session's fee may post after today's anchor. Accept only the complete,
// confirmed set seen since New York midnight, never a subset matching a desired balance.
export const postedOpeningCashFees = (sql: PgClient.PgClient, accountId: string, observedAt: string) =>
  sql`
    SELECT CASE WHEN bool_and((
        f.fee_date < (cut.at AT TIME ZONE 'America/New_York')::date
        AND f.net_amount_micros < 0
        AND NOT (f.data ? 'cryptoCashFee' OR f.data ? 'coinDebit')
        AND f.first_observed_at = ${jsonbTimestamptz('f.read_evidence', FeeDataJsonbPaths.observedAt)}
        AND f.posted_at BETWEEN f.first_observed_at AND cut.at
        AND ack.acknowledged_at BETWEEN f.posted_at AND cut.at
        AND NOT EXISTS (SELECT 1 FROM broker_fee_accrual_matches m
          WHERE m.account_id=f.account_id AND m.activity_id=f.activity_id)
      ) IS TRUE) THEN (-sum(f.net_amount_micros))::text END AS debit
    FROM broker_fee_accounting f
    CROSS JOIN (SELECT ${observedAt}::timestamptz AS at) cut
    LEFT JOIN broker_fee_posting_acknowledgements ack ON ack.account_id=f.account_id
      AND ack.source_kind='ACTIVITY' AND ack.source_id=f.activity_id AND ack.ledger_plan_hash=f.ledger_plan_hash
    WHERE f.account_id=${accountId}
      AND f.first_observed_at >= (date_trunc('day',cut.at AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York')
      AND f.first_observed_at <= cut.at
  `.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ debit: Schema.NullOr(PositiveMicrosSchema) })]),
        strictParseOptions,
      ),
    ),
    Effect.map(([row]) => row.debit),
  )
