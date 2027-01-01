import { Context, Effect, Layer, Result } from 'effect'

import type { RuntimeConfig } from './config/model'
import { OperationalError } from './errors'
import { stableU128 } from './hash'
import {
  accountMetadataMatches,
  buildLedgerPlan,
  LedgerValidationError,
  preflightTransfers,
  reconcileLedgerPlan,
  reconcileOwnedAccountIndex,
  transferMetadataMatches,
  validatePersistedRunEvidence,
  verifyExactAccounts,
  verifyExactTransfers,
  verifyLedgerPlanRecords,
  type LedgerInput,
  type LedgerAccountRecord,
  type LedgerPlan,
  type LedgerTransferRecord,
} from './ledger-plan'
import {
  assembleAccountPlanIndex,
  classifyAccountCreateBatch,
  classifyTransferCreateBatch,
  persistedRunQueries,
  runPlanQueries,
  transactionTransferQuery,
  type AccountPlanIndex,
} from './ledger/decisions'
import { readAccountLedgerCounts, readAccountLedgerSince } from './ledger/account-read'
import {
  makeTigerBeetleRequestClient,
  TigerBeetleTransportError,
  type JournalDependencies,
  type TigerBeetleRequestClient,
} from './tigerbeetle-client'
import type { ReconciliationResult } from './types'

export class JournalValidationError extends OperationalError {
  readonly validation: LedgerValidationError

  constructor(validation: LedgerValidationError) {
    super({
      component: 'journal',
      operation: validation.operation,
      message: validation.message,
      retryable: false,
      cause: validation,
    })
    this.validation = validation
  }
}

export type JournalError = OperationalError

export interface JournalService {
  readonly post: (plan: LedgerPlan) => Effect.Effect<void, JournalError>
  readonly verifyAccount: (accountId: string, plans: readonly LedgerPlan[]) => Effect.Effect<boolean, JournalError>
  readonly journalAndReconcile: (result: LedgerInput) => Effect.Effect<ReconciliationResult, JournalError>
  readonly check: Effect.Effect<void, OperationalError>
  readonly checkRun: (result: ReconciliationResult) => Effect.Effect<void, JournalError>
}

export class Journal extends Context.Service<Journal, JournalService>()('@proompteng/bayn/ledger/Journal') {}

const validationBoundary = <A>(decision: Result.Result<A, LedgerValidationError>) =>
  Effect.fromResult(decision).pipe(Effect.mapError((validation) => new JournalValidationError(validation)))

export const createAndVerifyAccounts = (
  client: TigerBeetleRequestClient,
  accounts: readonly LedgerAccountRecord[],
): Effect.Effect<void, JournalError> =>
  Effect.gen(function* () {
    const results = yield* client.request('create-accounts', (active) => active.createAccounts([...accounts]))
    const existingExpected = yield* validationBoundary(classifyAccountCreateBatch(accounts, results))
    if (existingExpected.length === 0) return

    const existing = yield* client.request('lookup-existing-accounts', (active) =>
      active.lookupAccounts(existingExpected.map((account) => account.id)),
    )
    yield* validationBoundary(
      verifyExactAccounts('verify-existing-accounts', 'existing account', existing, existingExpected),
    )
  })

export const createAndVerifyTransfers = (
  client: TigerBeetleRequestClient,
  transfers: readonly LedgerTransferRecord[],
): Effect.Effect<void, JournalError> =>
  Effect.gen(function* () {
    const existing = yield* client.request('lookup-preflight-transfers', (active) =>
      active.lookupTransfers(transfers.map((transfer) => transfer.id)),
    )
    const missing = yield* validationBoundary(preflightTransfers(transfers, existing))
    if (missing.length === 0) return

    const results = yield* client.request('create-transfers', (active) => active.createTransfers([...missing]))
    const existingExpected = yield* validationBoundary(classifyTransferCreateBatch(missing, results))
    if (existingExpected.length === 0) return

    const racedExisting = yield* client.request('lookup-existing-transfers', (active) =>
      active.lookupTransfers(existingExpected.map((transfer) => transfer.id)),
    )
    yield* validationBoundary(
      verifyExactTransfers('verify-existing-transfers', 'existing transfer', racedExisting, existingExpected),
    )
  })

