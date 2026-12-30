import { Result } from 'effect'

import {
  failLedgerValidation,
  type LedgerAccountRecord,
  type LedgerPlan,
  type LedgerTransferRecord,
  type LedgerValidationError,
  type LedgerValidationOperation,
} from './model'

export const accountMetadataMatches = (actual: LedgerAccountRecord, expected: LedgerAccountRecord): boolean =>
  actual.id === expected.id &&
  actual.user_data_128 === expected.user_data_128 &&
  actual.user_data_64 === expected.user_data_64 &&
  actual.user_data_32 === expected.user_data_32 &&
  actual.reserved === expected.reserved &&
  actual.ledger === expected.ledger &&
  actual.code === expected.code &&
  actual.flags === expected.flags

export const transferMetadataMatches = (actual: LedgerTransferRecord, expected: LedgerTransferRecord): boolean =>
  actual.id === expected.id &&
  actual.debit_account_id === expected.debit_account_id &&
  actual.credit_account_id === expected.credit_account_id &&
  actual.amount === expected.amount &&
  actual.pending_id === expected.pending_id &&
  actual.user_data_128 === expected.user_data_128 &&
  actual.user_data_64 === expected.user_data_64 &&
  actual.user_data_32 === expected.user_data_32 &&
  actual.timeout === expected.timeout &&
  actual.ledger === expected.ledger &&
  actual.code === expected.code &&
  actual.flags === expected.flags

const duplicateRecordId = <Record extends { readonly id: bigint }>(records: readonly Record[]): bigint | undefined => {
  const ids = new Set<bigint>()
  for (const record of records) {
    if (ids.has(record.id)) return record.id
    ids.add(record.id)
  }
  return undefined
}

const verifyUniqueExact = <Record extends { readonly id: bigint }>(
  operation: LedgerValidationOperation,
  kind: string,
  actual: readonly Record[],
  expected: readonly Record[],
  matches: (actualValue: Record, expectedValue: Record) => boolean,
): Result.Result<void, LedgerValidationError> => {
  const expectedById = new Map<bigint, Record>()
  let expectedDuplicateId: bigint | undefined
  for (let index = 0; index < expected.length; index += 1) {
    const value = expected[index]!
    if (expectedById.has(value.id)) {
      if (expectedDuplicateId === undefined) expectedDuplicateId = value.id
    } else {
      expectedById.set(value.id, value)
    }
  }
  if (actual.length !== expected.length || expectedDuplicateId !== undefined) {
    const actualDuplicateId = duplicateRecordId(actual)
    return failLedgerValidation({
      operation,
      reason: 'record-set-mismatch',
      detail: `${kind} set mismatch: expected ${expected.length}, received ${actual.length}`,
      material: {
        kind,
        expectedCount: expected.length,
        actualCount: actual.length,
        ...(actualDuplicateId === undefined ? {} : { duplicateId: actualDuplicateId }),
        ...(expectedDuplicateId === undefined ? {} : { duplicateExpectedId: expectedDuplicateId }),
      },
    })
  }

  const seen = new Set<bigint>()
  let firstMismatch: { readonly actual: Record; readonly expected: Record | undefined } | undefined
  for (let index = 0; index < actual.length; index += 1) {
    const value = actual[index]!
    if (seen.has(value.id)) {
      return failLedgerValidation({
        operation,
        reason: 'record-set-mismatch',
        detail: `${kind} set mismatch: expected ${expected.length}, received ${actual.length}`,
        material: {
          kind,
          expectedCount: expected.length,
          actualCount: actual.length,
          duplicateId: value.id,
        },
      })
    }
    seen.add(value.id)
    if (firstMismatch === undefined) {
      const expectedValue = expectedById.get(value.id)
      if (expectedValue === undefined || !matches(value, expectedValue)) {
        firstMismatch = { actual: value, expected: expectedValue }
      }
    }
  }
  if (firstMismatch !== undefined) {
    return failLedgerValidation({
      operation,
      reason: 'record-mismatch',
      detail: `${kind} ${firstMismatch.actual.id} does not match its plan`,
      material: {
        kind,
        id: firstMismatch.actual.id,
        actual: firstMismatch.actual,
        expected: firstMismatch.expected,
      },
    })
  }
  return Result.succeed(undefined)
}

export const verifyExactAccounts = (
  operation: LedgerValidationOperation,
  kind: string,
  actual: readonly LedgerAccountRecord[],
  expected: readonly LedgerAccountRecord[],
): Result.Result<void, LedgerValidationError> =>
  verifyUniqueExact(operation, kind, actual, expected, accountMetadataMatches)

