import { types } from 'node:util'

import { Effect, Result } from 'effect'

import { stableU128, stableU64 } from './hash'
import { InferenceCostError, inferenceStageKey } from './inference-costs'
import {
  buildInferenceExpensePlan,
  inferenceExpenseBatchSize,
  inferenceExpenseLedger,
  inferenceExpenseScope,
  type InferenceExpensePlan,
  type InferenceExpenseQuote,
  type InferenceExpenseRecord,
  type InferenceExpenseSnapshot,
} from './inference-expense'
import { createAndVerifyAccounts, createAndVerifyTransfers } from './ledger'
import { verifyExactAccounts, verifyExactTransfers } from './ledger-plan/verification'
import { readLedgerRecords } from './ledger/account-read'
import {
  LEDGER_BATCH_MAX,
  LedgerAccountFilterFlag,
  type LedgerAccountFilter,
  type LedgerTransferRecord,
} from './ledger-plan/model'
import type { TigerBeetleRequestClient } from './tigerbeetle-client'

export const postInferenceExpenses = (client: TigerBeetleRequestClient, plan: InferenceExpensePlan) =>
  Effect.gen(function* () {
    if (plan.accounts.length > 0) yield* createAndVerifyAccounts(client, plan.accounts)
    if (plan.transfers.length > 0) {
      yield* createAndVerifyTransfers(client, plan.transfers)
      const actual = yield* client.request('verify-inference-expense-transfers', (active) =>
        active.lookupTransfers(plan.transfers.map((transfer) => transfer.id)),
      )
      yield* Effect.fromResult(
        verifyExactTransfers('verify-posted-plan', 'inference expense transfer', actual, plan.transfers),
      )
    }
    if (plan.accounts.length > 0) {
      const actual = yield* client.request('verify-inference-expense-accounts', (active) =>
        active.lookupAccounts(plan.accounts.map((account) => account.id)),
      )
      yield* Effect.fromResult(
        verifyExactAccounts('verify-posted-plan', 'inference expense account', actual, plan.accounts),
      )
    }
  })

const emptyExpensePlan: InferenceExpensePlan = { accounts: [], transfers: [] }

type PlainObjectSnapshot = {
  readonly kind: 'object'
  readonly entries: readonly (readonly [string, PlainSnapshot])[]
}
type PlainArraySnapshot = {
  readonly kind: 'array'
  readonly items: readonly PlainSnapshot[]
}
type PlainSnapshot = null | string | boolean | number | PlainObjectSnapshot | PlainArraySnapshot

const UNCLONEABLE = Symbol('uncloneable')

const snapshotPlainData = (value: unknown): PlainSnapshot | typeof UNCLONEABLE => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (typeof value !== 'object' || types.isProxy(value)) return UNCLONEABLE
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return UNCLONEABLE
    if (Object.getOwnPropertySymbols(value).length !== 0) return UNCLONEABLE
    const length = value.length
    if (Object.getOwnPropertyNames(value).length !== length + 1) return UNCLONEABLE
    const items: PlainSnapshot[] = []
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index)
      if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return UNCLONEABLE
      const item = snapshotPlainData(descriptor.value)
      if (item === UNCLONEABLE) return UNCLONEABLE
      items.push(item)
    }
    return { kind: 'array', items }
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return UNCLONEABLE
  if (Object.getOwnPropertySymbols(value).length !== 0) return UNCLONEABLE
  const keys = Object.getOwnPropertyNames(value)
  const entries: (readonly [string, PlainSnapshot])[] = []
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return UNCLONEABLE
    const entryValue = snapshotPlainData(descriptor.value)
    if (entryValue === UNCLONEABLE) return UNCLONEABLE
    entries.push([key, entryValue])
  }
  return { kind: 'object', entries }
}

const snapshotPlainQuotes = (quotes: readonly InferenceExpenseQuote[]): readonly PlainSnapshot[] | null => {
  const snapshots: PlainSnapshot[] = []
  for (let index = 0; index < quotes.length; index += 1) {
    const captured = snapshotPlainData(quotes[index])
    if (captured === UNCLONEABLE) return null
    snapshots.push(captured)
  }
  return snapshots
}

