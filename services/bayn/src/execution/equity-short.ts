import { Clock, Effect, Schema } from 'effect'

import { BrokerReadErrorKind, type BrokerReadError } from '../broker/alpaca/failures'
import { entryAssetCooldownFor, entryEligibilityCacheFor, fastAccountReadersFor } from '../broker/alpaca/http'
import {
  BrokerRead,
  AssetClass,
  AssetReadPurpose,
  AssetStatus,
  type Account,
  type AccountConfigurationObservation,
  type AssetObservation,
  type ReadResult,
} from '../broker/alpaca/model'
import { alpacaAccountStatusToContract } from '../broker/alpaca/wire-adapters'
import { AccountStatus } from './contracts'
import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, SymbolSchema, UtcInstantSchema } from '../schemas'
import { parseUtcMillis } from '../time'

export const EquityShortEligibilitySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.equity-short-eligibility.v1'),
  accountId: Schema.NonEmptyString,
  symbol: SymbolSchema,
  accountHash: Sha256Schema,
  configurationHash: Sha256Schema,
  assetHash: Sha256Schema,
  accountObservedAt: UtcInstantSchema,
  configurationObservedAt: UtcInstantSchema,
  assetObservedAt: UtcInstantSchema,
  accountActive: Schema.Boolean,
  shortingEnabled: Schema.NullOr(Schema.Boolean),
  noShorting: Schema.NullOr(Schema.Boolean),
  assetActive: Schema.Boolean,
  tradable: Schema.Boolean,
  marginable: Schema.NullOr(Schema.Boolean),
  shortable: Schema.NullOr(Schema.Boolean),
  easyToBorrow: Schema.NullOr(Schema.Boolean),
})
export type EquityShortEligibility = typeof EquityShortEligibilitySchema.Type

export const equityShortIsEligible = (
  observation: EquityShortEligibility | undefined,
  accountId: string,
  symbol: string,
  at: string,
  maximumAgeMs = 15_000,
): boolean => {
  if (observation === undefined || observation.accountId !== accountId || observation.symbol !== symbol) return false
  const now = parseUtcMillis(at)
  if (now === undefined) return false
  return (
    observation.accountActive &&
    observation.shortingEnabled === true &&
    observation.noShorting === false &&
    observation.assetActive &&
    observation.tradable &&
    observation.marginable === true &&
    observation.shortable === true &&
    observation.easyToBorrow === true &&
    [observation.accountObservedAt, observation.configurationObservedAt, observation.assetObservedAt].every((value) => {
      const valueMs = parseUtcMillis(value)
      if (valueMs === undefined) return false
      const age = now - valueMs
      return age >= 0 && age < maximumAgeMs
    })
  )
}

export const equityShortAssetReadConcurrency = 32

const isFatalShortEligibilityError = (error: BrokerReadError): boolean => {
  switch (error.kind) {
    case BrokerReadErrorKind.RateLimited:
    case BrokerReadErrorKind.Authentication:
    case BrokerReadErrorKind.Forbidden:
    case BrokerReadErrorKind.AccountMismatch:
    case BrokerReadErrorKind.Configuration:
    case BrokerReadErrorKind.InvalidRequest:
      return true
    default:
      return false
  }
}

type AssetReadOutcome =
  | { readonly _tag: 'Succeeded'; readonly asset: ReadResult<AssetObservation> }
  | { readonly _tag: 'Failed'; readonly symbol: string; readonly error: BrokerReadError }

export interface ReadEquityShortEligibilityOptions {
  readonly bypassCache?: boolean
}

const isObservedFresh = (observedAt: string, nowMs: number, ttlMs: number): boolean => {
  const observedAtMs = parseUtcMillis(observedAt)
  return observedAtMs !== undefined && nowMs >= observedAtMs && nowMs - observedAtMs < ttlMs
}

