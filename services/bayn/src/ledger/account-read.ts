import { Effect } from 'effect'

import type { OperationalError } from '../errors'
import {
  LEDGER_BATCH_MAX,
  ledgerValidationError,
  type LedgerPlan,
  type LedgerQueryFilter,
  type LedgerValidationError,
} from '../ledger-plan'
import type { TigerBeetleRequestClient } from '../tigerbeetle-client'
import { accountReconciliationQueriesForCounts } from './decisions'

const MAX_TIMESTAMP = (1n << 64n) - 1n
const MAX_VALID_TIMESTAMP = MAX_TIMESTAMP - 1n

export const readLedgerRecords = <A extends { readonly timestamp: bigint }>(
  query: LedgerQueryFilter,
  expectedCount: number,
  readPage: (filter: LedgerQueryFilter) => Effect.Effect<readonly A[], OperationalError>,
): Effect.Effect<readonly A[], OperationalError | LedgerValidationError> =>
  Effect.gen(function* () {
    const pages: (readonly A[])[] = []
    let totalCount = 0
    let timestamp = query.timestamp_min > 0n ? query.timestamp_min - 1n : 0n
    let shortPageSeen = false
    while (totalCount <= expectedCount) {
      const limit = Math.min(LEDGER_BATCH_MAX, expectedCount + 1 - totalCount)
      const page = yield* readPage({ ...query, timestamp_min: timestamp + 1n, limit })
      if (page.length > limit) {
        return yield* ledgerValidationError({
          operation: 'verify-account',
          reason: 'invalid-query-page',
          message: 'TigerBeetle account query exceeded its requested page size',
          material: { limit, actualCount: page.length },
        })
      }
      for (let index = 0; index < page.length; index += 1) {
        const record = page[index]!
        if (record.timestamp <= timestamp || record.timestamp >= MAX_TIMESTAMP) {
          return yield* ledgerValidationError({
            operation: 'verify-account',
            reason: 'invalid-query-page',
            message: 'TigerBeetle account query did not return strictly increasing timestamps',
            material: { previousTimestamp: timestamp, actualTimestamp: record.timestamp },
          })
        }
        if (query.timestamp_max !== 0n && record.timestamp > query.timestamp_max) {
          return yield* ledgerValidationError({
            operation: 'verify-account',
            reason: 'invalid-query-page',
            message: 'TigerBeetle account query returned a record after its pinned timestamp',
            material: { maximumTimestamp: query.timestamp_max, actualTimestamp: record.timestamp },
          })
        }
        timestamp = record.timestamp
      }
      if (page.length > 0) {
        pages.push(page)
        totalCount += page.length
      }
      if (
        page.length === 0 ||
        timestamp === MAX_VALID_TIMESTAMP ||
        (query.timestamp_max !== 0n && timestamp >= query.timestamp_max)
      ) {
        break
      }
      // Within TigerBeetle's reply bound the unfilled +1 slot is the extra-record probe.
      // Keep paging on a full batch, an unexpectedly short prefix or a pinned expense cut.
      if (page.length < limit) {
        if (!shortPageSeen && totalCount === expectedCount && query.timestamp_max === 0n) break
        shortPageSeen = true
      }
    }
    if (pages.length === 0) return []
    if (pages.length === 1) return pages[0]!
    const records = Array.from<A>({ length: totalCount })
    let cursor = 0
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const page = pages[pageIndex]!
      for (let recordIndex = 0; recordIndex < page.length; recordIndex += 1) {
        records[cursor] = page[recordIndex]!
        cursor += 1
      }
    }
    return records
  })

export const readAccountLedgerCounts = (
  client: TigerBeetleRequestClient,
  runKey: bigint,
  runTag: bigint,
  accountCount: number,
  transferCount: number,
  ledger: number,
) => {
  const queries = accountReconciliationQueriesForCounts(runKey, runTag, accountCount, transferCount, ledger)
  return Effect.all(
    {
      accounts: readLedgerRecords(queries.accounts, accountCount, (filter) =>
        client.request('verify-account-accounts', (active) => active.queryAccounts(filter)),
      ),
      transfers: readLedgerRecords(queries.transfers, transferCount, (filter) =>
        client.request('verify-account-transfers', (active) => active.queryTransfers(filter)),
      ),
    },
    { concurrency: 2 },
  )
}

export const readAccountLedgerSince = (
  client: TigerBeetleRequestClient,
  runKey: bigint,
  runTag: bigint,
  accountCount: number,
  anchorTimestamp: bigint,
  deltaTransferCount: number,
  ledger: number,
) => {
  const expectedTailCount = deltaTransferCount + 1
  const queries = accountReconciliationQueriesForCounts(runKey, runTag, accountCount, expectedTailCount, ledger)
  return Effect.all(
    {
      accounts: readLedgerRecords(queries.accounts, accountCount, (filter) =>
        client.request('verify-account-accounts', (active) => active.queryAccounts(filter)),
      ),
      transfers: readLedgerRecords(
        { ...queries.transfers, timestamp_min: anchorTimestamp },
        expectedTailCount,
        (filter) => client.request('verify-account-transfers', (active) => active.queryTransfers(filter)),
      ),
    },
    { concurrency: 2 },
  )
}

export const readAccountLedger = (client: TigerBeetleRequestClient, plan: LedgerPlan, ledger: number) =>
  readAccountLedgerCounts(client, plan.runKey, plan.runTag, plan.accounts.length, plan.transfers.length, ledger)
