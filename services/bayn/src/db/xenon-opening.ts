import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import { xenonOpeningStartAt } from '../jev/exit'
import type { JevManagedPortfolio } from '../jev/portfolio'
import type { ReconciledBrokerState } from '../reconciliation/broker-model'

type OpeningInventory = Pick<JevManagedPortfolio, 'entryFills' | 'exitPolicy'> & {
  readonly brokerState: ReconciledBrokerState
}

// An empty sibling position can also mean a completed pair whose partner already stopped out.
// Reproduce the reconciliation cut on replay. At cancellation, include every newly recorded fill.
export const onlyOpeningEntryFills = (sql: PgClient.PgClient, inventory: OpeningInventory, asOf?: string) => {
  const { brokerState, entryFills, exitPolicy } = inventory
  const [plan] = Object.values(exitPolicy.plans)
  if (plan === undefined || Object.keys(exitPolicy.plans).length !== 1 || entryFills.length === 0) return undefined
  const startAt = xenonOpeningStartAt(plan, brokerState.reconciliation.reconciledAt)
  if (
    startAt === undefined ||
    brokerState.positions.some((p) => p.symbol !== plan.levels.symbol && BigInt(p.quantityAtoms) !== 0n)
  )
    return undefined
  return sql`NOT EXISTS (
    SELECT 1 FROM fills f JOIN broker_events e ON e.event_id = f.event_id
    WHERE f.account_id = ${brokerState.account.accountId}
      AND e.occurred_at >= ${startAt}::timestamptz
      AND f.fill_id <> ALL(${entryFills.map((fill) => fill.fillId)}::text[])
      ${asOf === undefined ? sql`` : sql`AND e.observed_at <= ${asOf}::timestamptz`}
  )`
}

export const readOnlyOpeningEntry = (sql: PgClient.PgClient, inventory: OpeningInventory) =>
  Effect.gen(function* () {
    const predicate = onlyOpeningEntryFills(sql, inventory, inventory.brokerState.reconciliation.reconciledAt)
    if (predicate === undefined) return false
    const [row] = yield* sql<{ readonly matched: boolean }>`SELECT ${predicate} AS matched`
    return row?.matched === true
  })
