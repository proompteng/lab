import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import { operationalError } from '../errors'
import { decodeBe30Command, type Be30Command } from '../execution/be30'
import { OrderStatus } from '../execution/contracts'

type OrderIdentity = {
  readonly status: string
  readonly intentId?: string
  readonly accountId: string
  readonly observedAt: string
}

/** Retain the immutable amendment only on the superseded stop. Historical receipt shapes stay unchanged. */
export const attachBe30Receipts = <A extends object>(
  sql: PgClient.PgClient,
  rows: readonly A[],
  orderOf: (row: A) => OrderIdentity,
) =>
  Effect.gen(function* () {
    const replaced = rows.filter((row) => orderOf(row).status === OrderStatus.Replaced)
    const unamended: readonly (A & { readonly be30?: Be30Command })[] = rows
    if (replaced.length === 0) return unamended
    const ids = [...new Set(replaced.flatMap((row) => orderOf(row).intentId ?? []))]
    const commands = yield* sql<{ intent_id: string; command_hash: string; command: unknown; admitted_at: Date }>`
    SELECT intent_id,command_hash,command,admitted_at FROM jev_be30_commands
    WHERE intent_id=ANY(${ids}::text[])`
    const index = new Map(commands.map((c) => [c.intent_id, c]))
    return yield* Effect.forEach(unamended, (row) =>
      Effect.gen(function* () {
        const order = orderOf(row)
        if (order.status !== OrderStatus.Replaced) return row
        const stored = order.intentId === undefined ? undefined : index.get(order.intentId)
        const command =
          stored === undefined
            ? undefined
            : yield* Effect.fromResult(decodeBe30Command(stored.command, stored.command_hash))
        if (
          command === undefined ||
          stored === undefined ||
          command.intentId !== order.intentId ||
          command.accountId !== order.accountId ||
          stored.admitted_at.toISOString() > order.observedAt
        )
          return yield* operationalError({
            component: 'database',
            operation: 'be30-receipts',
            message: 'Replaced stop lacks its admitted BE30 command',
          })
        return { ...row, be30: command }
      }),
    )
  })