export const verifyExactTransfers = (
  operation: LedgerValidationOperation,
  kind: string,
  actual: readonly LedgerTransferRecord[],
  expected: readonly LedgerTransferRecord[],
): Result.Result<void, LedgerValidationError> =>
  verifyUniqueExact(operation, kind, actual, expected, transferMetadataMatches)

export const verifyLedgerPlanRecords = (
  operation: LedgerValidationOperation,
  accountKind: string,
  transferKind: string,
  plan: LedgerPlan,
  actualAccounts: readonly LedgerAccountRecord[],
  actualTransfers: readonly LedgerTransferRecord[],
): Result.Result<void, LedgerValidationError> =>
  Result.gen(function* () {
    yield* verifyExactAccounts(operation, accountKind, actualAccounts, plan.accounts)
    yield* verifyExactTransfers(operation, transferKind, actualTransfers, plan.transfers)
  })

export const preflightTransfers = (
  expected: readonly LedgerTransferRecord[],
  existing: readonly LedgerTransferRecord[],
): Result.Result<readonly LedgerTransferRecord[], LedgerValidationError> => {
  const expectedDuplicateId = duplicateRecordId(expected)
  const existingDuplicateId = duplicateRecordId(existing)
  if (expectedDuplicateId !== undefined || existingDuplicateId !== undefined) {
    return failLedgerValidation({
      operation: 'preflight-transfers',
      reason: 'record-set-mismatch',
      detail: 'transfer preflight contains duplicate deterministic IDs',
      material: {
        expectedCount: expected.length,
        actualCount: existing.length,
        ...(expectedDuplicateId === undefined ? {} : { duplicateExpectedId: expectedDuplicateId }),
        ...(existingDuplicateId === undefined ? {} : { duplicateId: existingDuplicateId }),
      },
    })
  }

  const expectedById = new Map(expected.map((transfer) => [transfer.id, transfer]))
  const existingIds = new Set<bigint>()
  for (const transfer of existing) {
    const expectedTransfer = expectedById.get(transfer.id)
    if (expectedTransfer === undefined || !transferMetadataMatches(transfer, expectedTransfer)) {
      return failLedgerValidation({
        operation: 'preflight-transfers',
        reason: 'record-mismatch',
        detail: `existing transfer ${transfer.id} does not match its plan`,
        material: {
          kind: 'existing transfer',
          id: transfer.id,
          actual: transfer,
          expected: expectedTransfer,
        },
      })
    }
    existingIds.add(transfer.id)
  }
  return Result.succeed(expected.filter((transfer) => !existingIds.has(transfer.id)))
}

export interface LedgerBalances {
  readonly accountsById: ReadonlyMap<bigint, LedgerAccountRecord>
  readonly transfersById: ReadonlyMap<bigint, LedgerTransferRecord>
}

interface MutableBalance {
  debits: bigint
  credits: bigint
}

const verifyAccountBalances = (
  operation: 'check-run' | 'reconcile' | 'verify-account',
  accounts: readonly LedgerAccountRecord[],
  balances: ReadonlyMap<bigint, MutableBalance>,
  runId?: string,
): Result.Result<void, LedgerValidationError> => {
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!
    const balance = balances.get(account.id)
    if (balance === undefined) {
      return failLedgerValidation({
        operation,
        reason: 'missing-balance',
        detail:
          runId === undefined
            ? `unexpected account ${account.id}`
            : `run ${runId} has no balance for account ${account.id}`,
        material: { ...(runId === undefined ? {} : { runId }), accountId: account.id },
      })
    }
    if (
      account.debits_pending !== 0n ||
      account.credits_pending !== 0n ||
      account.debits_posted !== balance.debits ||
      account.credits_posted !== balance.credits
    ) {
      return failLedgerValidation({
        operation,
        reason: 'invalid-balance',
        detail:
          runId === undefined
            ? `account ${account.id} balance does not reconcile exactly`
            : `run ${runId} account ${account.id} balance does not reconcile locally`,
        material: { ...(runId === undefined ? {} : { runId }), account, expected: balance },
      })
    }
  }
  return Result.succeed(undefined)
}

