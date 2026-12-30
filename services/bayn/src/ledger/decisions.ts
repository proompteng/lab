import { Result } from 'effect'

import { stableU128, stableU64 } from '../hash'
import {
  accountMetadataMatches,
  failLedgerValidation,
  LEDGER_BATCH_MAX,
  ledgerValidationError,
  type LedgerPlan,
  type LedgerAccountRecord,
  type LedgerCreateResult,
  type LedgerQueryFilter,
  type LedgerTransferRecord,
  type LedgerValidationError,
} from '../ledger-plan'
import type { ReconciliationResult } from '../types'

const classifyCreateBatch = <Record extends { readonly id: bigint }>(
  kind: 'account' | 'transfer',
  operation: 'verify-account-results' | 'verify-transfer-results',
  records: readonly Record[],
  results: readonly LedgerCreateResult[],
): Result.Result<readonly Record[], LedgerValidationError> => {
  if (results.length !== records.length) {
    return failLedgerValidation({
      operation,
      reason: 'batch-result-count',
      detail: `TigerBeetle returned an incomplete ${kind} result batch`,
      material: { kind, expectedCount: records.length, actualCount: results.length },
    })
  }

  const existing: Record[] = []
  for (const [index, result] of results.entries()) {
    const record = records[index]
    if (record === undefined) {
      return failLedgerValidation({
        operation,
        reason: 'batch-result-count',
        detail: `TigerBeetle returned a ${kind} result without a corresponding record`,
        material: { kind, index, expectedCount: records.length, actualCount: results.length },
      })
    }
    if (result.outcome === 'created') continue
    if (result.outcome === 'exists') {
      existing.push(record)
      continue
    }
    return failLedgerValidation({
      operation,
      reason: 'create-rejected',
      detail: `TigerBeetle rejected ${kind} ${record.id} with status ${result.status}`,
      material: { kind, id: record.id, status: result.status },
    })
  }
  return Result.succeed(existing)
}

export const classifyAccountCreateBatch = (
  accounts: readonly LedgerAccountRecord[],
  results: readonly LedgerCreateResult[],
): Result.Result<readonly LedgerAccountRecord[], LedgerValidationError> =>
  classifyCreateBatch('account', 'verify-account-results', accounts, results)

export const classifyTransferCreateBatch = (
  transfers: readonly LedgerTransferRecord[],
  results: readonly LedgerCreateResult[],
): Result.Result<readonly LedgerTransferRecord[], LedgerValidationError> =>
  classifyCreateBatch('transfer', 'verify-transfer-results', transfers, results)

const queryFilter = (ledger: number): LedgerQueryFilter => ({
  user_data_128: 0n,
  user_data_64: 0n,
  user_data_32: 0,
  ledger,
  code: 0,
  timestamp_min: 0n,
  timestamp_max: 0n,
  limit: LEDGER_BATCH_MAX,
  flags: 0,
})

export const transactionTransferQuery = (plan: LedgerPlan): Result.Result<LedgerQueryFilter, LedgerValidationError> => {
  if (plan.accounts.length === 0 || plan.transfers.length === 0) {
    return Result.fail(
      ledgerValidationError({
        operation: 'post',
        reason: 'empty-plan',
        message: 'TigerBeetle posting plan must contain accounts and transfers',
        material: {
          accountCount: plan.accounts.length,
          transferCount: plan.transfers.length,
        },
      }),
    )
  }
  if (plan.accounts.length >= LEDGER_BATCH_MAX || plan.transfers.length >= LEDGER_BATCH_MAX) {
    return Result.fail(
      ledgerValidationError({
        operation: 'post',
        reason: 'batch-limit',
        message: 'TigerBeetle posting plan exceeds batch limits',
        material: {
          accountCount: plan.accounts.length,
          transferCount: plan.transfers.length,
          limit: LEDGER_BATCH_MAX,
        },
      }),
    )
  }

  const first = plan.transfers[0]
  if (
    first === undefined ||
    first.user_data_128 === 0n ||
    plan.transfers.some(
      (transfer) => transfer.ledger !== first.ledger || transfer.user_data_128 !== first.user_data_128,
    )
  ) {
    return failLedgerValidation({
      operation: 'build-transaction-transfer-query',
      reason: 'invalid-transaction',
      detail:
        first === undefined
          ? 'accounting plan contains no transfers'
          : 'accounting transfers do not share one nonzero transaction tag and ledger',
      material: {
        transferCount: plan.transfers.length,
        transactionTag: first?.user_data_128,
        ledger: first?.ledger,
      },
    })
  }
  return Result.succeed({
    ...queryFilter(first.ledger),
    user_data_128: first.user_data_128,
    limit: plan.transfers.length + 1,
  })
}

export interface LedgerQueries {
  readonly accounts: LedgerQueryFilter
  readonly transfers: LedgerQueryFilter
}