const checkRun = (
  client: TigerBeetleRequestClient,
  ledger: number,
  result: ReconciliationResult,
): Effect.Effect<void, JournalError> =>
  Effect.gen(function* () {
    const queries = yield* validationBoundary(persistedRunQueries(result, ledger))
    const [accounts, transfers] = yield* Effect.all(
      [
        client.request('check-run-accounts', (active) => active.queryAccounts(queries.accounts)),
        client.request('check-run-transfers', (active) => active.queryTransfers(queries.transfers)),
      ],
      { concurrency: 2 },
    )
    yield* validationBoundary(validatePersistedRunEvidence(result, ledger, accounts, transfers))
  })

const journalAndReconcile = (
  client: TigerBeetleRequestClient,
  ledger: number,
  result: LedgerInput,
): Effect.Effect<ReconciliationResult, JournalError> =>
  Effect.gen(function* () {
    const plan = yield* validationBoundary(buildLedgerPlan(result, ledger))
    yield* createAndVerifyAccounts(client, plan.accounts)
    yield* createAndVerifyTransfers(client, plan.transfers)
    const queries = runPlanQueries(plan, ledger)
    const [accounts, transfers] = yield* Effect.all(
      [
        client.request('query-accounts', (active) => active.queryAccounts(queries.accounts)),
        client.request('query-transfers', (active) => active.queryTransfers(queries.transfers)),
      ],
      { concurrency: 2 },
    )
    yield* validationBoundary(reconcileLedgerPlan(plan, accounts, transfers))
    return { runId: plan.runId, accountCount: accounts.length, transferCount: transfers.length, exact: true }
  })

const post = (client: TigerBeetleRequestClient, plan: LedgerPlan): Effect.Effect<void, JournalError> =>
  Effect.gen(function* () {
    const transferQuery = yield* validationBoundary(transactionTransferQuery(plan))
    yield* createAndVerifyAccounts(client, plan.accounts)
    yield* createAndVerifyTransfers(client, plan.transfers)
    const [accounts, transfers] = yield* Effect.all(
      [
        client.request('verify-posted-accounts', (active) =>
          active.lookupAccounts(plan.accounts.map((account) => account.id)),
        ),
        client.request('verify-posted-transfers', (active) => active.queryTransfers(transferQuery)),
      ],
      { concurrency: 2 },
    )
    yield* validationBoundary(
      verifyLedgerPlanRecords('verify-posted-plan', 'posted account', 'posted transfer', plan, accounts, transfers),
    )
  })

const MAX_VERIFIED_ACCOUNT_CACHE_ENTRIES = 32

interface VerifiedAccountLedgerPrefix {
  readonly ledger: number
  readonly runKey: bigint
  readonly runTag: bigint
  readonly verifiedTransfersById: Map<bigint, LedgerTransferRecord>
  readonly anchorTimestamp: bigint
  readonly anchorTransfer: LedgerTransferRecord
  readonly prefixBalances: ReadonlyMap<bigint, { readonly debits: bigint; readonly credits: bigint }>
  readonly verifiedAccountTimestamps: ReadonlyMap<bigint, bigint>
}