export const reconcileBalances = (
  operation: 'check-run' | 'reconcile' | 'verify-account',
  accounts: readonly LedgerAccountRecord[],
  transfers: readonly LedgerTransferRecord[],
  runId?: string,
): Result.Result<LedgerBalances, LedgerValidationError> => {
  const accountsById = new Map<bigint, LedgerAccountRecord>()
  const balances = new Map<bigint, MutableBalance>()
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!
    if (accountsById.has(account.id)) {
      return failLedgerValidation({
        operation,
        reason: 'duplicate-account',
        detail:
          runId === undefined
            ? `ledger contains duplicate account ${account.id}`
            : `run ${runId} contains duplicate account ${account.id}`,
        material: { ...(runId === undefined ? {} : { runId }), accountId: account.id },
      })
    }
    accountsById.set(account.id, account)
    balances.set(account.id, { debits: 0n, credits: 0n })
  }

  const transfersById = new Map<bigint, LedgerTransferRecord>()
  let unknownTransfer: LedgerTransferRecord | undefined
  for (let index = 0; index < transfers.length; index += 1) {
    const transfer = transfers[index]!
    if (transfersById.has(transfer.id)) {
      return failLedgerValidation({
        operation,
        reason: 'duplicate-transfer',
        detail:
          runId === undefined
            ? `ledger contains duplicate transfer ${transfer.id}`
            : `run ${runId} contains duplicate transfer ${transfer.id}`,
        material: { ...(runId === undefined ? {} : { runId }), transferId: transfer.id },
      })
    }
    transfersById.set(transfer.id, transfer)
    const debit = balances.get(transfer.debit_account_id)
    const credit = balances.get(transfer.credit_account_id)
    if (debit === undefined || credit === undefined) {
      if (unknownTransfer === undefined) unknownTransfer = transfer
      continue
    }
    debit.debits += transfer.amount
    credit.credits += transfer.amount
  }

  if (unknownTransfer !== undefined) {
    return failLedgerValidation({
      operation,
      reason: 'unknown-account-reference',
      detail:
        runId === undefined
          ? `transfer ${unknownTransfer.id} references an unknown account`
          : `run ${runId} transfer ${unknownTransfer.id} references an account outside the run`,
      material: {
        ...(runId === undefined ? {} : { runId }),
        transferId: unknownTransfer.id,
        debitAccountId: unknownTransfer.debit_account_id,
        creditAccountId: unknownTransfer.credit_account_id,
      },
    })
  }

  const balanceCheck = verifyAccountBalances(operation, accounts, balances, runId)
  if (Result.isFailure(balanceCheck)) return Result.fail(balanceCheck.failure)
  return Result.succeed({ accountsById, transfersById })
}

/**
 * Verifies exact account/transfer sets, metadata, and posted balances in a single pass.
 * Consumes the caller-owned expected maps to avoid duplicate index allocations.
 */
export const reconcileOwnedAccountIndex = (
  expectedAccountsById: Map<bigint, LedgerAccountRecord>,
  expectedTransfersById: Map<bigint, LedgerTransferRecord>,
  actualAccounts: readonly LedgerAccountRecord[],
  actualTransfers: readonly LedgerTransferRecord[],
  operation: 'reconcile' | 'verify-account' = 'verify-account',
): Result.Result<void, LedgerValidationError> => {
  if (actualAccounts.length !== expectedAccountsById.size) {
    return failLedgerValidation({
      operation,
      reason: 'record-set-mismatch',
      detail: `account set mismatch: expected ${expectedAccountsById.size}, received ${actualAccounts.length}`,
      material: {
        kind: 'account',
        expectedCount: expectedAccountsById.size,
        actualCount: actualAccounts.length,
      },
    })
  }
  const balances = new Map<bigint, MutableBalance>()
  for (let index = 0; index < actualAccounts.length; index += 1) {
    const account = actualAccounts[index]!
    const expected = expectedAccountsById.get(account.id)
    if (expected === undefined) {
      return failLedgerValidation({
        operation,
        reason: 'record-mismatch',
        detail: `account ${account.id} does not match its plan`,
        material: { kind: 'account', id: account.id, actual: account, expected },
      })
    }
    expectedAccountsById.delete(account.id)
    if (!accountMetadataMatches(account, expected)) {
      return failLedgerValidation({
        operation,
        reason: 'record-mismatch',
        detail: `account ${account.id} does not match its plan`,
        material: { kind: 'account', id: account.id, actual: account, expected },
      })
    }
    balances.set(account.id, { debits: 0n, credits: 0n })
  }

  if (actualTransfers.length !== expectedTransfersById.size) {
    return failLedgerValidation({
      operation,
      reason: 'record-set-mismatch',
      detail: `transfer set mismatch: expected ${expectedTransfersById.size}, received ${actualTransfers.length}`,
      material: {
        kind: 'transfer',
        expectedCount: expectedTransfersById.size,
        actualCount: actualTransfers.length,
      },
    })
  }
  let unknownAccountTransfer: LedgerTransferRecord | undefined
  for (let index = 0; index < actualTransfers.length; index += 1) {
    const transfer = actualTransfers[index]!
    const expected = expectedTransfersById.get(transfer.id)
    if (expected === undefined || !transferMetadataMatches(transfer, expected)) {
      return failLedgerValidation({
        operation,
        reason: 'record-mismatch',
        detail: `transfer ${transfer.id} does not match its plan`,
        material: { kind: 'transfer', id: transfer.id, actual: transfer, expected },
      })
    }
    expectedTransfersById.delete(transfer.id)
    const debit = balances.get(transfer.debit_account_id)
    const credit = balances.get(transfer.credit_account_id)
    if (debit === undefined || credit === undefined) {
      if (unknownAccountTransfer === undefined) unknownAccountTransfer = transfer
      continue
    }
    debit.debits += transfer.amount
    credit.credits += transfer.amount
  }

  if (unknownAccountTransfer !== undefined) {
    return failLedgerValidation({
      operation,
      reason: 'unknown-account-reference',
      detail: `transfer ${unknownAccountTransfer.id} references an unknown account`,
      material: {
        transferId: unknownAccountTransfer.id,
        debitAccountId: unknownAccountTransfer.debit_account_id,
        creditAccountId: unknownAccountTransfer.credit_account_id,
      },
    })
  }

  return verifyAccountBalances(operation, actualAccounts, balances)
}