/** Fresh broker reads; never reuse a historical asset observation as a locate or future borrow guarantee. */
export const readEquityShortEligibility = (symbols: readonly string[], options?: ReadEquityShortEligibilityOptions) =>
  Effect.gen(function* () {
    const uniqueSymbols = [...new Set(symbols)]
    if (uniqueSymbols.length === 0) return {}

    const read = yield* BrokerRead
    const fresh = read.projection?.fresh ?? read
    const cooldown = entryAssetCooldownFor(read)
    const fastReaders = fastAccountReadersFor(read)
    const cache = options?.bypassCache === true ? undefined : entryEligibilityCacheFor(read)
    const startGeneration = cache?.generation()

    const readAsset = (symbol: string): Effect.Effect<AssetReadOutcome, BrokerReadError> =>
      (cache !== undefined ? cache.asset(symbol) : fresh.assetBySymbol(symbol, AssetReadPurpose.EntryEligibility)).pipe(
        Effect.map((asset): AssetReadOutcome => ({ _tag: 'Succeeded', asset })),
        Effect.catch((error) =>
          isFatalShortEligibilityError(error)
            ? Effect.fail(error)
            : Effect.logWarning('Equity short eligibility asset read failed; omitting symbol fail-closed', {
                symbol,
                errorKind: error.kind,
                operation: error.operation,
              }).pipe(Effect.as<AssetReadOutcome>({ _tag: 'Failed', symbol, error })),
        ),
      )

    const readAssets = Effect.forEach(uniqueSymbols, readAsset, {
      concurrency: equityShortAssetReadConcurrency,
    })
    const readAccount = cache !== undefined ? cache.account : (fastReaders?.entryEligibilityAccount ?? fresh.account)
    const readConfiguration =
      cache !== undefined
        ? cache.accountConfiguration
        : (fastReaders?.entryEligibilityAccountConfiguration ?? fresh.accountConfiguration)

    let assetOutcomes: readonly AssetReadOutcome[]
    let account: ReadResult<Account>
    let configuration: ReadResult<AccountConfigurationObservation>
    if (cooldown !== undefined || options?.bypassCache === true) {
      if (cooldown !== undefined) yield* cooldown
      const batch = yield* Effect.all(
        {
          assets: readAssets,
          account: readAccount,
          configuration: readConfiguration,
        },
        { concurrency: 3 },
      )
      assetOutcomes = batch.assets
      account = batch.account
      configuration = batch.configuration
    } else {
      // An asset cooldown should stop entry eligibility before it spends the shared account quota.
      assetOutcomes = yield* readAssets
      const firstSucceeded = assetOutcomes.find((outcome) => outcome._tag === 'Succeeded')
      if (firstSucceeded === undefined) {
        const firstFailure = assetOutcomes.find((outcome) => outcome._tag === 'Failed')
        if (firstFailure !== undefined) return yield* firstFailure.error
        return {}
      }
      const common = yield* Effect.all({ account: readAccount, configuration: readConfiguration }, { concurrency: 2 })
      account = common.account
      configuration = common.configuration
    }

    const assets: ReadResult<AssetObservation>[] = []
    let firstFailure: BrokerReadError | undefined
    for (const outcome of assetOutcomes) {
      if (outcome._tag === 'Succeeded') {
        assets.push(outcome.asset)
      } else if (firstFailure === undefined) {
        firstFailure = outcome.error
      }
    }
    if (assets.length === 0) {
      if (firstFailure !== undefined) return yield* firstFailure
      return {}
    }

    let activeAssets = assets
    if (cache !== undefined) {
      const nowMs = yield* Clock.currentTimeMillis
      const invalidated = cache.generation() !== startGeneration
      const accountStale = invalidated || !isObservedFresh(account.value.observedAt, nowMs, cache.ttlMs)
      const configurationStale = invalidated || !isObservedFresh(configuration.value.observedAt, nowMs, cache.ttlMs)
      const staleAssetSymbols = invalidated
        ? activeAssets.map((asset) => asset.value.symbol)
        : activeAssets
            .filter((asset) => !isObservedFresh(asset.value.observedAt, nowMs, cache.ttlMs))
            .map((asset) => asset.value.symbol)
      if (accountStale || configurationStale || staleAssetSymbols.length > 0) {
        if (cooldown !== undefined) yield* cooldown
        const refreshed = yield* Effect.all(
          {
            account: accountStale ? cache.account : Effect.succeed(account),
            configuration: configurationStale ? cache.accountConfiguration : Effect.succeed(configuration),
            refreshedAssets:
              staleAssetSymbols.length > 0
                ? Effect.forEach(staleAssetSymbols, readAsset, { concurrency: equityShortAssetReadConcurrency })
                : Effect.succeed<readonly AssetReadOutcome[]>([]),
          },
          { concurrency: 3 },
        )
        account = refreshed.account
        configuration = refreshed.configuration
        if (staleAssetSymbols.length > 0) {
          const refreshedBySymbol = new Map<string, ReadResult<AssetObservation>>()
          for (const outcome of refreshed.refreshedAssets) {
            if (outcome._tag === 'Succeeded') {
              refreshedBySymbol.set(outcome.asset.value.symbol, outcome.asset)
            } else if (firstFailure === undefined) {
              firstFailure = outcome.error
            }
          }
          const staleSet = new Set(staleAssetSymbols)
          const nextAssets: ReadResult<AssetObservation>[] = []
          for (const asset of activeAssets) {
            const symbol = asset.value.symbol
            if (!staleSet.has(symbol)) {
              nextAssets.push(asset)
            } else {
              const refreshedAsset = refreshedBySymbol.get(symbol)
              if (refreshedAsset !== undefined) nextAssets.push(refreshedAsset)
            }
          }
          activeAssets = nextAssets
          if (activeAssets.length === 0) {
            if (firstFailure !== undefined) return yield* firstFailure
            return {}
          }
        }
      }
    }

    const common = { account, configuration }
    const accountHash = yield* Effect.fromResult(canonicalHashV1Result(common.account.value))
    return Object.fromEntries(
      yield* Effect.forEach(activeAssets, (asset) =>
        Effect.gen(function* () {
          const a = asset.value
          const eligibility = yield* Effect.fromResult(
            Schema.decodeUnknownResult(EquityShortEligibilitySchema)({
              schemaVersion: 'bayn.equity-short-eligibility.v1',
              accountId: common.account.value.id,
              symbol: a.symbol,
              accountHash,
              configurationHash: common.configuration.value.normalizedResponseHash,
              assetHash: a.normalizedResponseHash,
              accountObservedAt: common.account.value.observedAt,
              configurationObservedAt: common.configuration.value.observedAt,
              assetObservedAt: a.observedAt,
              accountActive:
                alpacaAccountStatusToContract(common.account.value.status) === AccountStatus.Active &&
                !common.account.value.accountBlocked &&
                !common.account.value.tradingBlocked &&
                !common.account.value.tradeSuspendedByUser,
              shortingEnabled: common.account.value.shortingEnabled ?? null,
              noShorting: common.configuration.value.noShorting ?? null,
              assetActive: a.status === AssetStatus.Active && a.assetClass === AssetClass.UsEquity,
              tradable: a.tradable,
              marginable: a.equityShort?.marginable ?? null,
              shortable: a.equityShort?.shortable ?? null,
              easyToBorrow: a.equityShort?.easyToBorrow ?? null,
            }),
          )
          return [a.symbol, eligibility] as const
        }),
      ),
    )
  })
