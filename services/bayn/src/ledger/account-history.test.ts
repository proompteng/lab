import assert from 'node:assert/strict'

import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { createClient, CreateAccountStatus, CreateTransferStatus } from 'tigerbeetle-node'

import { prepareAccounting } from '../accounting/domain'
import { OrderSide, type Fill } from '../execution/contracts'
import { readForwardPerformanceLedger } from '../forward-performance/tigerbeetle'
import { Journal, JournalLive } from '../ledger'
import { LEDGER_BATCH_MAX, type LedgerPlan, type LedgerQueryFilter } from '../ledger-plan'
import type { JournalDependencies, TigerBeetleClient } from '../tigerbeetle-client'
import { readLedgerRecords } from './account-read'
import { assembleAccountPlan } from './decisions'

const accountId = 'cumulative-account'
const config = {
  operationTimeoutMs: 1_000,
  tigerBeetle: { clusterId: 2_001n, replicaAddresses: ['3000'], ledger: 7_001 },
}

const success = <A, E>(value: Result.Result<A, E>): A => {
  assert(Result.isSuccess(value), Result.isFailure(value) ? String(value.failure) : undefined)
  return value.success
}

const history = () => {
  const plans: LedgerPlan[] = []
  for (let index = 0; index < 2_100; index += 1) {
    for (const side of [OrderSide.Buy, OrderSide.Sell]) {
      const identity = `${index}-${side}`
      const fill: Fill = {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: identity,
        brokerOrderId: `broker-${identity}`,
        clientOrderId: `client-${identity}`,
        symbol: 'NVDA',
        side,
        quantityAtoms: '1000000000',
        priceAtoms: side === OrderSide.Buy ? '100000000000' : '110000000000',
        feeMicros: '100',
        occurredAt: '2026-09-18T15:30:00.000Z',
      }
      plans.push(
        success(
          prepareAccounting(
            (index * 2 + (side === OrderSide.Buy ? 1 : 2)).toString(16).padStart(64, '0'),
            fill,
            side === OrderSide.Buy
              ? { quantityAtoms: '0', costMicros: '0' }
              : { quantityAtoms: '1000000000', costMicros: '100000000' },
            config.tigerBeetle.ledger,
          ),
        ).ledger,
      )
    }
  }
  const plan = success(assembleAccountPlan(accountId, plans))
  const accounts = plan.accounts.map((account, index) => ({ ...account, timestamp: BigInt(index + 1) }))
  const accountsById = new Map(accounts.map((account) => [account.id, account]))
  const transfers = plan.transfers.map((transfer, index) => ({ ...transfer, timestamp: BigInt(index + 1) }))
  for (const transfer of transfers) {
    const debit = accountsById.get(transfer.debit_account_id)
    const credit = accountsById.get(transfer.credit_account_id)
    assert(debit !== undefined && credit !== undefined)
    debit.debits_posted += transfer.amount
    credit.credits_posted += transfer.amount
  }
  return { plan, plans, accounts, transfers }
}

const fixture = history()

const queryPage = <A extends { readonly timestamp: bigint }>(records: readonly A[], filter: LedgerQueryFilter) => {
  expect(filter.limit).toBeGreaterThan(0)
  expect(filter.limit).toBeLessThanOrEqual(LEDGER_BATCH_MAX)
  return records.filter((record) => record.timestamp >= filter.timestamp_min).slice(0, filter.limit)
}

