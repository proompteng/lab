import { entryEvaluationRequestFixture as stagedRequestFixture } from './jev/retained-jev.test-support'
import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Result } from 'effect'
import { ConnectionError, SqlError } from 'effect/sql/SqlError'
import { CreateAccountStatus, CreateTransferStatus } from 'tigerbeetle-node'

import { InferenceStage, InferenceUsageStatus } from './inference-costs'
import {
  buildInferenceExpensePlan,
  makeInferenceExpenseQuote,
  makeInferenceExpenseQuotes,
  inferenceExpenseBatchSize,
  inferenceExpenseRateCard,
  type InferenceExpenseQuote,
} from './inference-expense'
import {
  conditionalEntryCompletionFixture as entryCompletionFixture,
  conditionalEntryRequestFixture as entryEvaluationRequestFixture,
  makeSequentialEvaluationReceipt as makeConditionalEvaluationReceipt,
} from './jev/retained-sequential-entry.test-support'
import { JevOutcome } from './jev/evidence'
import { stagedCheckpointFixture } from './jev/entry-inference.test-support'
import { makeJevResolution, JevResolutionStatus } from './jev/resolution'
import { postInferenceExpenses, readInferenceExpenseLedger } from './inference-expense-journal'
import { runInferenceExpensePass } from './inference-expense-runtime'
import { expenseRateFixture, expenseSourceFixture } from './inference-expense.test-support'
import { TigerBeetleTransportError, type TigerBeetleClient, type TigerBeetleRequestClient } from './tigerbeetle-client'
import {
  LedgerAccountFilterFlag,
  type LedgerAccountBalance,
  type LedgerAccountRecord,
  type LedgerQueryFilter,
  type LedgerTransferRecord,
} from './ledger-plan/model'

const quote = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture(), expenseRateFixture))
const plan = Result.getOrThrow(buildInferenceExpensePlan([quote]))
const rows = (quotes: readonly InferenceExpenseQuote[]) =>
  quotes.map((quote) => ({ quote, verifiedAt: '1970-01-01T00:01:00.000Z' }))