export const reconcileLedgerPlan = (
  plan: LedgerPlan,
  actualAccounts: readonly LedgerAccountRecord[],
  actualTransfers: readonly LedgerTransferRecord[],
  operation: 'reconcile' | 'verify-account' = 'reconcile',
): Result.Result<void, LedgerValidationError> => {
  if (actualAccounts.length !== plan.accounts.length) {
    return verifyExactAccounts(operation, 'account', actualAccounts, plan.accounts)
  }
  const expectedAccountsById = new Map<bigint, LedgerAccountRecord>()
  for (let index = 0; index < plan.accounts.length; index += 1) {
    const account = plan.accounts[index]!
    if (expectedAccountsById.has(account.id)) {
      return verifyExactAccounts(operation, 'account', actualAccounts, plan.accounts)
    }
    expectedAccountsById.set(account.id, account)
  }

  const balances = new Map<bigint, MutableBalance>()
  for (let index = 0; index < actualAccounts.length; index += 1) {
    const account = actualAccounts[index]!
    const expected = expectedAccountsById.get(account.id)
    if (expected === undefined || !accountMetadataMatches(account, expected)) {
      return verifyExactAccounts(operation, 'account', actualAccounts, plan.accounts)
    }
    expectedAccountsById.delete(account.id)
    balances.set(account.id, { debits: 0n, credits: 0n })
  }

  if (actualTransfers.length !== plan.transfers.length) {
    return verifyExactTransfers(operation, 'transfer', actualTransfers, plan.transfers)
  }
  const expectedTransfersById = new Map<bigint, LedgerTransferRecord>()
  for (let index = 0; index < plan.transfers.length; index += 1) {
    const transfer = plan.transfers[index]!
    if (expectedTransfersById.has(transfer.id)) {
      return verifyExactTransfers(operation, 'transfer', actualTransfers, plan.transfers)
    }
    expectedTransfersById.set(transfer.id, transfer)
  }

  let unknownAccountTransfer: LedgerTransferRecord | undefined
  for (let index = 0; index < actualTransfers.length; index += 1) {
    const transfer = actualTransfers[index]!
    const expected = expectedTransfersById.get(transfer.id)
    if (expected === undefined || !transferMetadataMatches(transfer, expected)) {
      return verifyExactTransfers(operation, 'transfer', actualTransfers, plan.transfers)
    }
    expectedTransfersById.delete(transfer.id)
    const debit = balances.get(transfer.debit_account_id)
    const credit = balances.get(transfer.credit_account_id)
    if (debit === undefined || credit === undefined) {
      if (unknownAccountTransfer === undefined) unknownAccountTransfer = transfer
      continue
    }
    debit.debits += transfer.amount
    credit.credits += transfer.amount
  }

  if (unknownAccountTransfer !== undefined) {
    return failLedgerValidation({
      operation,
      reason: 'unknown-account-reference',
      detail: `transfer ${unknownAccountTransfer.id} references an unknown account`,
      material: {
        transferId: unknownAccountTransfer.id,
        debitAccountId: unknownAccountTransfer.debit_account_id,
        creditAccountId: unknownAccountTransfer.credit_account_id,
      },
    })
  }

  return verifyAccountBalances(operation, actualAccounts, balances)
}