export const persistedRunQueries = (
  result: ReconciliationResult,
  ledger: number,
): Result.Result<LedgerQueries, LedgerValidationError> => {
  if (result.accountCount >= LEDGER_BATCH_MAX || result.transferCount >= LEDGER_BATCH_MAX) {
    return Result.fail(
      ledgerValidationError({
        operation: 'check-run',
        reason: 'batch-limit',
        message: 'persisted TigerBeetle counts exceed the exact query limit',
        material: {
          accountCount: result.accountCount,
          transferCount: result.transferCount,
          limit: LEDGER_BATCH_MAX,
        },
      }),
    )
  }
  return Result.succeed({
    accounts: {
      ...queryFilter(ledger),
      user_data_128: stableU128('bayn-run-v1', result.runId),
      limit: result.accountCount + 1,
    },
    transfers: {
      ...queryFilter(ledger),
      user_data_64: stableU64('bayn-run-v1', result.runId),
      limit: result.transferCount + 1,
    },
  })
}

export const accountReconciliationQueriesForCounts = (
  runKey: bigint,
  runTag: bigint,
  accountCount: number,
  transferCount: number,
  ledger: number,
): LedgerQueries => ({
  accounts: {
    ...queryFilter(ledger),
    user_data_128: runKey,
    limit: Math.min(LEDGER_BATCH_MAX, accountCount + 1),
  },
  transfers: {
    ...queryFilter(ledger),
    user_data_64: runTag,
    limit: Math.min(LEDGER_BATCH_MAX, transferCount + 1),
  },
})

export const accountReconciliationQueries = (plan: LedgerPlan, ledger: number): LedgerQueries =>
  accountReconciliationQueriesForCounts(plan.runKey, plan.runTag, plan.accounts.length, plan.transfers.length, ledger)

export const runPlanQueries = (plan: LedgerPlan, ledger: number): LedgerQueries => ({
  accounts: { ...queryFilter(ledger), user_data_128: plan.runKey, limit: plan.accounts.length + 1 },
  transfers: { ...queryFilter(ledger), user_data_64: plan.runTag, limit: plan.transfers.length + 1 },
})

export interface AccountPlanIndex {
  readonly runKey: bigint
  readonly runTag: bigint
  readonly accountsById: Map<bigint, LedgerAccountRecord>
  readonly transfersById: Map<bigint, LedgerTransferRecord>
}

export const assembleAccountPlanIndex = (
  accountId: string,
  plans: readonly LedgerPlan[],
): Result.Result<AccountPlanIndex, LedgerValidationError> => {
  const runKey = stableU128('bayn-paper-account-v1', accountId)
  const runTag = stableU64('bayn-paper-account-v1', accountId)
  const accountsById = new Map<bigint, LedgerAccountRecord>()
  const transfersById = new Map<bigint, LedgerTransferRecord>()
  for (let planIndex = 0; planIndex < plans.length; planIndex += 1) {
    const plan = plans[planIndex]!
    if (plan.runKey !== runKey || plan.runTag !== runTag) {
      return failLedgerValidation({
        operation: 'build-account-reconciliation',
        reason: 'wrong-account',
        detail: `accounting plan does not belong to broker account ${accountId}`,
        material: {
          accountId,
          planRunKey: plan.runKey,
          planRunTag: plan.runTag,
          expectedRunKey: runKey,
          expectedRunTag: runTag,
        },
      })
    }
    const planAccounts = plan.accounts
    for (let accountIndex = 0; accountIndex < planAccounts.length; accountIndex += 1) {
      const account = planAccounts[accountIndex]!
      const existing = accountsById.get(account.id)
      if (existing !== undefined) {
        if (existing !== account && !accountMetadataMatches(account, existing)) {
          return failLedgerValidation({
            operation: 'build-account-reconciliation',
            reason: 'record-mismatch',
            detail: `accounting account ${account.id} does not match its plan`,
            material: { kind: 'accounting account', id: account.id, actual: account, expected: existing },
          })
        }
      } else {
        accountsById.set(account.id, account)
      }
    }
    const planTransfers = plan.transfers
    for (let transferIndex = 0; transferIndex < planTransfers.length; transferIndex += 1) {
      const transfer = planTransfers[transferIndex]!
      if (transfersById.has(transfer.id)) {
        return failLedgerValidation({
          operation: 'build-account-reconciliation',
          reason: 'duplicate-transfer',
          detail: `duplicate accounting transfer ${transfer.id}`,
          material: { accountId, transferId: transfer.id },
        })
      }
      transfersById.set(transfer.id, transfer)
    }
  }
  return Result.succeed({ runKey, runTag, accountsById, transfersById })
}

export const assembleAccountPlan = (
  accountId: string,
  plans: readonly LedgerPlan[],
): Result.Result<LedgerPlan, LedgerValidationError> =>
  Result.map(assembleAccountPlanIndex(accountId, plans), ({ runKey, runTag, accountsById, transfersById }) => ({
    runKey,
    runTag,
    accounts: [...accountsById.values()].sort((left, right) => (left.id < right.id ? -1 : 1)),
    transfers: [...transfersById.values()].sort((left, right) => (left.id < right.id ? -1 : 1)),
  }))