const buildVerifiedAccountPrefix = (
  ledger: number,
  runKey: bigint,
  runTag: bigint,
  accounts: readonly LedgerAccountRecord[],
  transfers: readonly LedgerTransferRecord[],
): VerifiedAccountLedgerPrefix | undefined => {
  const anchorTransfer = transfers[transfers.length - 1]
  if (anchorTransfer === undefined || anchorTransfer.timestamp <= 0n) return undefined
  const verifiedTransfersById = new Map<bigint, LedgerTransferRecord>()
  for (let index = 0; index < transfers.length; index += 1) {
    const transfer = transfers[index]!
    verifiedTransfersById.set(transfer.id, transfer)
  }
  const prefixBalances = new Map<bigint, { readonly debits: bigint; readonly credits: bigint }>()
  const verifiedAccountTimestamps = new Map<bigint, bigint>()
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!
    prefixBalances.set(account.id, { debits: account.debits_posted, credits: account.credits_posted })
    verifiedAccountTimestamps.set(account.id, account.timestamp)
  }
  return {
    ledger,
    runKey,
    runTag,
    verifiedTransfersById,
    anchorTimestamp: anchorTransfer.timestamp,
    anchorTransfer,
    prefixBalances,
    verifiedAccountTimestamps,
  }
}

const computeDeltaExpectedTransfers = (
  cached: VerifiedAccountLedgerPrefix,
  expected: AccountPlanIndex,
): Map<bigint, LedgerTransferRecord> | undefined => {
  if (expected.transfersById.size < cached.verifiedTransfersById.size) return undefined
  for (const [id, cachedTransfer] of cached.verifiedTransfersById) {
    const expectedTransfer = expected.transfersById.get(id)
    if (
      expectedTransfer === undefined ||
      (expectedTransfer !== cachedTransfer && !transferMetadataMatches(cachedTransfer, expectedTransfer))
    ) {
      return undefined
    }
  }
  const deltaExpectedById = new Map<bigint, LedgerTransferRecord>()
  if (expected.transfersById.size > cached.verifiedTransfersById.size) {
    for (const [id, expectedTransfer] of expected.transfersById) {
      if (!cached.verifiedTransfersById.has(id)) deltaExpectedById.set(id, expectedTransfer)
    }
  }
  return deltaExpectedById
}

