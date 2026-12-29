import { Clock, Effect, Schema } from 'effect'

import { BrokerReadErrorKind, type BrokerReadError } from '../broker/alpaca/failures'
import { entryAssetCooldownFor, entryEligibilityCacheFor } from '../broker/alpaca/http'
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

/** Fresh broker reads; never reuse a historical asset observation as a locate or future borrow guarantee. */
export const readEquityShortEligibility = (symbols: readonly string[]) =>
  Effect.gen(function* () {
    const uniqueSymbols = [...new Set(symbols)]
    if (uniqueSymbols.length === 0) return {}

    const read = yield* BrokerRead
    const fresh = read.projection?.fresh ?? read
    const cooldown = entryAssetCooldownFor(read)
    const cache = entryEligibilityCacheFor(read)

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
    const readAccount = cache !== undefined ? cache.account : fresh.account
    const readConfiguration = cache !== undefined ? cache.accountConfiguration : fresh.accountConfiguration

    let assetOutcomes: readonly AssetReadOutcome[]
    let account: ReadResult<Account>
    let configuration: ReadResult<AccountConfigurationObservation>
    if (cooldown !== undefined) {
      yield* cooldown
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
      const common = yield* Effect.all(
        { account: readAccount, configuration: readConfiguration },
        { concurrency: 2 },
      )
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

    if (cache !== undefined) {
      const nowMs = yield* Clock.currentTimeMillis
      const accountObservedAtMs = parseUtcMillis(account.value.observedAt)
      const configurationObservedAtMs = parseUtcMillis(configuration.value.observedAt)
      const accountStale =
        accountObservedAtMs === undefined ||
        nowMs < accountObservedAtMs ||
        nowMs - accountObservedAtMs >= cache.ttlMs
      const configurationStale =
        configurationObservedAtMs === undefined ||
        nowMs < configurationObservedAtMs ||
        nowMs - configurationObservedAtMs >= cache.ttlMs
      if (accountStale || configurationStale) {
        if (cooldown !== undefined) yield* cooldown
        const refreshed = yield* Effect.all(
          {
            account: accountStale ? cache.refreshAccount : Effect.succeed(account),
            configuration: configurationStale ? cache.refreshAccountConfiguration : Effect.succeed(configuration),
          },
          { concurrency: 2 },
        )
        account = refreshed.account
        configuration = refreshed.configuration
      }
    }

    const common = { account, configuration }
    const accountHash = yield* Effect.fromResult(canonicalHashV1Result(common.account.value))
    return Object.fromEntries(
      yield* Effect.forEach(assets, (asset) =>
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