const matchesPlainSnapshot = (actual: unknown, expected: PlainSnapshot): boolean => {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected)
  if (actual === null || typeof actual !== 'object' || types.isProxy(actual)) return false
  if (expected.kind === 'array') {
    if (!Array.isArray(actual)) return false
    if (Object.getPrototypeOf(actual) !== Array.prototype) return false
    if (Object.getOwnPropertySymbols(actual).length !== 0) return false
    const length = expected.items.length
    if (actual.length !== length || Object.getOwnPropertyNames(actual).length !== length + 1) return false
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(actual, index)
      if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
      if (!matchesPlainSnapshot(descriptor.value, expected.items[index]!)) return false
    }
    return true
  }
  if (Array.isArray(actual)) return false
  if (Object.getPrototypeOf(actual) !== Object.prototype) return false
  if (Object.getOwnPropertySymbols(actual).length !== 0) return false
  if (Object.getOwnPropertyNames(actual).length !== expected.entries.length) return false
  for (let index = 0; index < expected.entries.length; index += 1) {
    const entry = expected.entries[index]!
    const descriptor = Object.getOwnPropertyDescriptor(actual, entry[0])
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) return false
    if (!matchesPlainSnapshot(descriptor.value, entry[1])) return false
  }
  return true
}

const matchesCapturedQuotes = (
  current: readonly InferenceExpenseQuote[],
  captured: readonly PlainSnapshot[] | null,
): boolean => {
  if (captured === null || current.length !== captured.length) return false
  for (let index = 0; index < captured.length; index += 1) {
    if (!matchesPlainSnapshot(current[index], captured[index]!)) return false
  }
  return true
}

const buildExpensePlanPair = (
  quotes: readonly InferenceExpenseQuote[],
  verifiedQuotes: readonly InferenceExpenseQuote[],
): Result.Result<
  { readonly full: InferenceExpensePlan; readonly verified: InferenceExpensePlan },
  InferenceCostError
> =>
  Result.gen(function* () {
    const full = yield* buildInferenceExpensePlan(quotes)
    const verified =
      verifiedQuotes.length === quotes.length
        ? full
        : verifiedQuotes.length === 0
          ? emptyExpensePlan
          : yield* buildInferenceExpensePlan(verifiedQuotes)
    return { full, verified }
  })