const verifyIncrementalAccountTail = (
  cached: VerifiedAccountLedgerPrefix,
  expected: AccountPlanIndex,
  deltaExpectedById: Map<bigint, LedgerTransferRecord>,
  actualAccounts: readonly LedgerAccountRecord[],
  tailTransfers: readonly LedgerTransferRecord[],
): VerifiedAccountLedgerPrefix | undefined => {
  if (tailTransfers.length !== deltaExpectedById.size + 1) return undefined
  const anchor = tailTransfers[0]
  if (
    anchor === undefined ||
    anchor.timestamp !== cached.anchorTimestamp ||
    !transferMetadataMatches(anchor, cached.anchorTransfer)
  ) {
    return undefined
  }
  if (actualAccounts.length !== expected.accountsById.size) return undefined
  const seenAccounts = new Set<bigint>()
  const combinedBalances = new Map<bigint, { debits: bigint; credits: bigint }>()
  for (let index = 0; index < actualAccounts.length; index += 1) {
    const account = actualAccounts[index]!
    if (seenAccounts.has(account.id)) return undefined
    const expectedAccount = expected.accountsById.get(account.id)
    if (expectedAccount === undefined || !accountMetadataMatches(account, expectedAccount)) return undefined
    const priorTimestamp = cached.verifiedAccountTimestamps.get(account.id)
    if (priorTimestamp !== undefined && priorTimestamp !== account.timestamp) return undefined
    seenAccounts.add(account.id)
    const priorBalance = cached.prefixBalances.get(account.id)
    combinedBalances.set(account.id, {
      debits: priorBalance?.debits ?? 0n,
      credits: priorBalance?.credits ?? 0n,
    })
  }
  if (seenAccounts.size !== expected.accountsById.size) return undefined
  for (const [accountId] of cached.verifiedAccountTimestamps) {
    if (!seenAccounts.has(accountId)) return undefined
  }

  for (let index = 1; index < tailTransfers.length; index += 1) {
    const transfer = tailTransfers[index]!
    if (cached.verifiedTransfersById.has(transfer.id)) return undefined
    const expectedTransfer = deltaExpectedById.get(transfer.id)
    if (expectedTransfer === undefined || !transferMetadataMatches(transfer, expectedTransfer)) return undefined
    deltaExpectedById.delete(transfer.id)
    const debit = combinedBalances.get(transfer.debit_account_id)
    const credit = combinedBalances.get(transfer.credit_account_id)
    if (debit === undefined || credit === undefined) return undefined
    debit.debits += transfer.amount
    credit.credits += transfer.amount
  }
  if (deltaExpectedById.size !== 0) return undefined

  for (let index = 0; index < actualAccounts.length; index += 1) {
    const account = actualAccounts[index]!
    const balance = combinedBalances.get(account.id)
    if (
      balance === undefined ||
      account.debits_pending !== 0n ||
      account.credits_pending !== 0n ||
      account.debits_posted !== balance.debits ||
      account.credits_posted !== balance.credits
    ) {
      return undefined
    }
  }

  if (tailTransfers.length === 1 && actualAccounts.length === cached.verifiedAccountTimestamps.size) {
    return cached
  }
  const verifiedTransfersById = new Map(cached.verifiedTransfersById)
  for (let index = 1; index < tailTransfers.length; index += 1) {
    const transfer = tailTransfers[index]!
    verifiedTransfersById.set(transfer.id, transfer)
  }
  const nextAnchor = tailTransfers[tailTransfers.length - 1]!
  const nextBalances = new Map<bigint, { readonly debits: bigint; readonly credits: bigint }>()
  const nextTimestamps = new Map<bigint, bigint>()
  for (let index = 0; index < actualAccounts.length; index += 1) {
    const account = actualAccounts[index]!
    nextBalances.set(account.id, { debits: account.debits_posted, credits: account.credits_posted })
    nextTimestamps.set(account.id, account.timestamp)
  }
  return {
    ledger: cached.ledger,
    runKey: cached.runKey,
    runTag: cached.runTag,
    verifiedTransfersById,
    anchorTimestamp: nextAnchor.timestamp,
    anchorTransfer: nextAnchor,
    prefixBalances: nextBalances,
    verifiedAccountTimestamps: nextTimestamps,
  }
}

