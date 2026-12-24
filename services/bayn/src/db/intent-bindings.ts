import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { decodeBe30Command, type Be30Command } from '../execution/be30'
import { NativeProtectionSchema, type NativeProtection } from '../execution/contracts'
import { Sha256Schema as Sha256, StrictNonEmptyStringSchema as NonEmptyString, strictParseOptions } from '../schemas'
import { createBoundedLruMap, MAX_ACCOUNT_CACHE_ENTRIES, type BoundedLruMap } from '../reconciliation/cache'
import { readIntentsFingerprint } from './reconciliation/fingerprints'

export interface IntentBinding {
  readonly intentId: string
  readonly clientOrderId: string
  readonly symbol?: string
  readonly quantityAtoms?: string
  readonly protection?: NativeProtection
  readonly be30?: Be30Command
}

const IntentBindingRow = Schema.Struct({
  intent_id: Sha256,
  client_order_id: NonEmptyString,
  symbol: Schema.String,
  quantity_atoms: Schema.String,
  protection: Schema.NullOr(NativeProtectionSchema),
  command: Schema.NullOr(Schema.Json),
  command_hash: Schema.NullOr(Sha256),
})

const decodeBindings = Schema.decodeUnknownEffect(Schema.Array(IntentBindingRow), strictParseOptions)

interface CachedIntentBindings {
  readonly fp: string
  readonly bindings: readonly IntentBinding[]
}

const intentBindingsCache = new WeakMap<PgClient.PgClient, BoundedLruMap<string, CachedIntentBindings>>()

const clientBindingsCache = (sql: PgClient.PgClient): BoundedLruMap<string, CachedIntentBindings> => {
  let cache = intentBindingsCache.get(sql)
  if (cache === undefined) {
    cache = createBoundedLruMap<string, CachedIntentBindings>(MAX_ACCOUNT_CACHE_ENTRIES)
    intentBindingsCache.set(sql, cache)
  }
  return cache
}

const cloneBinding = (binding: IntentBinding): IntentBinding => ({
  intentId: binding.intentId,
  clientOrderId: binding.clientOrderId,
  ...(binding.be30 === undefined ? {} : { be30: structuredClone(binding.be30) }),
  ...(binding.symbol === undefined ? {} : { symbol: binding.symbol }),
  ...(binding.quantityAtoms === undefined ? {} : { quantityAtoms: binding.quantityAtoms }),
  ...(binding.protection === undefined ? {} : { protection: { ...binding.protection } }),
})

export const readIntentBindings = (sql: PgClient.PgClient, accountId: string) =>
  Effect.gen(function* () {
    const cache = clientBindingsCache(sql)
    const fp = yield* readIntentsFingerprint(sql, accountId)
    const cached = cache.get(accountId)
    if (cached !== undefined && cached.fp === fp) {
      return cached.bindings.map(cloneBinding)
    }

    const rows = yield* sql<Record<string, unknown>>`
      SELECT intent_id, client_order_id, symbol, quantity_atoms::text, protection, command, command_hash
      FROM intents LEFT JOIN jev_be30_commands USING(intent_id,account_id)
      WHERE account_id = ${accountId}
      ORDER BY client_order_id COLLATE "C"
    `.pipe(Effect.flatMap(decodeBindings))

    const bindings: readonly IntentBinding[] = yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        return {
          intentId: row.intent_id,
          clientOrderId: row.client_order_id,
          symbol: row.symbol,
          quantityAtoms: row.quantity_atoms,
          ...(row.protection === null ? {} : { protection: Object.freeze({ ...row.protection }) }),
          ...(row.command_hash === null
            ? {}
            : { be30: yield* Effect.fromResult(decodeBe30Command(row.command, row.command_hash)) }),
        }
      }),
    )
    cache.set(accountId, { fp, bindings })
    return bindings.map(cloneBinding)
  })