const snapshot = (quotes: readonly InferenceExpenseQuote[], asOf = '1970-01-01T00:02:00.000Z') => ({
  evidence: {
    accountBindingHash: (quotes[0] ?? quote).accountBindingHash,
    sessionDate: (quotes[0] ?? quote).sessionDate,
    asOf,
  },
  quotes: rows(quotes),
})
const stagedExpenseQuote = (stage: InferenceStage.Chart | InferenceStage.BaseStart, completed: boolean) => {
  const request = stagedRequestFixture()
  const checkpoint = stagedCheckpointFixture(request)
  return Result.getOrThrow(
    makeInferenceExpenseQuote(
      {
        accountId: 'stage-expense-ledger-test',
        sessionDate: '2026-10-25',
        asOf: request.expiresAt,
        requestId: request.requestId,
        cycleId: request.cycleId,
        authorityGenerationHash: request.authorityGenerationHash,
        request,
        receipt: null,
        resolution: null,
        handoff: null,
        stagedCheckpoint: {
          claims: checkpoint.claims.filter((row) => stage === InferenceStage.BaseStart || row.stage === stage),
          terminals: checkpoint.terminals.filter(
            (row) => (stage === InferenceStage.BaseStart || row.stage === stage) && (row.stage !== stage || completed),
          ),
          skips: [],
        },
      },
      inferenceExpenseRateCard,
      stage,
    ),
  )
}
const expectFailure = async <A, E>(operation: Effect.Effect<A, E>, message: string) => {
  const exit = await Effect.runPromiseExit(operation)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(message)
}
const memoryLedger = (initialTimestamp = 0n) => {
  const accounts = new Map<bigint, LedgerAccountRecord>()
  const transfers = new Map<bigint, LedgerTransferRecord>()
  const history = new Map<bigint, LedgerAccountBalance[]>()
  let timestamp = initialTimestamp
  let loseAck = false
  const match = (record: LedgerAccountRecord | LedgerTransferRecord, filter: LedgerQueryFilter) =>
    record.ledger === filter.ledger &&
    record.timestamp >= filter.timestamp_min &&
    (filter.timestamp_max === 0n || record.timestamp <= filter.timestamp_max) &&
    (filter.user_data_128 === 0n || record.user_data_128 === filter.user_data_128) &&
    (filter.user_data_64 === 0n || record.user_data_64 === filter.user_data_64) &&
    (filter.user_data_32 === 0 || record.user_data_32 === filter.user_data_32) &&
    (filter.code === 0 || record.code === filter.code)
  const native: TigerBeetleClient = {
    createAccounts: async (batch) =>
      batch.map((account) => {
        const existing = accounts.has(account.id)
        if (!existing) accounts.set(account.id, { ...account, timestamp: ++timestamp })
        return {
          outcome: existing ? 'exists' : 'created',
          status: existing ? CreateAccountStatus.exists : CreateAccountStatus.created,
          timestamp,
        }
      }),
    createTransfers: async (batch) => {
      const results = batch.map((transfer) => {
        const existing = transfers.has(transfer.id)
        if (!existing) {
          const debit = accounts.get(transfer.debit_account_id)
          const credit = accounts.get(transfer.credit_account_id)
          if (debit === undefined || credit === undefined) throw new Error('synthetic missing account')
          accounts.set(debit.id, { ...debit, debits_posted: debit.debits_posted + transfer.amount })
          accounts.set(credit.id, { ...credit, credits_posted: credit.credits_posted + transfer.amount })
          transfers.set(transfer.id, { ...transfer, timestamp: ++timestamp })
          for (const id of [debit.id, credit.id]) {
            const updated = accounts.get(id)
            if (updated === undefined) throw new Error('synthetic account is absent')
            const balances = history.get(id) ?? []
            balances.push({ ...updated, timestamp })
            history.set(id, balances)
          }
        }
        return {
          outcome: existing ? ('exists' as const) : ('created' as const),
          status: existing ? CreateTransferStatus.exists : CreateTransferStatus.created,
          timestamp,
        }
      })
      if (loseAck) {
        loseAck = false
        throw new Error('synthetic acknowledgement lost after commit')
      }
      return results
    },
    lookupAccounts: async (ids) =>
      ids.flatMap((id) => {
        const value = accounts.get(id)
        return value === undefined ? [] : [value]
      }),
    lookupTransfers: async (ids) =>
      ids.flatMap((id) => {
        const value = transfers.get(id)
        return value === undefined ? [] : [value]
      }),
    queryAccounts: async (filter) =>
      [...accounts.values()].filter((account) => match(account, filter)).slice(0, filter.limit),
    queryTransfers: async (filter) =>
      [...transfers.values()].filter((transfer) => match(transfer, filter)).slice(0, filter.limit),
    getAccountTransfers: async (filter) => {
      const found = [...transfers.values()]
        .filter(
          (row) =>
            (((filter.flags & LedgerAccountFilterFlag.Debits) !== 0 && row.debit_account_id === filter.account_id) ||
              ((filter.flags & LedgerAccountFilterFlag.Credits) !== 0 &&
                row.credit_account_id === filter.account_id)) &&
            row.timestamp >= filter.timestamp_min &&
            (filter.timestamp_max === 0n || row.timestamp <= filter.timestamp_max),
        )
        .toSorted((a, b) => (a.timestamp < b.timestamp ? -1 : 1))
      return ((filter.flags & LedgerAccountFilterFlag.Reversed) !== 0 ? found.reverse() : found).slice(0, filter.limit)
    },
    getAccountBalances: async (filter) => {
      const found = (history.get(filter.account_id) ?? []).filter(
        (row) =>
          row.timestamp >= filter.timestamp_min &&
          (filter.timestamp_max === 0n || row.timestamp <= filter.timestamp_max),
      )
      return ((filter.flags & LedgerAccountFilterFlag.Reversed) !== 0 ? found.toReversed() : found).slice(
        0,
        filter.limit,
      )
    },
    destroy: () => undefined,
  }
  const client: TigerBeetleRequestClient = {
    request: (operation, execute) =>
      Effect.tryPromise({
        try: () => execute(native),
        catch: (cause) => new TigerBeetleTransportError(operation, 'synthetic ledger failure', cause),
      }),
  }
  return {
    native,
    client,
    accounts,
    transfers,
    loseNextAck: () => {
      loseAck = true
    },
  }
}