const makeAccountVerifier = (
  client: TigerBeetleRequestClient & { readonly generation: () => number },
  ledger: number,
) => {
  const changedConnection = () =>
    new TigerBeetleTransportError('verify-account', 'TigerBeetle connection changed during verification')
  let cacheGeneration = client.generation()
  const verifiedAccountCache = new Map<string, VerifiedAccountLedgerPrefix>()

  const getCachedPrefix = (accountId: string): VerifiedAccountLedgerPrefix | undefined => {
    const entry = verifiedAccountCache.get(accountId)
    if (entry === undefined) return undefined
    verifiedAccountCache.delete(accountId)
    verifiedAccountCache.set(accountId, entry)
    return entry
  }

  const setCachedPrefix = (accountId: string, entry: VerifiedAccountLedgerPrefix): void => {
    if (verifiedAccountCache.has(accountId)) verifiedAccountCache.delete(accountId)
    verifiedAccountCache.set(accountId, entry)
    if (verifiedAccountCache.size > MAX_VERIFIED_ACCOUNT_CACHE_ENTRIES) {
      const oldest = verifiedAccountCache.keys().next()
      if (oldest.done !== true) verifiedAccountCache.delete(oldest.value)
    }
  }

  return (accountId: string, plans: readonly LedgerPlan[]): Effect.Effect<boolean, JournalError> =>
    Effect.gen(function* () {
      const expected = yield* validationBoundary(assembleAccountPlanIndex(accountId, plans))
      // A failed request (including connectivity checks) can replace the underlying
      // client. Never attest a prefix or combine pages across that boundary.
      const generation = client.generation()
      if (cacheGeneration !== generation) {
        verifiedAccountCache.clear()
        cacheGeneration = generation
      }
      const cached = getCachedPrefix(accountId)
      if (
        cached !== undefined &&
        cached.ledger === ledger &&
        cached.runKey === expected.runKey &&
        cached.runTag === expected.runTag
      ) {
        const deltaExpectedById = computeDeltaExpectedTransfers(cached, expected)
        if (deltaExpectedById !== undefined) {
          const tail = yield* readAccountLedgerSince(
            client,
            expected.runKey,
            expected.runTag,
            expected.accountsById.size,
            cached.anchorTimestamp,
            deltaExpectedById.size,
            ledger,
          ).pipe(
            Effect.tapError(() => Effect.sync(() => verifiedAccountCache.delete(accountId))),
            Effect.catchTag('LedgerValidationError', (error) => Effect.fail(new JournalValidationError(error))),
          )
          if (generation !== client.generation()) return yield* changedConnection()
          const updated = verifyIncrementalAccountTail(
            cached,
            expected,
            deltaExpectedById,
            tail.accounts,
            tail.transfers,
          )
          if (updated !== undefined) {
            if (updated !== cached) setCachedPrefix(accountId, updated)
            return true
          }
        }
        verifiedAccountCache.delete(accountId)
      }

      const { accounts, transfers } = yield* readAccountLedgerCounts(
        client,
        expected.runKey,
        expected.runTag,
        expected.accountsById.size,
        expected.transfersById.size,
        ledger,
      ).pipe(Effect.catchTag('LedgerValidationError', (error) => Effect.fail(new JournalValidationError(error))))
      if (generation !== client.generation()) return yield* changedConnection()
      const exact = Result.isSuccess(
        reconcileOwnedAccountIndex(
          expected.accountsById,
          expected.transfersById,
          accounts,
          transfers,
          'verify-account',
        ),
      )
      if (exact) {
        const nextPrefix = buildVerifiedAccountPrefix(ledger, expected.runKey, expected.runTag, accounts, transfers)
        if (nextPrefix !== undefined) setCachedPrefix(accountId, nextPrefix)
      } else {
        verifiedAccountCache.delete(accountId)
      }
      return exact
    })
}

export const JournalLive = (
  config: Pick<RuntimeConfig, 'operationTimeoutMs' | 'tigerBeetle'>,
  dependencies?: JournalDependencies,
): Layer.Layer<Journal, OperationalError> =>
  Layer.effect(
    Journal,
    makeTigerBeetleRequestClient(config, dependencies).pipe(
      Effect.map((client): JournalService => {
        const verifyAccount = makeAccountVerifier(client, config.tigerBeetle.ledger)
        return {
          post: (plan) => post(client, plan),
          verifyAccount,
          check: client
            .request('connectivity-check', (active) => active.lookupAccounts([stableU128('bayn-connectivity-probe')]))
            .pipe(Effect.asVoid),
          checkRun: (result) => checkRun(client, config.tigerBeetle.ledger, result),
          journalAndReconcile: (result) => journalAndReconcile(client, config.tigerBeetle.ledger, result),
        }
      }),
    ),
  )

export {
  assembleAccountPlan,
  classifyAccountCreateBatch,
  classifyTransferCreateBatch,
  transactionTransferQuery,
} from './ledger/decisions'
export {
  buildLedgerPlan,
  hashLedgerPlanResult,
  LedgerValidationError,
  reconcileLedgerPlan,
  validatePersistedRunEvidence,
  type LedgerCreateResult,
  type EvaluationLedgerPlan,
  type LedgerInput,
  type LedgerPlan,
  type LedgerPlanFailure,
  type LedgerValidationOperation,
  type LedgerValidationReason,
} from './ledger-plan'
export {
  ReplicaAddressOperationalError,
  ReplicaAddressValidationError,
  resolveReplicaAddresses,
  TigerBeetleTransportError,
  type JournalDependencies,
  type TigerBeetleClient,
} from './tigerbeetle-client'