const reader = (overrides: Partial<TigerBeetleClient> = {}) => {
  const queries: LedgerQueryFilter[] = []
  let closed = 0
  const dependencies: JournalDependencies = {
    resolveReplicaAddresses: () => Effect.succeed(['3000']),
    createClient: () => ({
      createAccounts: async () => {
        throw new Error('read-only verification must not post accounts')
      },
      createTransfers: async () => {
        throw new Error('read-only verification must not post transfers')
      },
      lookupAccounts: async () => [],
      lookupTransfers: async () => [],
      queryAccounts: async (filter) => queryPage(fixture.accounts, filter),
      queryTransfers: async (filter) => {
        queries.push(filter)
        return queryPage(fixture.transfers, filter)
      },
      getAccountTransfers: async () => {
        throw new Error('unexpected account transfer history read')
      },
      getAccountBalances: async () => {
        throw new Error('unexpected account balance history read')
      },
      destroy: () => {
        closed += 1
      },
      ...overrides,
    }),
  }
  return { dependencies, queries, closed: () => closed }
}

const verify = (dependencies: JournalDependencies) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    return yield* journal.verifyAccount(accountId, fixture.plans)
  }).pipe(Effect.provide(JournalLive(config, dependencies)))

describe('cumulative account history', () => {
  test('reads both exact sets concurrently with one extra slot and no trailing requests', async () => {
    const plan = { ...fixture.plan, transfers: fixture.plan.transfers.slice(0, 1) }
    const [transfer] = fixture.transfers
    assert(transfer !== undefined)
    const accounts = fixture.accounts.map((account) => ({
      ...account,
      debits_posted: account.id === transfer.debit_account_id ? transfer.amount : 0n,
      credits_posted: account.id === transfer.credit_account_id ? transfer.amount : 0n,
    }))
    const requests: string[] = []
    const started = Promise.withResolvers<void>()
    const start = (kind: string) => {
      requests.push(kind)
      if (requests.length === 2) started.resolve()
      return started.promise
    }
    const target = reader({
      queryAccounts: async (filter) => {
        await start('accounts')
        expect(filter.limit).toBe(accounts.length + 1)
        return queryPage(accounts, filter)
      },
      queryTransfers: async (filter) => {
        await start('transfers')
        expect(filter.limit).toBe(plan.transfers.length + 1)
        return queryPage([transfer], filter)
      },
    })
    const exact = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Journal).verifyAccount(accountId, [plan])
      }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
    )
    expect(exact).toBe(true)
    expect(requests.sort()).toEqual(['accounts', 'transfers'])
  })

  test.skipIf(process.env['BAYN_TEST_TIGERBEETLE_ADDRESS'] === undefined)(
    'reconciles cumulative history through the pinned TigerBeetle server',
    async () => {
      const address = process.env['BAYN_TEST_TIGERBEETLE_ADDRESS']
      assert(address !== undefined && /^127\.0\.0\.1:[0-9]{1,5}$/.test(address), 'use an isolated loopback test server')
      const client = createClient({ cluster_id: config.tigerBeetle.clusterId, replica_addresses: [address] })
      try {
        const accounts = await client.createAccounts([...fixture.plan.accounts])
        expect(
          accounts.every(
            (result) => result.status === CreateAccountStatus.created || result.status === CreateAccountStatus.exists,
          ),
        ).toBe(true)
        for (let offset = 0; offset < fixture.plan.transfers.length; offset += 128) {
          const transfers = await client.createTransfers(fixture.plan.transfers.slice(offset, offset + 128))
          expect(
            transfers.every(
              (result) =>
                result.status === CreateTransferStatus.created || result.status === CreateTransferStatus.exists,
            ),
          ).toBe(true)
        }
      } finally {
        client.destroy()
      }
      const liveConfig = { ...config, tigerBeetle: { ...config.tigerBeetle, replicaAddresses: [address] } }
      const verifyLive = Effect.gen(function* () {
        const journal = yield* Journal
        const verify = journal.verifyAccount(accountId, fixture.plans)
        expect(yield* verify).toBe(true)
        expect(yield* Effect.all([verify, verify], { concurrency: 2 })).toEqual([true, true])
      }).pipe(Effect.provide(JournalLive(liveConfig)))
      await Effect.runPromise(verifyLive)
      await Effect.runPromise(verifyLive)
      const evidence = await Effect.runPromise(
        Effect.scoped(readForwardPerformanceLedger(liveConfig, accountId, fixture.plans)),
      )
      expect(evidence.ledgerExact).toBe(true)
      expect(evidence.totals.brokerExecutionFeesMicros).toBe('420000')
    },
    15_000,
  )

  test('a replacement TigerBeetle client must reverify history even when its anchor and balances match', async () => {
    const original = reader({
      lookupAccounts: async () => {
        throw new Error('connection lost')
      },
    })
    const replaced = fixture.transfers.map((transfer, index) =>
      index === 0 ? { ...transfer, code: transfer.code + 1 } : transfer,
    )
    const replacement = reader({
      queryTransfers: async (filter) => {
        replacement.queries.push(filter)
        return queryPage(replaced, filter)
      },
    })
    let connections = 0
    const dependencies: JournalDependencies = {
      ...original.dependencies,
      createClient: (options) => (connections++ === 0 ? original : replacement).dependencies.createClient(options),
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* Journal
        expect(yield* journal.verifyAccount(accountId, fixture.plans)).toBe(true)
        yield* journal.check.pipe(Effect.flip)
        expect(original.closed()).toBe(1)
        expect(yield* journal.verifyAccount(accountId, fixture.plans)).toBe(false)
        expect(replacement.queries[0]?.timestamp_min).toBe(1n)
      }).pipe(Effect.provide(JournalLive(config, dependencies))),
    )
  })

  test.each(['cold', 'warm'] as const)(
    'a %s verification cannot span concurrent client invalidation',
    async (state) => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let pause = false
      const target = reader({
        lookupAccounts: async () => {
          throw new Error('connection lost')
        },
        queryTransfers: async (filter) => {
          if (pause) {
            entered.resolve()
            await release.promise
          }
          target.queries.push(filter)
          return queryPage(fixture.transfers, filter)
        },
      })

      await Effect.runPromise(
        Effect.gen(function* () {
          const journal = yield* Journal
          if (state === 'warm') expect(yield* journal.verifyAccount(accountId, fixture.plans)).toBe(true)
          pause = true
          const [error] = yield* Effect.all(
            [
              journal.verifyAccount(accountId, fixture.plans).pipe(Effect.flip),
              Effect.promise(() => entered.promise).pipe(
                Effect.andThen(journal.check.pipe(Effect.flip)),
                Effect.ensuring(Effect.sync(() => release.resolve())),
              ),
            ],
            { concurrency: 2 },
          )
          expect(error).toMatchObject({ operation: 'verify-account', retryable: true })
          target.queries.length = 0
          expect(yield* journal.verifyAccount(accountId, fixture.plans)).toBe(true)
          expect(target.queries[0]?.timestamp_min).toBe(1n)
        }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
      )
    },
  )

  test('reconciles more than 10,000 transfers including fees after reopening the reader', async () => {
    expect(fixture.transfers.length).toBeGreaterThan(10_000)
    const target = reader()
    expect(await Effect.runPromise(verify(target.dependencies))).toBe(true)
    expect(target.queries.length).toBeGreaterThan(1)
    expect(target.queries[1]?.timestamp_min).toBe(BigInt(LEDGER_BATCH_MAX + 1))
    expect(target.closed()).toBe(1)
    expect(await Effect.runPromise(verify(target.dependencies))).toBe(true)
    expect(target.closed()).toBe(2)
  })

  test('forward performance reconciles the whole history and retains generation totals', async () => {
    const target = reader()
    const evidence = await Effect.runPromise(
      Effect.scoped(readForwardPerformanceLedger(config, accountId, fixture.plans, undefined, target.dependencies)),
    )
    expect(evidence).toMatchObject({
      ledgerExact: true,
      missingLedgerAccountCount: 0,
      openPositionCount: 0,
      totals: { realizedGainMicros: '21000000000', brokerExecutionFeesMicros: '420000' },
    })
  })

  test('continues when the server returns a smaller page than requested', async () => {
    const target = reader({
      queryAccounts: async (filter) => queryPage(fixture.accounts, { ...filter, limit: Math.min(2, filter.limit) }),
      queryTransfers: async (filter) => queryPage(fixture.transfers, { ...filter, limit: Math.min(500, filter.limit) }),
    })
    expect(await Effect.runPromise(verify(target.dependencies))).toBe(true)
  })

  test('probes beyond an apparently exact count after a short prefix', async () => {
    const last = fixture.transfers.at(-1)
    assert(last !== undefined)
    const extra = { ...last, id: last.id + 1n, timestamp: last.timestamp + 1n }
    const target = reader({
      queryTransfers: async (filter) =>
        queryPage([...fixture.transfers, extra], {
          ...filter,
          limit: Math.min(fixture.transfers.length / 2, filter.limit),
        }),
    })
    expect(await Effect.runPromise(verify(target.dependencies))).toBe(false)
  })

  test.each(['missing', 'duplicate', 'changed', 'extra'] as const)(
    'rejects %s transfer evidence beyond the first page',
    async (fault) => {
      const transfers = [...fixture.transfers]
      const last = transfers.at(-1)
      const first = transfers[0]
      assert(last !== undefined && first !== undefined)
      if (fault === 'missing') transfers.pop()
      if (fault === 'duplicate') transfers[transfers.length - 1] = { ...last, id: first.id }
      if (fault === 'changed') transfers[transfers.length - 1] = { ...last, amount: last.amount + 1n }
      if (fault === 'extra') transfers.push({ ...last, id: last.id + 1n, timestamp: last.timestamp + 1n })
      const target = reader({ queryTransfers: async (filter) => queryPage(transfers, filter) })
      expect(await Effect.runPromise(verify(target.dependencies))).toBe(false)
    },
  )

  test('rejects a nonadvancing second page without looping', async () => {
    let reads = 0
    const target = reader({
      queryTransfers: async (filter) => {
        reads += 1
        return queryPage(fixture.transfers, { ...filter, timestamp_min: 0n })
      },
    })
    const error = await Effect.runPromise(Effect.flip(verify(target.dependencies)))
    expect(error).toMatchObject({
      operation: 'verify-account',
      cause: { reason: 'invalid-query-page' },
    })
    expect(reads).toBe(2)
    expect(target.closed()).toBe(1)
  })

  test('propagates a later page transport failure and reopens for a complete retry', async () => {
    let unavailable = true
    const target = reader({
      queryTransfers: async (filter) => {
        if (unavailable && filter.timestamp_min > 1n) throw new Error('lost second page')
        return queryPage(fixture.transfers, filter)
      },
    })
    const error = await Effect.runPromise(Effect.flip(verify(target.dependencies)))
    expect(error).toMatchObject({ operation: 'verify-account-transfers' })
    expect(target.closed()).toBe(1)
    unavailable = false
    expect(await Effect.runPromise(verify(target.dependencies))).toBe(true)
    expect(target.closed()).toBe(2)
  })

  test('rejects duplicate expected history before querying', async () => {
    const first = fixture.plans[0]
    assert(first !== undefined)
    const target = reader()
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* Journal
        return yield* Effect.flip(journal.verifyAccount(accountId, [...fixture.plans, first]))
      }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
    )
    expect(error).toMatchObject({ cause: { reason: 'duplicate-transfer' } })
    expect(target.queries).toHaveLength(0)
  })

  test.each([LEDGER_BATCH_MAX - 1, LEDGER_BATCH_MAX, LEDGER_BATCH_MAX + 1])(
    'checks the extra-record sentinel at %d expected transfers',
    async (count) => {
      const plan = { ...fixture.plan, transfers: fixture.plan.transfers.slice(0, count) }
      const balances = new Map(plan.accounts.map((account) => [account.id, { debits: 0n, credits: 0n }]))
      for (const transfer of plan.transfers) {
        const debit = balances.get(transfer.debit_account_id)
        const credit = balances.get(transfer.credit_account_id)
        assert(debit !== undefined && credit !== undefined)
        debit.debits += transfer.amount
        credit.credits += transfer.amount
      }
      const accounts = fixture.accounts.map((account) => {
        const balance = balances.get(account.id)
        assert(balance !== undefined)
        return { ...account, debits_posted: balance.debits, credits_posted: balance.credits }
      })
      for (const extra of [false, true]) {
        const transfers = fixture.transfers.slice(0, count + (extra ? 1 : 0))
        const target = reader({
          queryAccounts: async (filter) => queryPage(accounts, filter),
          queryTransfers: async (filter) => queryPage(transfers, filter),
        })
        const exact = await Effect.runPromise(
          Effect.gen(function* () {
            return yield* (yield* Journal).verifyAccount(accountId, [plan])
          }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
        )
        expect(exact).toBe(!extra)
      }
    },
  )

  test('stops paging once a pinned timestamp_max cut is reached without an invalid trailing query', async () => {
    const records = [1n, 2n, 3n, 4n, 5n].map((timestamp) => ({ timestamp }))
    const filters: LedgerQueryFilter[] = []
    const result = await Effect.runPromise(
      readLedgerRecords(
        {
          user_data_128: 0n,
          user_data_64: 0n,
          user_data_32: 0,
          ledger: config.tigerBeetle.ledger,
          code: 0,
          timestamp_min: 0n,
          timestamp_max: 5n,
          limit: LEDGER_BATCH_MAX,
          flags: 0,
        },
        5,
        (filter) => {
          filters.push(filter)
          return Effect.succeed(
            records.filter(
              (record) => record.timestamp >= filter.timestamp_min && record.timestamp <= filter.timestamp_max,
            ),
          )
        },
      ),
    )
    expect(result).toHaveLength(5)
    expect(filters).toHaveLength(1)
    expect(filters[0]?.timestamp_min).toBe(1n)
    expect(filters[0]?.timestamp_max).toBe(5n)
  })

  test('stops paging after a short page reaches a pinned timestamp_max cut', async () => {
    const records = [1n, 2n, 3n, 4n, 5n].map((timestamp) => ({ timestamp }))
    const filters: LedgerQueryFilter[] = []
    const result = await Effect.runPromise(
      readLedgerRecords(
        {
          user_data_128: 0n,
          user_data_64: 0n,
          user_data_32: 0,
          ledger: config.tigerBeetle.ledger,
          code: 0,
          timestamp_min: 0n,
          timestamp_max: 5n,
          limit: LEDGER_BATCH_MAX,
          flags: 0,
        },
        5,
        (filter) => {
          filters.push(filter)
          const page = records.filter(
            (record) => record.timestamp >= filter.timestamp_min && record.timestamp <= filter.timestamp_max,
          )
          return Effect.succeed(page.slice(0, 3))
        },
      ),
    )
    expect(result).toHaveLength(5)
    expect(filters).toHaveLength(2)
    expect(filters[0]?.timestamp_min).toBe(1n)
    expect(filters[1]?.timestamp_min).toBe(4n)
    expect(filters[1]?.timestamp_max).toBe(5n)
  })

  test.each([
    'missing-transfer',
    'duplicate-transfer',
    'extra-transfer',
    'changed-amount',
    'changed-user-data-128',
    'changed-code',
    'changed-debit-account',
    'changed-credit-account',
    'changed-flags',
    'missing-account',
    'duplicate-account',
    'extra-account',
    'changed-account-code',
    'drifted-debits-posted',
    'drifted-credits-posted',
    'drifted-debits-pending',
    'drifted-credits-pending',
  ] as const)('rejects %s on a single-page account history', async (fault) => {
    const singlePagePlans = fixture.plans.slice(0, 2_500)
    const singlePlan = success(assembleAccountPlan(accountId, singlePagePlans))
    expect(singlePlan.transfers.length).toBeLessThan(LEDGER_BATCH_MAX)
    const baseAccounts = singlePlan.accounts.map((account, index) => ({ ...account, timestamp: BigInt(index + 1) }))
    const accountsById = new Map(baseAccounts.map((account) => [account.id, account]))
    const baseTransfers = singlePlan.transfers.map((transfer, index) => ({ ...transfer, timestamp: BigInt(index + 1) }))
    for (const transfer of baseTransfers) {
      const debit = accountsById.get(transfer.debit_account_id)
      const credit = accountsById.get(transfer.credit_account_id)
      assert(debit !== undefined && credit !== undefined)
      debit.debits_posted += transfer.amount
      credit.credits_posted += transfer.amount
    }

    const accounts = baseAccounts.map((account) => ({ ...account }))
    const transfers = baseTransfers.map((transfer) => ({ ...transfer }))
    const lastTransfer = transfers.at(-1)
    const firstTransfer = transfers[0]
    const lastAccount = accounts.at(-1)
    const firstAccount = accounts[0]
    assert(lastTransfer !== undefined && firstTransfer !== undefined)
    assert(lastAccount !== undefined && firstAccount !== undefined)

    switch (fault) {
      case 'missing-transfer':
        transfers.pop()
        break
      case 'duplicate-transfer':
        transfers[transfers.length - 1] = { ...lastTransfer, id: firstTransfer.id }
        break
      case 'extra-transfer':
        transfers.push({ ...lastTransfer, id: lastTransfer.id + 1n, timestamp: lastTransfer.timestamp + 1n })
        break
      case 'changed-amount':
        transfers[transfers.length - 1] = { ...lastTransfer, amount: lastTransfer.amount + 1n }
        break
      case 'changed-user-data-128':
        transfers[transfers.length - 1] = { ...lastTransfer, user_data_128: lastTransfer.user_data_128 ^ 1n }
        break
      case 'changed-code':
        transfers[transfers.length - 1] = { ...lastTransfer, code: lastTransfer.code + 1 }
        break
      case 'changed-debit-account':
        transfers[transfers.length - 1] = { ...lastTransfer, debit_account_id: lastTransfer.credit_account_id }
        break
      case 'changed-credit-account':
        transfers[transfers.length - 1] = { ...lastTransfer, credit_account_id: lastTransfer.debit_account_id }
        break
      case 'changed-flags':
        transfers[transfers.length - 1] = { ...lastTransfer, flags: lastTransfer.flags ^ 1 }
        break
      case 'missing-account':
        accounts.pop()
        break
      case 'duplicate-account':
        accounts[accounts.length - 1] = { ...lastAccount, id: firstAccount.id }
        break
      case 'extra-account':
        accounts.push({ ...lastAccount, id: lastAccount.id + 1n, timestamp: lastAccount.timestamp + 1n })
        break
      case 'changed-account-code':
        accounts[accounts.length - 1] = { ...lastAccount, code: lastAccount.code + 1 }
        break
      case 'drifted-debits-posted':
        accounts[0] = { ...firstAccount, debits_posted: firstAccount.debits_posted + 1n }
        break
      case 'drifted-credits-posted':
        accounts[0] = { ...firstAccount, credits_posted: firstAccount.credits_posted + 1n }
        break
      case 'drifted-debits-pending':
        accounts[0] = { ...firstAccount, debits_pending: 1n }
        break
      case 'drifted-credits-pending':
        accounts[0] = { ...firstAccount, credits_pending: 1n }
        break
    }

    const target = reader({
      queryAccounts: async (filter) => queryPage(accounts, filter),
      queryTransfers: async (filter) => queryPage(transfers, filter),
    })
    const exact = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Journal).verifyAccount(accountId, singlePagePlans)
      }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
    )
    expect(exact).toBe(false)
  })

  test('verifies unchanged and monotonically appended transfers incrementally without re-reading historical pages', async () => {
    const initialPlans = fixture.plans.slice(0, 4_100)
    const initialPlan = success(assembleAccountPlan(accountId, initialPlans))
    expect(initialPlan.transfers.length).toBeGreaterThan(LEDGER_BATCH_MAX)
    const appendedPlan = fixture.plans[4_100]
    assert(appendedPlan !== undefined)
    const extendedPlans = [...initialPlans, appendedPlan]
    const extendedPlan = success(assembleAccountPlan(accountId, extendedPlans))

    const materializeInitial = (plan: LedgerPlan) => {
      const accounts = plan.accounts.map((account, index) => ({ ...account, timestamp: BigInt(index + 1) }))
      const accountsById = new Map(accounts.map((account) => [account.id, account]))
      const transfers = plan.transfers.map((transfer, index) => ({ ...transfer, timestamp: BigInt(index + 1) }))
      for (const transfer of transfers) {
        const debit = accountsById.get(transfer.debit_account_id)
        const credit = accountsById.get(transfer.credit_account_id)
        assert(debit !== undefined && credit !== undefined)
        debit.debits_posted += transfer.amount
        credit.credits_posted += transfer.amount
      }
      return { accounts, transfers }
    }

    const appendToLedger = (
      current: ReturnType<typeof materializeInitial>,
      plan: LedgerPlan,
    ): ReturnType<typeof materializeInitial> => {
      const existingTransferIds = new Set(current.transfers.map((transfer) => transfer.id))
      const accounts = current.accounts.map((account) => ({ ...account }))
      const accountsById = new Map(accounts.map((account) => [account.id, account]))
      let nextAccountTs = accounts.at(-1)?.timestamp ?? 0n
      for (const account of plan.accounts) {
        if (!accountsById.has(account.id)) {
          nextAccountTs += 1n
          const created = { ...account, timestamp: nextAccountTs }
          accounts.push(created)
          accountsById.set(created.id, created)
        }
      }
      const transfers = [...current.transfers]
      let nextTransferTs = transfers.at(-1)?.timestamp ?? 0n
      for (const transfer of plan.transfers) {
        if (existingTransferIds.has(transfer.id)) continue
        nextTransferTs += 1n
        const appended = { ...transfer, timestamp: nextTransferTs }
        transfers.push(appended)
        const debit = accountsById.get(appended.debit_account_id)
        const credit = accountsById.get(appended.credit_account_id)
        assert(debit !== undefined && credit !== undefined)
        debit.debits_posted += appended.amount
        credit.credits_posted += appended.amount
      }
      return { accounts, transfers }
    }

    let state = materializeInitial(initialPlan)
    const target = reader({
      queryAccounts: async (filter) => queryPage(state.accounts, filter),
      queryTransfers: async (filter) => {
        target.queries.push(filter)
        return queryPage(state.transfers, filter)
      },
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const journal = yield* Journal

        // Cold verification pages the full >8,189-transfer history.
        expect(yield* journal.verifyAccount(accountId, initialPlans)).toBe(true)
        const coldQueryCount = target.queries.length
        expect(coldQueryCount).toBeGreaterThan(1)
        const initialAnchor = state.transfers.at(-1)!

        // Warm unchanged verification probes only the single anchor record (limit 2, timestamp_min = anchor).
        target.queries.length = 0
        expect(yield* journal.verifyAccount(accountId, initialPlans)).toBe(true)
        expect(target.queries).toHaveLength(1)
        expect(target.queries[0]?.timestamp_min).toBe(initialAnchor.timestamp)
        expect(target.queries[0]?.limit).toBe(2)

        // Monotonic append reads only [anchor, ...newTransfers] and advances the anchor.
        state = appendToLedger(state, extendedPlan)
        const deltaCount = extendedPlan.transfers.length - initialPlan.transfers.length
        target.queries.length = 0
        expect(yield* journal.verifyAccount(accountId, extendedPlans)).toBe(true)
        expect(target.queries).toHaveLength(1)
        expect(target.queries[0]?.timestamp_min).toBe(initialAnchor.timestamp)
        expect(target.queries[0]?.limit).toBe(deltaCount + 2)

        // Subsequent unchanged call anchors at the new latest transfer.
        const nextAnchor = state.transfers.at(-1)!
        target.queries.length = 0
        expect(yield* journal.verifyAccount(accountId, extendedPlans)).toBe(true)
        expect(target.queries).toHaveLength(1)
        expect(target.queries[0]?.timestamp_min).toBe(nextAnchor.timestamp)
        expect(target.queries[0]?.limit).toBe(2)
      }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
    )
  })

  test.each(['extra-transfer', 'drifted-balance', 'reset-account-timestamp', 'shrunk-plans'] as const)(
    'incremental verification fails closed and falls back cleanly on %s',
    async (fault) => {
      const basePlans = fixture.plans.slice(0, 2_500)
      const basePlan = success(assembleAccountPlan(accountId, basePlans))
      const accounts = basePlan.accounts.map((account, index) => ({ ...account, timestamp: BigInt(index + 1) }))
      const accountsById = new Map(accounts.map((account) => [account.id, account]))
      const transfers = basePlan.transfers.map((transfer, index) => ({ ...transfer, timestamp: BigInt(index + 1) }))
      for (const transfer of transfers) {
        const debit = accountsById.get(transfer.debit_account_id)
        const credit = accountsById.get(transfer.credit_account_id)
        assert(debit !== undefined && credit !== undefined)
        debit.debits_posted += transfer.amount
        credit.credits_posted += transfer.amount
      }

      let activeAccounts = accounts
      let activeTransfers = transfers
      const target = reader({
        queryAccounts: async (filter) => queryPage(activeAccounts, filter),
        queryTransfers: async (filter) => {
          target.queries.push(filter)
          return queryPage(activeTransfers, filter)
        },
      })

      await Effect.runPromise(
        Effect.gen(function* () {
          const journal = yield* Journal
          expect(yield* journal.verifyAccount(accountId, basePlans)).toBe(true)

          target.queries.length = 0
          if (fault === 'extra-transfer') {
            const last = transfers.at(-1)!
            activeTransfers = [...transfers, { ...last, id: last.id + 1n, timestamp: last.timestamp + 1n }]
            expect(yield* journal.verifyAccount(accountId, basePlans)).toBe(false)
          } else if (fault === 'drifted-balance') {
            activeAccounts = accounts.map((account, index) =>
              index === 0 ? { ...account, debits_posted: account.debits_posted + 1n } : account,
            )
            expect(yield* journal.verifyAccount(accountId, basePlans)).toBe(false)
          } else if (fault === 'reset-account-timestamp') {
            activeAccounts = accounts.map((account) => ({ ...account, timestamp: account.timestamp + 1_000n }))
            // Corrupt an earlier transfer while keeping balances intact to prove reset triggers full verification.
            activeTransfers = transfers.map((transfer, index) =>
              index === 0 ? { ...transfer, code: transfer.code + 1 } : transfer,
            )
            expect(yield* journal.verifyAccount(accountId, basePlans)).toBe(false)
            expect(target.queries.some((filter) => filter.timestamp_min === 1n)).toBe(true)
          } else {
            expect(yield* journal.verifyAccount(accountId, basePlans.slice(0, 10))).toBe(false)
            expect(target.queries.some((filter) => filter.timestamp_min === 1n)).toBe(true)
          }
        }).pipe(Effect.provide(JournalLive(config, target.dependencies))),
      )
    },
  )
})