describe('inference expense TigerBeetle posting and reconciliation', () => {
  test('reconciles a complete native expense prefix beyond ten thousand quotes', async () => {
    const quotes = Array.from({ length: 10_002 }, (_, index) =>
      Result.getOrThrow(
        makeInferenceExpenseQuote(
          expenseSourceFixture({ observedAt: new Date(index).toISOString() }),
          expenseRateFixture,
        ),
      ),
    )
    const expected = Result.getOrThrow(buildInferenceExpensePlan(quotes))
    const ledger = memoryLedger(59_000_000_000n)
    await Effect.runPromise(postInferenceExpenses(ledger.client, expected))
    const boundedClient: TigerBeetleRequestClient = {
      request: (operation, execute) =>
        ledger.client.request(operation, (active) =>
          execute({
            ...active,
            lookupTransfers: async (ids) => {
              expect(ids.length).toBeLessThanOrEqual(inferenceExpenseBatchSize)
              return active.lookupTransfers(ids)
            },
          }),
        ),
    }
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(boundedClient, snapshot(quotes), Effect.succeed(rows(quotes))),
    )
    expect(report.exactLedgerPrefix).toBe(true)
    expect(report.verifiedSessionTransferCount).toBe(quotes.length)
    expect(report.transferCount).toBe(quotes.length)
    expect(report.knownEstimatedCostPicoUsd).toBe(
      expected.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n).toString(),
    )
  }, 30_000)

  test('reconciles both provider stages as separate expenses for the same entry request', async () => {
    const request = entryEvaluationRequestFixture()
    const completion = entryCompletionFixture(request)
    const receipt = Result.getOrThrow(
      makeConditionalEvaluationReceipt(request, {
        startedAt: request.observedAt,
        completedAt: request.observedAt,
        outcome: { status: JevOutcome.Completed, completion },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(request, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: request.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    const quotes = Result.getOrThrow(
      makeInferenceExpenseQuotes(
        {
          accountId: 'stage-expense-ledger-test',
          sessionDate: '2026-10-25',
          asOf: request.expiresAt,
          requestId: request.requestId,
          cycleId: request.cycleId,
          authorityGenerationHash: request.authorityGenerationHash,
          request,
          receipt,
          resolution,
          handoff: completion.handoff,
        },
        inferenceExpenseRateCard,
      ),
    )
    const first = quotes[0]
    if (first === undefined) throw new Error('Missing staged expense')
    const records = quotes.map((quote) => ({ quote, verifiedAt: request.expiresAt }))
    const captured = {
      evidence: {
        accountBindingHash: first.accountBindingHash,
        sessionDate: first.sessionDate,
        asOf: request.expiresAt,
      },
      quotes: records,
    }
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan(quotes))))
    const report = await Effect.runPromise(readInferenceExpenseLedger(ledger.client, captured, Effect.succeed(records)))
    expect(report.quotedRequestCount).toBe(2)
    expect(report.claimedRequestCount).toBe(1)
    expect(report.gapRequestCount).toBe(0)
    expect(report.transferCount).toBe(2)
    expect(report.knownEstimatedCostPicoUsd).toBe('18400000')
    expect(report.exactLedgerPrefix).toBe(true)
  })
  for (const stage of [InferenceStage.Chart, InferenceStage.BaseStart] as const) {
    for (const reversed of [false, true]) {
      test(`counts a priced ${stage} terminal after its pending quote in ${reversed ? 'reverse' : 'forward'} order`, async () => {
        const pending = stagedExpenseQuote(stage, false)
        const priced = stagedExpenseQuote(stage, true)
        const estimatedCost = priced.line.estimatedCostPicoUsd
        if (estimatedCost === null) throw new Error('Expected a priced stage terminal')
        expect(pending.line.usageStatus).toBe(InferenceUsageStatus.Unknown)
        expect(pending.line.receiptHash).toBeNull()
        expect(priced.line.receiptHash).toBeNull()
        const quotes = reversed ? [priced, pending] : [pending, priced]
        const ledger = memoryLedger()
        await Effect.runPromise(
          postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan(quotes))),
        )
        const report = await Effect.runPromise(
          readInferenceExpenseLedger(
            ledger.client,
            snapshot(quotes, '2026-10-25T08:00:00.000Z'),
            Effect.succeed(rows(quotes)),
          ),
        )
        expect(report.quotedRequestCount).toBe(1)
        expect(report.claimedRequestCount).toBe(1)
        expect(report.pricedRequestCount).toBe(1)
        expect(report.gapRequestCount).toBe(0)
        expect(report.transferCount).toBe(1)
        expect(report.knownEstimatedCostPicoUsd).toBe(estimatedCost)
      })
    }
  }

  test('keeps an unknown provider stage explicit when another stage is priced', async () => {
    const quotes = [
      stagedExpenseQuote(InferenceStage.Chart, false),
      stagedExpenseQuote(InferenceStage.BaseStart, false),
      stagedExpenseQuote(InferenceStage.Chart, true),
    ]
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan(quotes))))
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(
        ledger.client,
        snapshot(quotes, '2026-10-25T08:00:00.000Z'),
        Effect.succeed(rows(quotes)),
      ),
    )
    expect(report.quotedRequestCount).toBe(2)
    expect(report.claimedRequestCount).toBe(1)
    expect(report.pricedRequestCount).toBe(1)
    expect(report.gapRequestCount).toBe(1)
    expect(report.transferCount).toBe(1)
  })

  test('does not resolve a captured pending stage from a later priced owner quote', async () => {
    const pending = stagedExpenseQuote(InferenceStage.Chart, false)
    const priced = stagedExpenseQuote(InferenceStage.Chart, true)
    const current = [pending, priced]
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan(current))))
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(
        ledger.client,
        snapshot([pending], '2026-10-25T08:00:00.000Z'),
        Effect.succeed(rows(current)),
      ),
    )
    expect(report.quotedRequestCount).toBe(1)
    expect(report.pricedRequestCount).toBe(0)
    expect(report.gapRequestCount).toBe(1)
    expect(report.verifiedSessionTransferCount).toBe(1)
    expect(report.transferCount).toBe(0)
    expect(report.knownEstimatedCostPicoUsd).toBe('0')
  })

  test('counts proven non-dispatch as priced with zero cost and no transfer', async () => {
    const skipped = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture({ notDispatched: true }), expenseRateFixture),
    )
    expect(skipped.line.usageStatus).toBe(InferenceUsageStatus.NotDispatched)
    const ledger = memoryLedger()
    await Effect.runPromise(
      postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan([skipped]))),
    )
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([skipped]), Effect.succeed(rows([skipped]))),
    )
    expect(report.quotedRequestCount).toBe(1)
    expect(report.pricedRequestCount).toBe(1)
    expect(report.gapRequestCount).toBe(0)
    expect(report.transferCount).toBe(0)
    expect(report.knownEstimatedCostPicoUsd).toBe('0')
  })

  test('reports a captured quote set while later valid requests extend the session ledger', async () => {
    const ledger = memoryLedger()
    const later = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), expenseRateFixture))
    await Effect.runPromise(
      postInferenceExpenses(ledger.client, Result.getOrThrow(buildInferenceExpensePlan([quote, later]))),
    )
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote, later]))),
    )
    expect(report.transferCount).toBe(1)
    expect(report.knownEstimatedCostPicoUsd).toBe('42000')
    expect(report.verifiedSessionTransferCount).toBe(2)
    expect(report.sourceAsOf).toBe(snapshot([quote]).evidence.asOf)
    expect(report.ledgerTimestampMax).toBe('4')
  })

  test('pins transfers and historical balances while a valid charge commits during the read', async () => {
    const ledger = memoryLedger()
    const later = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), expenseRateFixture))
    const laterPlan = Result.getOrThrow(buildInferenceExpensePlan([later]))
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const query = ledger.native.queryTransfers
    Object.assign(ledger.native, {
      queryTransfers: async (filter: LedgerQueryFilter) => {
        const page = await query(filter)
        await ledger.native.createTransfers(laterPlan.transfers)
        return page
      },
    })
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote, later]))),
    )
    expect(ledger.transfers.size).toBe(2)
    expect(report.ledgerTimestampMax).toBe('3')
    expect(report.verifiedSessionTransferCount).toBe(1)
    expect(report.transferCount).toBe(1)
    expect(report.knownEstimatedCostPicoUsd).toBe('42000')
  })

  test('rejects a charge hidden under another scope through native account balance history', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const original = plan.transfers[0]
    if (original === undefined) throw new Error('synthetic transfer is absent')
    await ledger.native.createTransfers([
      { ...original, id: original.id + 1n, user_data_64: original.user_data_64 + 1n },
    ])
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'balances differ',
    )
  })

  test('rejects a missing acknowledged transfer and a changed owner record', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const original = [...ledger.transfers.values()][0]
    if (original === undefined) throw new Error('synthetic transfer is absent')
    ledger.transfers.delete(original.id)
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'set mismatch',
    )
    ledger.transfers.set(original.id, { ...original, amount: original.amount + 1n })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'does not match',
    )
  })

  test('retains a pending quote as unverified when it has not reached the native ledger', async () => {
    const ledger = memoryLedger()
    const pending = [{ quote, verifiedAt: null }]
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, { ...snapshot([quote]), quotes: pending }, Effect.succeed(pending)),
    )
    expect(report.transferCount).toBe(0)
    expect(report.knownEstimatedCostPicoUsd).toBe('0')
    expect(report.quotedRequestCount).toBe(1)
  })

  test('rejects an acknowledged zero-price quote whose accounts are absent', async () => {
    const ledger = memoryLedger()
    const free = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture({ inputTokens: 0 }), expenseRateFixture),
    )
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([free]), Effect.succeed(rows([free]))),
      'set mismatch',
    )
  })

  test('rejects unordered and oversized native transfer pages', async () => {
    for (const oversized of [false, true]) {
      const ledger = memoryLedger()
      await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
      const original = [...ledger.transfers.values()][0]
      if (original === undefined) throw new Error('synthetic transfer is absent')
      Object.assign(ledger.native, {
        queryTransfers: async (filter: LedgerQueryFilter) =>
          Array.from({ length: oversized ? filter.limit + 1 : 2 }, () => original),
      })
      await expectFailure(
        readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
        oversized ? 'requested page size' : 'strictly increasing timestamps',
      )
    }
  })

  test('rejects a native transfer beyond the pinned ledger head', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const original = [...ledger.transfers.values()][0]
    if (original === undefined) throw new Error('synthetic transfer is absent')
    Object.assign(ledger.native, {
      queryTransfers: async () => [{ ...original, timestamp: original.timestamp + 1n }],
    })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'after its pinned timestamp',
    )
  })

  test('recovers a committed transfer with a lost acknowledgement before marking the quote verified', async () => {
    const ledger = memoryLedger()
    let verified = false
    const store = {
      newSources: Effect.succeed([]),
      freeze: () => Effect.void,
      pending: Effect.sync(() => (verified ? [] : [quote])),
      settleExpiredTerminalBatches: Effect.succeed({ candidates: 0, sealed: 0, pending: 0, failed: 0 }),
      settleExpiredInferenceWork: Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
      acknowledge: () =>
        Effect.sync(() => {
          verified = true
        }),
      session: () => Effect.succeed([{ quote, verifiedAt: null }]),
    }
    ledger.loseNextAck()
    await expectFailure(runInferenceExpensePass(store, ledger.client), 'synthetic ledger failure')
    expect(verified).toBe(false)
    expect(ledger.transfers.size).toBe(1)
    await Effect.runPromise(runInferenceExpensePass(store, ledger.client))
    expect(verified).toBe(true)
    expect(ledger.transfers.size).toBe(1)
    const result = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
    )
    expect(result.knownEstimatedCostPicoUsd).toBe('42000')
    expect(result.exactLedgerPrefix).toBe(true)
    expect(result.invoiceReconciled).toBe(false)
  })

  test('replays posting and also recovers a PostgreSQL verification acknowledgement failure', async () => {
    const ledger = memoryLedger()
    let attempts = 0
    const store = {
      newSources: Effect.succeed([]),
      freeze: () => Effect.void,
      pending: Effect.succeed([quote]),
      settleExpiredTerminalBatches: Effect.succeed({ candidates: 0, sealed: 0, pending: 0, failed: 0 }),
      settleExpiredInferenceWork: Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
      acknowledge: () =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SqlError({
                  reason: new ConnectionError({
                    cause: new Error('synthetic PostgreSQL acknowledgement lost'),
                    message: 'synthetic PostgreSQL acknowledgement lost',
                    operation: 'verify inference expense',
                  }),
                }),
              )
            : Effect.void,
        ),
      session: () => Effect.succeed([{ quote, verifiedAt: null }]),
    }
    await expectFailure(runInferenceExpensePass(store, ledger.client), 'synthetic PostgreSQL acknowledgement lost')
    await Effect.runPromise(runInferenceExpensePass(store, ledger.client))
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    expect(ledger.transfers.size).toBe(1)
    expect([...ledger.accounts.values()].find((account) => account.code === 510)?.debits_posted).toBe(42000n)
  })

  test('rejects an existing conflicting transfer and leaves the quote pending', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    for (const [id, transfer] of ledger.transfers)
      ledger.transfers.set(id, { ...transfer, amount: transfer.amount + 1n })
    await expectFailure(postInferenceExpenses(ledger.client, plan), 'does not match')
    expect(ledger.transfers.size).toBe(1)
  })

  test('reads the entire scoped set and rejects extra records and changed balances', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const original = [...ledger.transfers.values()][0]
    if (original === undefined) throw new Error('synthetic transfer is absent')
    ledger.transfers.set(original.id + 1n, {
      ...original,
      id: original.id + 1n,
      timestamp: original.timestamp + 1n,
      code: 2,
      user_data_32: 3,
    })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'set mismatch',
    )
    ledger.transfers.delete(original.id + 1n)
    for (const [id, account] of ledger.accounts)
      if (account.code === 510) ledger.accounts.set(id, { ...account, debits_posted: account.debits_posted + 1n })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote]))),
      'balances differ',
    )
  })

  test('keeps gap coverage explicit even when there are no ledger transfers', async () => {
    const ledger = memoryLedger()
    const gap = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture({ missing: true }), expenseRateFixture),
    )
    const result = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([gap]), Effect.succeed(rows([gap]))),
    )
    expect(result.gapRequestCount).toBe(1)
    expect(result.pricedRequestCount).toBe(0)
    expect(result.knownEstimatedCostPicoUsd).toBe('0')
    expect(result.invoiceReconciled).toBe(false)
  })

  test('revalidates current quotes mutated in place after the pre-IO snapshot', async () => {
    const ledger = memoryLedger()
    const mutableQuote = structuredClone(quote)
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const readCurrent = Effect.sync(() => {
      Object.assign(mutableQuote.line, { estimatedCostPicoUsd: '999999' })
      return [{ quote: mutableQuote, verifiedAt: '1970-01-01T00:01:00.000Z' }]
    })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([mutableQuote]), readCurrent),
      'Frozen inference expense quote hash differs',
    )
  })

  test('preserves source acknowledged verification when snapshot rows are mutated during ledger read', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    const original = [...ledger.transfers.values()][0]
    if (original === undefined) throw new Error('synthetic transfer is absent')
    ledger.transfers.delete(original.id)
    const capturedRows = [{ quote: structuredClone(quote), verifiedAt: '1970-01-01T00:01:00.000Z' as string | null }]
    const capturedSnapshot = {
      evidence: {
        accountBindingHash: quote.accountBindingHash,
        sessionDate: quote.sessionDate,
        asOf: '1970-01-01T00:02:00.000Z',
      },
      quotes: capturedRows,
    }
    const queryAccounts = ledger.native.queryAccounts
    Object.assign(ledger.native, {
      queryAccounts: async (filter: LedgerQueryFilter) => {
        capturedRows[0]!.verifiedAt = null
        capturedRows.length = 0
        return queryAccounts(filter)
      },
    })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, capturedSnapshot, Effect.succeed(rows([quote]))),
      'set mismatch',
    )
  })

  test('rejects tampered, accessor, non-enumerable, and duplicate-tampered current quotes sharing quoteHash', async () => {
    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))

    const tamperCost = (target: InferenceExpenseQuote, estimatedCostPicoUsd: string): InferenceExpenseQuote => {
      const copy = structuredClone(target)
      Object.assign(copy.line, { estimatedCostPicoUsd })
      return copy
    }

    const tampered = tamperCost(quote, '1')
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([tampered]))),
      'Frozen inference expense quote hash differs',
    )

    let getterReads = 0
    const withGetter = structuredClone(quote)
    Object.defineProperty(withGetter.line, 'estimatedCostPicoUsd', {
      enumerable: true,
      configurable: true,
      get: () => {
        getterReads += 1
        return '999999'
      },
    })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([withGetter]))),
      'Frozen inference expense quote hash differs',
    )
    expect(getterReads).toBe(1)

    const withNonEnumerable = structuredClone(quote)
    Object.defineProperty(withNonEnumerable, 'extra', { value: 1, enumerable: false })
    const nonEnumerableReport = await Effect.runPromise(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([withNonEnumerable]))),
    )
    expect(nonEnumerableReport.transferCount).toBe(1)
    expect(nonEnumerableReport.knownEstimatedCostPicoUsd).toBe('42000')

    const tamperedNonEnumerable = tamperCost(quote, '1')
    Object.defineProperty(tamperedNonEnumerable, 'extra', { value: 1, enumerable: false })
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([tamperedNonEnumerable]))),
      'Frozen inference expense quote hash differs',
    )

    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote, tampered]))),
      'Frozen inference expense quote hash differs',
    )
  })

  test('handles newly verified late transfers and rejects unposted newly verified quotes', async () => {
    const second = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), expenseRateFixture))
    const secondPlan = Result.getOrThrow(buildInferenceExpensePlan([second]))
    const sourceRows = [
      { quote, verifiedAt: '1970-01-01T00:01:00.000Z' },
      { quote: second, verifiedAt: null },
    ]
    const currentRows = rows([quote, second])
    const captured = {
      evidence: {
        accountBindingHash: quote.accountBindingHash,
        sessionDate: quote.sessionDate,
        asOf: '1970-01-01T00:02:00.000Z',
      },
      quotes: sourceRows,
    }

    const unpostedLedger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(unpostedLedger.client, plan))
    await expectFailure(
      readInferenceExpenseLedger(unpostedLedger.client, captured, Effect.succeed(currentRows)),
      'set mismatch',
    )

    const racingLedger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(racingLedger.client, plan))
    const queryTransfers = racingLedger.native.queryTransfers
    Object.assign(racingLedger.native, {
      queryTransfers: async (filter: LedgerQueryFilter) => {
        const page = await queryTransfers(filter)
        await racingLedger.native.createTransfers(secondPlan.transfers)
        return page
      },
    })
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(racingLedger.client, captured, Effect.succeed(currentRows)),
    )
    expect(report.verifiedSessionTransferCount).toBe(1)
    expect(report.transferCount).toBe(1)
    expect(report.knownEstimatedCostPicoUsd).toBe('42000')
  })

  test('revalidates flipped verification masks across identical quotes', async () => {
    const second = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), expenseRateFixture))
    const secondPlan = Result.getOrThrow(buildInferenceExpensePlan([second]))
    const sourceRows = [
      { quote, verifiedAt: '1970-01-01T00:01:00.000Z' },
      { quote: second, verifiedAt: null },
    ]
    const flippedRows = [
      { quote, verifiedAt: null },
      { quote: second, verifiedAt: '1970-01-01T00:01:00.000Z' },
    ]
    const captured = {
      evidence: {
        accountBindingHash: quote.accountBindingHash,
        sessionDate: quote.sessionDate,
        asOf: '1970-01-01T00:02:00.000Z',
      },
      quotes: sourceRows,
    }

    const onlyFirst = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(onlyFirst.client, plan))
    await expectFailure(
      readInferenceExpenseLedger(onlyFirst.client, captured, Effect.succeed(flippedRows)),
      'set mismatch',
    )

    const onlySecond = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(onlySecond.client, secondPlan))
    await expectFailure(
      readInferenceExpenseLedger(onlySecond.client, captured, Effect.succeed(flippedRows)),
      'set mismatch',
    )

    const both = memoryLedger()
    await Effect.runPromise(
      postInferenceExpenses(both.client, Result.getOrThrow(buildInferenceExpensePlan([quote, second]))),
    )
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(both.client, captured, Effect.succeed(flippedRows)),
    )
    expect(report.verifiedSessionTransferCount).toBe(2)
    expect(report.transferCount).toBe(2)
    expect(report.knownEstimatedCostPicoUsd).toBe('84000')
  })

  test('rejects an unverified source quote promoted to verified while absent from the ledger', async () => {
    const ledger = memoryLedger()
    const captured = { ...snapshot([quote]), quotes: [{ quote, verifiedAt: null }] }
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, captured, Effect.succeed(rows([quote]))),
      'set mismatch',
    )
  })

  test('validates supplemented and reordered current rows without weakening checks', async () => {
    const second = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), expenseRateFixture))
    const tamperedSecond = structuredClone(second)
    Object.assign(tamperedSecond.line, { estimatedCostPicoUsd: '1' })

    const ledger = memoryLedger()
    await Effect.runPromise(postInferenceExpenses(ledger.client, plan))
    await expectFailure(
      readInferenceExpenseLedger(ledger.client, snapshot([quote]), Effect.succeed(rows([quote, tamperedSecond]))),
      'Frozen inference expense quote hash differs',
    )

    const supplementedReport = await Effect.runPromise(
      readInferenceExpenseLedger(
        ledger.client,
        snapshot([quote]),
        Effect.succeed([
          { quote, verifiedAt: '1970-01-01T00:01:00.000Z' },
          { quote: second, verifiedAt: null },
        ]),
      ),
    )
    expect(supplementedReport.transferCount).toBe(1)
    expect(supplementedReport.verifiedSessionTransferCount).toBe(1)
    expect(supplementedReport.knownEstimatedCostPicoUsd).toBe('42000')

    const bothLedger = memoryLedger()
    await Effect.runPromise(
      postInferenceExpenses(bothLedger.client, Result.getOrThrow(buildInferenceExpensePlan([quote, second]))),
    )
    const reorderedReport = await Effect.runPromise(
      readInferenceExpenseLedger(bothLedger.client, snapshot([quote, second]), Effect.succeed(rows([second, quote]))),
    )
    expect(reorderedReport.transferCount).toBe(2)
    expect(reorderedReport.verifiedSessionTransferCount).toBe(2)
    expect(reorderedReport.knownEstimatedCostPicoUsd).toBe('84000')

    await expectFailure(
      readInferenceExpenseLedger(
        bothLedger.client,
        snapshot([quote, second]),
        Effect.succeed(rows([tamperedSecond, quote])),
      ),
      'Frozen inference expense quote hash differs',
    )
  })

  test('verifies a mixed zero-price acknowledged quote alongside a priced unverified quote', async () => {
    const free = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture({ key: 'c', inputTokens: 0 }), expenseRateFixture),
    )
    const mixedRows = [
      { quote: free, verifiedAt: '1970-01-01T00:01:00.000Z' },
      { quote, verifiedAt: null },
    ]
    const captured = {
      evidence: {
        accountBindingHash: quote.accountBindingHash,
        sessionDate: quote.sessionDate,
        asOf: '1970-01-01T00:02:00.000Z',
      },
      quotes: mixedRows,
    }

    const emptyLedger = memoryLedger()
    await expectFailure(
      readInferenceExpenseLedger(emptyLedger.client, captured, Effect.succeed(mixedRows)),
      'set mismatch',
    )

    const fundedLedger = memoryLedger()
    await Effect.runPromise(
      postInferenceExpenses(fundedLedger.client, Result.getOrThrow(buildInferenceExpensePlan([free]))),
    )
    const report = await Effect.runPromise(
      readInferenceExpenseLedger(fundedLedger.client, captured, Effect.succeed(mixedRows)),
    )
    expect(report.quotedRequestCount).toBe(2)
    expect(report.pricedRequestCount).toBe(2)
    expect(report.transferCount).toBe(0)
    expect(report.verifiedSessionTransferCount).toBe(0)
    expect(report.knownEstimatedCostPicoUsd).toBe('0')
  })
})