/** Verify a complete native ledger prefix, then attribute only the captured source quotes. */
export const readInferenceExpenseLedger = <E, R>(
  client: TigerBeetleRequestClient,
  snapshot: InferenceExpenseSnapshot,
  readCurrentQuotes: Effect.Effect<readonly InferenceExpenseRecord[], E, R>,
) =>
  Effect.gen(function* () {
    const { accountBindingHash, sessionDate, asOf } = snapshot.evidence
    const sourceQuotes: InferenceExpenseQuote[] = []
    const sourceVerifiedFlags: boolean[] = []
    const sourceVerifiedQuotes: InferenceExpenseQuote[] = []
    for (const row of snapshot.quotes) {
      const { quote, verifiedAt } = row
      if (quote.accountBindingHash !== accountBindingHash || quote.sessionDate !== sessionDate)
        return yield* new InferenceCostError({ message: 'Inference expense read mixes account or session scopes' })
      const isVerified = verifiedAt !== null
      sourceQuotes.push(quote)
      sourceVerifiedFlags.push(isVerified)
      if (isVerified) sourceVerifiedQuotes.push(quote)
    }
    const { full: sourcePlan, verified: sourceAcknowledged } = yield* Effect.fromResult(
      buildExpensePlanPair(sourceQuotes, sourceVerifiedQuotes),
    )
    const sourceQuoteHashes: string[] = []
    const quotedStages = new Set<string>()
    const claimedRequestIds = new Set<string>()
    const pricedStages = new Set<string>()
    for (const quote of sourceQuotes) {
      sourceQuoteHashes.push(quote.quoteHash)
      const key = inferenceStageKey(quote.line)
      quotedStages.add(key)
      claimedRequestIds.add(quote.line.requestId)
      if (quote.line.estimatedCostPicoUsd !== null) pricedStages.add(key)
    }
    const capturedSourceQuotes = snapshotPlainQuotes(sourceQuotes)
    const scope = inferenceExpenseScope(accountBindingHash, sessionDate)
    const base = {
      user_data_128: 0n,
      user_data_64: stableU64(scope),
      user_data_32: 0,
      ledger: inferenceExpenseLedger,
      code: 0,
      timestamp_min: 0n,
      timestamp_max: 0n,
      limit: LEDGER_BATCH_MAX,
      flags: 0,
    }
    const accountQuery = { ...base, user_data_128: stableU128(scope), limit: 3 }
    const initialAccounts = yield* client.request('read-inference-expense-session-accounts', (active) =>
      active.queryAccounts(accountQuery),
    )
    const accountFilter = (id: bigint, timestampMax: bigint): LedgerAccountFilter => ({
      account_id: id,
      user_data_128: 0n,
      user_data_64: 0n,
      user_data_32: 0,
      code: 0,
      timestamp_min: 0n,
      timestamp_max: timestampMax,
      limit: 1,
      flags: LedgerAccountFilterFlag.Debits | LedgerAccountFilterFlag.Credits | LedgerAccountFilterFlag.Reversed,
    })
    const lastTransfer = (id: bigint) =>
      client
        .request('read-inference-expense-account-head', (active) => active.getAccountTransfers(accountFilter(id, 0n)))
        .pipe(
          Effect.flatMap((rows) =>
            rows.length > 1 || rows.some((row) => row.timestamp === 0n)
              ? Effect.fail(new InferenceCostError({ message: 'Inference expense account head is invalid' }))
              : Effect.succeed(rows[0]),
          ),
        )
    let timestampMax = 1n
    for (const account of initialAccounts) {
      if (account.timestamp === 0n)
        return yield* new InferenceCostError({ message: 'Inference expense account timestamp is invalid' })
      if (account.timestamp > timestampMax) timestampMax = account.timestamp
      const head = yield* lastTransfer(account.id)
      if (head !== undefined && head.timestamp > timestampMax) timestampMax = head.timestamp
    }
    // Quotes commit before posting. A later read can identify every owner at the pinned native cut.
    const current = yield* readCurrentQuotes
    const currentQuotes: InferenceExpenseQuote[] = []
    const currentVerifiedQuotes: InferenceExpenseQuote[] = []
    const currentHashes = new Set<string>()
    let sameVerifiedFlags = current.length === sourceVerifiedFlags.length
    for (let index = 0; index < current.length; index += 1) {
      const { quote, verifiedAt } = current[index]!
      if (quote.accountBindingHash !== accountBindingHash || quote.sessionDate !== sessionDate)
        return yield* new InferenceCostError({ message: 'Inference expense owners mix account or session scopes' })
      const isVerified = verifiedAt !== null
      currentQuotes.push(quote)
      currentHashes.add(quote.quoteHash)
      if (isVerified) currentVerifiedQuotes.push(quote)
      if (sameVerifiedFlags && isVerified !== sourceVerifiedFlags[index]) sameVerifiedFlags = false
    }
    if (sourceQuoteHashes.some((hash) => !currentHashes.has(hash)))
      return yield* new InferenceCostError({ message: 'Captured inference expense quote is no longer present' })
    const { full: plan, verified: acknowledged } = matchesCapturedQuotes(currentQuotes, capturedSourceQuotes)
      ? {
          full: sourcePlan,
          verified:
            currentVerifiedQuotes.length === currentQuotes.length
              ? sourcePlan
              : currentVerifiedQuotes.length === 0
                ? emptyExpensePlan
                : sameVerifiedFlags
                  ? sourceAcknowledged
                  : yield* Effect.fromResult(buildInferenceExpensePlan(currentVerifiedQuotes)),
        }
      : yield* Effect.fromResult(buildExpensePlanPair(currentQuotes, currentVerifiedQuotes))
    const transfers = yield* readLedgerRecords(
      { ...base, timestamp_max: timestampMax },
      plan.transfers.length,
      (filter) => client.request('read-inference-expense-session-transfers', (active) => active.queryTransfers(filter)),
    )
    const lookedUpTransfers: LedgerTransferRecord[] = []
    for (let offset = 0; offset < plan.transfers.length; offset += inferenceExpenseBatchSize) {
      const batch = plan.transfers.slice(offset, offset + inferenceExpenseBatchSize)
      const actual = yield* client.request('read-inference-expense-owner-transfers', (active) =>
        active.lookupTransfers(batch.map((row) => row.id)),
      )
      lookedUpTransfers.push(...actual)
    }
    const lookedUpIds = new Set(lookedUpTransfers.map((row) => row.id))
    yield* Effect.fromResult(
      verifyExactTransfers(
        'verify-account',
        'inference expense owner transfer',
        lookedUpTransfers,
        plan.transfers.filter((row) => lookedUpIds.has(row.id)),
      ),
    )
    const acknowledgedIds = new Set(acknowledged.transfers.map((row) => row.id))
    yield* Effect.fromResult(
      verifyExactTransfers(
        'verify-account',
        'acknowledged inference expense transfer',
        lookedUpTransfers.filter((row) => acknowledgedIds.has(row.id)),
        acknowledged.transfers,
      ),
    )
    if (lookedUpTransfers.some((row) => row.timestamp === 0n))
      return yield* new InferenceCostError({ message: 'Inference expense transfer timestamp is invalid' })
    yield* Effect.fromResult(
      verifyExactTransfers(
        'verify-account',
        'inference expense session transfer',
        transfers,
        lookedUpTransfers.filter((row) => row.timestamp <= timestampMax),
      ),
    )
    const lookupAccounts = yield* client.request('read-inference-expense-owner-accounts', (active) =>
      active.lookupAccounts(plan.accounts.map((row) => row.id)),
    )
    const lookupAccountIds = new Set(lookupAccounts.map((row) => row.id))
    yield* Effect.fromResult(
      verifyExactAccounts(
        'verify-account',
        'inference expense owner account',
        lookupAccounts,
        plan.accounts.filter((row) => lookupAccountIds.has(row.id)),
      ),
    )
    const acknowledgedAccountIds = new Set(acknowledged.accounts.map((row) => row.id))
    yield* Effect.fromResult(
      verifyExactAccounts(
        'verify-account',
        'acknowledged inference expense account',
        lookupAccounts.filter((row) => acknowledgedAccountIds.has(row.id)),
        acknowledged.accounts,
      ),
    )
    if (lookupAccounts.some((row) => row.timestamp === 0n))
      return yield* new InferenceCostError({ message: 'Inference expense account timestamp is invalid' })
    const accounts = yield* client.request('read-inference-expense-cut-accounts', (active) =>
      active.queryAccounts({ ...accountQuery, timestamp_max: timestampMax }),
    )
    const expectedAccountIds = new Set(
      lookupAccounts.filter((row) => row.timestamp <= timestampMax).map((row) => row.id),
    )
    yield* Effect.fromResult(
      verifyExactAccounts(
        'verify-account',
        'inference expense session account',
        accounts,
        plan.accounts.filter((row) => expectedAccountIds.has(row.id)),
      ),
    )
    for (const account of accounts) {
      let debit = 0n
      let credit = 0n
      let latest = 0n
      for (const transfer of transfers) {
        if (transfer.debit_account_id === account.id) {
          debit += transfer.amount
          latest = transfer.timestamp
        }
        if (transfer.credit_account_id === account.id) {
          credit += transfer.amount
          latest = transfer.timestamp
        }
      }
      const balances = yield* client.request('read-inference-expense-cut-balances', (active) =>
        active.getAccountBalances(accountFilter(account.id, timestampMax)),
      )
      const balance = balances[0]
      if (
        balances.length > 1 ||
        (latest === 0n ? balances.length !== 0 : balance === undefined || balance.timestamp !== latest) ||
        (balance !== undefined &&
          (balance.debits_pending !== 0n ||
            balance.credits_pending !== 0n ||
            balance.debits_posted !== debit ||
            balance.credits_posted !== credit))
      )
        return yield* new InferenceCostError({
          message: 'Inference expense session balances differ from its exact transfer cut',
        })
      const currentAccount = lookupAccounts.find((row) => row.id === account.id)
      const head = yield* lastTransfer(account.id)
      if (
        currentAccount !== undefined &&
        (head === undefined || head.timestamp <= timestampMax) &&
        (currentAccount.debits_pending !== 0n ||
          currentAccount.credits_pending !== 0n ||
          currentAccount.debits_posted !== debit ||
          currentAccount.credits_posted !== credit)
      )
        return yield* new InferenceCostError({
          message: 'Inference expense current balances differ from the unchanged cut',
        })
    }
    const byId = new Map(transfers.map((row) => [row.id, row]))
    const sourceAcknowledgedIds = new Set(sourceAcknowledged.transfers.map((row) => row.id))
    const sourceAcknowledgedAccountIds = new Set(sourceAcknowledged.accounts.map((row) => row.id))
    yield* Effect.fromResult(
      verifyExactAccounts(
        'verify-account',
        'captured acknowledged inference expense account',
        accounts.filter((row) => sourceAcknowledgedAccountIds.has(row.id)),
        sourceAcknowledged.accounts,
      ),
    )
    yield* Effect.fromResult(
      verifyExactTransfers(
        'verify-account',
        'captured acknowledged inference expense transfer',
        transfers.filter((row) => sourceAcknowledgedIds.has(row.id)),
        sourceAcknowledged.transfers,
      ),
    )
    const sourceTransfers = sourcePlan.transfers.flatMap((row) => {
      const actual = byId.get(row.id)
      return actual === undefined ? [] : [actual]
    })
    return {
      schemaVersion: 'bayn.inference-expense-ledger-report.v2' as const,
      accountBindingHash,
      sessionDate,
      sourceAsOf: asOf,
      ledgerTimestampMax: timestampMax.toString(),
      verifiedSessionTransferCount: transfers.length,
      ledger: inferenceExpenseLedger,
      unit: 'USD_PICO' as const,
      invoiceReconciled: false as const,
      exactLedgerPrefix: true as const,
      quotedRequestCount: quotedStages.size,
      claimedRequestCount: claimedRequestIds.size,
      pricedRequestCount: pricedStages.size,
      gapRequestCount: quotedStages.size - pricedStages.size,
      transferCount: sourceTransfers.length,
      knownEstimatedCostPicoUsd: sourceTransfers.reduce((total, transfer) => total + transfer.amount, 0n).toString(),
    }
  })
