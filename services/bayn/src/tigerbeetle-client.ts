import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'

import {
  type Client,
  type ClientInitArgs,
  CreateAccountStatus,
  type CreateAccountResult,
  createClient,
  CreateTransferStatus,
  type CreateTransferResult,
  ErrorCodes,
  RequestError,
} from 'tigerbeetle-node'
import { Data, Effect, Option, Result, Scope, ScopedRef, Semaphore } from 'effect'

import type { RuntimeConfig } from './config/model'
import { OperationalError, operationalError } from './errors'
import type {
  LedgerAccountBalance,
  LedgerAccountFilter,
  LedgerAccountRecord,
  LedgerCreateResult,
  LedgerQueryFilter,
  LedgerTransferRecord,
} from './ledger-plan/model'

import { withObservedStage } from './telemetry'
import { operationTimeoutOrElse } from './operation-timeout'

type ResolveHostname = (hostname: string) => Effect.Effect<readonly string[], OperationalError>

export type ReplicaAddressValidationReason =
  | 'duplicate-address'
  | 'empty-addresses'
  | 'invalid-address'
  | 'invalid-port'
  | 'ipv6-unsupported'
  | 'multiple-ipv4-addresses'
  | 'no-ipv4-address'

export class ReplicaAddressValidationError extends Data.TaggedError('ReplicaAddressValidationError')<{
  readonly reason: ReplicaAddressValidationReason
  readonly message: string
  readonly material: Readonly<Record<string, unknown>>
}> {}

export class ReplicaAddressOperationalError extends OperationalError {
  readonly validation: ReplicaAddressValidationError

  constructor(validation: ReplicaAddressValidationError) {
    super({
      component: 'journal',
      operation: 'resolve-replica-addresses',
      message: validation.message,
      retryable: false,
      cause: validation,
    })
    this.validation = validation
  }
}

const renderTransportCause = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

export class TigerBeetleTransportError extends OperationalError {
  readonly transportOperation: string

  constructor(operation: string, message: string, cause?: unknown) {
    super({
      component: 'journal',
      operation,
      message: cause === undefined ? message : `${message}: ${renderTransportCause(cause)}`,
      retryable: true,
      cause,
    })
    this.transportOperation = operation
  }
}

export type ReplicaEndpoint =
  | {
      readonly _tag: 'DirectReplicaAddress'
      readonly configuredAddress: string
      readonly address: string
    }
  | {
      readonly _tag: 'ReplicaHostname'
      readonly configuredAddress: string
      readonly hostname: string
      readonly port: number
    }

const failReplicaAddressValidation = (
  reason: ReplicaAddressValidationReason,
  message: string,
  material: Readonly<Record<string, unknown>>,
): Result.Result<never, ReplicaAddressValidationError> =>
  Result.fail(new ReplicaAddressValidationError({ reason, message, material }))

const replicaAddressBoundary = <A>(
  decision: Result.Result<A, ReplicaAddressValidationError>,
): Effect.Effect<A, OperationalError> =>
  Effect.fromResult(decision).pipe(Effect.mapError((validation) => new ReplicaAddressOperationalError(validation)))

const lookupIpv4: ResolveHostname = (hostname) =>
  Effect.suspend(() => {
    const resolver = new Resolver()
    return Effect.tryPromise({
      try: () => resolver.resolve4(hostname),
      catch: (cause) =>
        new TigerBeetleTransportError(
          'resolve-replica-addresses',
          `failed to resolve TigerBeetle hostname ${hostname}`,
          cause,
        ),
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => resolver.cancel())))
  })

const parsePort = (value: string, address: string): Result.Result<number, ReplicaAddressValidationError> => {
  if (!/^\d+$/.test(value)) {
    return failReplicaAddressValidation('invalid-address', `invalid TigerBeetle replica address: ${address}`, {
      address,
      port: value,
    })
  }
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return failReplicaAddressValidation('invalid-port', `invalid TigerBeetle replica port: ${address}`, {
      address,
      port: value,
    })
  }
  return Result.succeed(port)
}

const parseReplicaEndpoint = (
  configuredAddress: string,
): Result.Result<ReplicaEndpoint, ReplicaAddressValidationError> => {
  const address = configuredAddress.trim()
  const addressFamily = isIP(address)
  if (addressFamily === 4) {
    return Result.succeed({ _tag: 'DirectReplicaAddress', configuredAddress, address })
  }
  if (addressFamily === 6) {
    return failReplicaAddressValidation(
      'ipv6-unsupported',
      `IPv6 TigerBeetle replica addresses are not supported: ${address}`,
      { configuredAddress, address },
    )
  }
  if (/^\d+$/.test(address)) {
    return Result.map(parsePort(address, address), () => ({
      _tag: 'DirectReplicaAddress' as const,
      configuredAddress,
      address,
    }))
  }

  const separator = address.lastIndexOf(':')
  if (separator <= 0 || separator !== address.indexOf(':')) {
    return failReplicaAddressValidation(
      'invalid-address',
      `invalid TigerBeetle replica address: ${configuredAddress}`,
      { configuredAddress, address },
    )
  }
  const hostname = address.slice(0, separator)
  const hostnameFamily = isIP(hostname)
  if (hostnameFamily === 6) {
    return failReplicaAddressValidation(
      'ipv6-unsupported',
      `IPv6 TigerBeetle replica addresses are not supported: ${address}`,
      { configuredAddress, address, hostname },
    )
  }
  return Result.map(parsePort(address.slice(separator + 1), address), (port): ReplicaEndpoint => {
    if (hostnameFamily === 4) {
      return {
        _tag: 'DirectReplicaAddress',
        configuredAddress,
        address: `${hostname}:${port}`,
      }
    }
    return { _tag: 'ReplicaHostname', configuredAddress, hostname, port }
  })
}

export const parseReplicaEndpoints = (
  configuredAddresses: readonly string[],
): Result.Result<readonly ReplicaEndpoint[], ReplicaAddressValidationError> =>
  configuredAddresses.length === 0
    ? failReplicaAddressValidation('empty-addresses', 'at least one TigerBeetle replica address is required', {
        configuredAddresses,
      })
    : Result.all(configuredAddresses.map(parseReplicaEndpoint))

export const validateResolvedReplicaEndpoint = (
  endpoint: ReplicaEndpoint,
  resolvedAddresses: readonly string[],
): Result.Result<string, ReplicaAddressValidationError> => {
  if (endpoint._tag === 'DirectReplicaAddress') return Result.succeed(endpoint.address)

  const ipv4Addresses = resolvedAddresses.filter((value) => isIP(value) === 4)
  if (ipv4Addresses.length === 0) {
    return failReplicaAddressValidation(
      'no-ipv4-address',
      `TigerBeetle replica hostname has no IPv4 address: ${endpoint.hostname}`,
      { endpoint, resolvedAddresses },
    )
  }
  if (ipv4Addresses.length !== 1) {
    return failReplicaAddressValidation(
      'multiple-ipv4-addresses',
      `TigerBeetle replica hostname must resolve to exactly one IPv4 address: ${endpoint.hostname}`,
      { endpoint, resolvedAddresses, ipv4Addresses },
    )
  }
  return Result.succeed(`${ipv4Addresses[0]}:${endpoint.port}`)
}

export const validateResolvedReplicaAddresses = (
  addresses: readonly string[],
): Result.Result<string[], ReplicaAddressValidationError> => {
  if (addresses.length === 0) {
    return failReplicaAddressValidation('empty-addresses', 'at least one TigerBeetle replica address is required', {
      addresses,
    })
  }
  const duplicateAddress = addresses.find((address, index) => addresses.indexOf(address) !== index)
  if (duplicateAddress !== undefined) {
    return failReplicaAddressValidation(
      'duplicate-address',
      'TigerBeetle replica hostnames resolved to duplicate IPv4 addresses',
      { addresses, duplicateAddress },
    )
  }
  return Result.succeed([...addresses])
}

const resolveReplicaEndpoint = (
  endpoint: ReplicaEndpoint,
  resolveHostname: ResolveHostname,
): Effect.Effect<string, OperationalError> =>
  endpoint._tag === 'DirectReplicaAddress'
    ? replicaAddressBoundary(validateResolvedReplicaEndpoint(endpoint, []))
    : resolveHostname(endpoint.hostname).pipe(
        Effect.flatMap((addresses) => replicaAddressBoundary(validateResolvedReplicaEndpoint(endpoint, addresses))),
      )

export const replicaQuorumSize = (replicaCount: number): number => Math.floor(replicaCount / 2) + 1

/**
 * Non-routable loopback port-0 placeholder for a transiently unresolved cold-start replica slot.
 * Preserves TigerBeetle's positional replica_addresses length and slot indices without colliding
 * with any valid listening port (1..65535) or other failed slots.
 */
export const unresolvedReplicaPlaceholder = (slotIndex: number): string => `127.0.0.${(slotIndex % 254) + 1}:0`

const replicaSlotCacheKey = (slotIndex: number, endpoint: ReplicaEndpoint): string =>
  `${slotIndex}:${endpoint.configuredAddress.trim()}`

const isTransientReplicaResolutionFailure = (error: OperationalError): boolean =>
  error instanceof TigerBeetleTransportError ||
  (error instanceof ReplicaAddressOperationalError && error.validation.reason === 'no-ipv4-address')

export const resolveReplicaAddresses = (
  configuredAddresses: readonly string[],
  resolveHostname: ResolveHostname = lookupIpv4,
  lastKnownAddresses?: Map<string, string>,
): Effect.Effect<string[], OperationalError> =>
  replicaAddressBoundary(parseReplicaEndpoints(configuredAddresses)).pipe(
    Effect.flatMap((endpoints) =>
      Effect.forEach(endpoints, (endpoint) => Effect.result(resolveReplicaEndpoint(endpoint, resolveHostname)), {
        concurrency: 8,
      }).pipe(
        Effect.flatMap((outcomes) =>
          Effect.gen(function* () {
            const liveResolved: string[] = []
            const transientFailures: OperationalError[] = []
            for (const outcome of outcomes) {
              if (Result.isSuccess(outcome)) {
                liveResolved.push(outcome.success)
                continue
              }
              if (!isTransientReplicaResolutionFailure(outcome.failure)) {
                return yield* outcome.failure
              }
              transientFailures.push(outcome.failure)
            }
            const validatedLive =
              liveResolved.length > 0
                ? yield* replicaAddressBoundary(validateResolvedReplicaAddresses(liveResolved))
                : []
            const quorum = replicaQuorumSize(endpoints.length)
            if (validatedLive.length < quorum) {
              const firstFailure = transientFailures[0]
              if (transientFailures.length === 1 && firstFailure !== undefined) {
                return yield* firstFailure
              }
              const transportFailure = transientFailures.find((failure) => failure instanceof TigerBeetleTransportError)
              if (transportFailure !== undefined) {
                return yield* new TigerBeetleTransportError(
                  'resolve-replica-addresses',
                  `resolved ${validatedLive.length} of ${endpoints.length} TigerBeetle replicas (quorum requires ${quorum})`,
                  transportFailure,
                )
              }
              if (firstFailure !== undefined) {
                return yield* firstFailure
              }
              return yield* replicaAddressBoundary(validateResolvedReplicaAddresses(validatedLive))
            }
            const usedAddresses = new Set<string>(validatedLive)
            const positionalAddresses: string[] = []
            const reusedCachedSlots: number[] = []
            const placeholderSlots: number[] = []
            for (let index = 0; index < endpoints.length; index += 1) {
              const endpoint = endpoints[index]!
              const outcome = outcomes[index]!
              const cacheKey = replicaSlotCacheKey(index, endpoint)
              if (Result.isSuccess(outcome)) {
                lastKnownAddresses?.set(cacheKey, outcome.success)
                positionalAddresses.push(outcome.success)
                continue
              }
              const cached = lastKnownAddresses?.get(cacheKey)
              if (cached !== undefined && !usedAddresses.has(cached)) {
                usedAddresses.add(cached)
                reusedCachedSlots.push(index)
                positionalAddresses.push(cached)
              } else {
                const placeholder = unresolvedReplicaPlaceholder(index)
                usedAddresses.add(placeholder)
                placeholderSlots.push(index)
                positionalAddresses.push(placeholder)
              }
            }
            if (validatedLive.length < endpoints.length) {
              yield* Effect.logWarning('TigerBeetle replica DNS resolved with quorum').pipe(
                Effect.annotateLogs({
                  component: 'journal',
                  operation: 'resolve-replica-addresses',
                  resolved: validatedLive.length,
                  configured: endpoints.length,
                  quorum,
                  unresolved: endpoints.length - validatedLive.length,
                  reusedCachedSlots,
                  placeholderSlots,
                }),
              )
            }
            return positionalAddresses
          }),
        ),
      ),
    ),
  )

export interface JournalDependencies {
  readonly createClient: (options: ClientInitArgs) => TigerBeetleClient
  readonly resolveReplicaAddresses: (
    configuredAddresses: readonly string[],
  ) => Effect.Effect<string[], OperationalError>
}

type TigerBeetleNodeClient = Pick<
  Client,
  | 'createAccounts'
  | 'createTransfers'
  | 'lookupAccounts'
  | 'lookupTransfers'
  | 'queryAccounts'
  | 'queryTransfers'
  | 'getAccountTransfers'
  | 'getAccountBalances'
  | 'destroy'
>

export interface TigerBeetleClient {
  readonly createAccounts: (accounts: readonly LedgerAccountRecord[]) => Promise<readonly LedgerCreateResult[]>
  readonly createTransfers: (transfers: readonly LedgerTransferRecord[]) => Promise<readonly LedgerCreateResult[]>
  readonly lookupAccounts: (ids: readonly bigint[]) => Promise<readonly LedgerAccountRecord[]>
  readonly lookupTransfers: (ids: readonly bigint[]) => Promise<readonly LedgerTransferRecord[]>
  readonly queryAccounts: (filter: LedgerQueryFilter) => Promise<readonly LedgerAccountRecord[]>
  readonly queryTransfers: (filter: LedgerQueryFilter) => Promise<readonly LedgerTransferRecord[]>
  readonly getAccountTransfers: (filter: LedgerAccountFilter) => Promise<readonly LedgerTransferRecord[]>
  readonly getAccountBalances: (filter: LedgerAccountFilter) => Promise<readonly LedgerAccountBalance[]>
  readonly destroy: () => void
}

const normalizeCreateResult = (
  result: CreateAccountResult | CreateTransferResult,
  created: number,
  exists: number,
): LedgerCreateResult => ({
  timestamp: result.timestamp,
  outcome: result.status === created ? 'created' : result.status === exists ? 'exists' : 'rejected',
  status: result.status,
})

const adaptTigerBeetleClient = (client: TigerBeetleNodeClient): TigerBeetleClient => ({
  createAccounts: (accounts) =>
    client
      .createAccounts([...accounts])
      .then((results) =>
        results.map((result) => normalizeCreateResult(result, CreateAccountStatus.created, CreateAccountStatus.exists)),
      ),
  createTransfers: (transfers) =>
    client
      .createTransfers([...transfers])
      .then((results) =>
        results.map((result) =>
          normalizeCreateResult(result, CreateTransferStatus.created, CreateTransferStatus.exists),
        ),
      ),
  lookupAccounts: (ids) => client.lookupAccounts([...ids]),
  lookupTransfers: (ids) => client.lookupTransfers([...ids]),
  queryAccounts: (filter) => client.queryAccounts(filter),
  queryTransfers: (filter) => client.queryTransfers(filter),
  getAccountTransfers: (filter) => client.getAccountTransfers(filter),
  getAccountBalances: (filter) => client.getAccountBalances(filter),
  destroy: () => client.destroy(),
})

const makeDefaultDependencies = (): JournalDependencies => {
  const lastKnownAddresses = new Map<string, string>()
  return {
    createClient: (options) => adaptTigerBeetleClient(createClient(options)),
    resolveReplicaAddresses: (configuredAddresses) =>
      resolveReplicaAddresses(configuredAddresses, lookupIpv4, lastKnownAddresses),
  }
}

export interface TigerBeetleRequestClient {
  readonly request: <A>(
    operation: string,
    execute: (client: TigerBeetleClient) => Promise<A>,
  ) => Effect.Effect<A, OperationalError>
}

interface ActiveTigerBeetleClient {
  readonly client: TigerBeetleClient
  consecutiveTimeouts: number
}

type AcquireTigerBeetleClient = Effect.Effect<ActiveTigerBeetleClient, OperationalError, Scope.Scope>
type TigerBeetleClientRef = ScopedRef.ScopedRef<Option.Option<ActiveTigerBeetleClient>>

const closeTigerBeetleClient = (client: TigerBeetleClient): Effect.Effect<void> =>
  Effect.try({
    try: () => client.destroy(),
    catch: (cause) =>
      operationalError({
        component: 'journal',
        operation: 'close',
        message: 'failed to close TigerBeetle client',
        cause,
      }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning('TigerBeetle client close failed').pipe(
        Effect.annotateLogs({ component: error.component, operation: error.operation, error: error.message }),
      ),
    ),
  )

const connectTigerBeetleClient = (
  config: Pick<RuntimeConfig, 'operationTimeoutMs' | 'tigerBeetle'>,
  dependencies: JournalDependencies,
): Effect.Effect<TigerBeetleClient, OperationalError> =>
  Effect.suspend(() => dependencies.resolveReplicaAddresses(config.tigerBeetle.replicaAddresses)).pipe(
    Effect.flatMap((replicaAddresses) =>
      Effect.try({
        try: () =>
          dependencies.createClient({
            cluster_id: config.tigerBeetle.clusterId,
            replica_addresses: replicaAddresses,
          }),
        catch: (cause) => new TigerBeetleTransportError('connect', 'failed to create TigerBeetle client', cause),
      }),
    ),
    operationTimeoutOrElse({
      duration: config.operationTimeoutMs,
      orElse: () =>
        Effect.fail(
          new TigerBeetleTransportError(
            'connect',
            `TigerBeetle client creation timed out after ${config.operationTimeoutMs}ms`,
          ),
        ),
    }),
  )

const requireInstalledTigerBeetleClient = (
  clients: TigerBeetleClientRef,
): Effect.Effect<ActiveTigerBeetleClient, OperationalError> =>
  ScopedRef.get(clients).pipe(
    Effect.flatMap(
      Option.match({
        onSome: (client) => Effect.succeed(client),
        onNone: () => Effect.fail(new TigerBeetleTransportError('connect', 'TigerBeetle client is unavailable')),
      }),
    ),
  )

const installMissingTigerBeetleClient = (
  clients: TigerBeetleClientRef,
  acquireClient: AcquireTigerBeetleClient,
): Effect.Effect<ActiveTigerBeetleClient, OperationalError> =>
  ScopedRef.get(clients).pipe(
    Effect.flatMap(
      Option.match({
        onSome: (client) => Effect.succeed(client),
        onNone: () =>
          ScopedRef.set(clients, acquireClient.pipe(Effect.map(Option.some))).pipe(
            Effect.andThen(requireInstalledTigerBeetleClient(clients)),
          ),
      }),
    ),
  )

const getTigerBeetleClient = (
  clients: TigerBeetleClientRef,
  clientState: Semaphore.Semaphore,
  acquireClient: AcquireTigerBeetleClient,
): Effect.Effect<ActiveTigerBeetleClient, OperationalError> =>
  ScopedRef.get(clients).pipe(
    Effect.flatMap(
      Option.match({
        onSome: (client) => Effect.succeed(client),
        onNone: () => clientState.withPermit(installMissingTigerBeetleClient(clients, acquireClient)),
      }),
    ),
  )

const invalidateTigerBeetleClient = (
  clients: TigerBeetleClientRef,
  clientState: Semaphore.Semaphore,
  active: ActiveTigerBeetleClient,
  trigger: string,
): Effect.Effect<void> =>
  clientState
    .withPermitsIfAvailable(1)(
      ScopedRef.get(clients).pipe(
        Effect.flatMap((current) =>
          Option.isSome(current) && current.value === active
            ? ScopedRef.set(clients, Effect.succeed(Option.none<ActiveTigerBeetleClient>())).pipe(
                Effect.andThen(
                  Effect.logWarning('TigerBeetle client invalidated').pipe(Effect.annotateLogs({ trigger })),
                ),
              )
            : Effect.void,
        ),
      ),
    )
    .pipe(Effect.asVoid)

const unrecoverableClientErrorPattern = /client was (?:closed|evicted)/i

export const isUnrecoverableTigerBeetleClientError = (cause: unknown): boolean => {
  if (cause instanceof RequestError) {
    return cause.code !== ErrorCodes.ERR_TOO_MUCH_DATA
  }
  if (cause instanceof Error) {
    const code = (cause as { readonly code?: unknown }).code
    if (
      code === ErrorCodes.ERR_CLIENT_CLOSED ||
      code === ErrorCodes.ERR_CLIENT_EVICTED ||
      code === ErrorCodes.ERR_CLIENT_RELEASE_TOO_LOW ||
      code === ErrorCodes.ERR_CLIENT_RELEASE_TOO_HIGH
    ) {
      return true
    }
    if (code === ErrorCodes.ERR_TOO_MUCH_DATA) {
      return false
    }
    return unrecoverableClientErrorPattern.test(cause.message)
  }
  return false
}

export const tigerBeetleConsecutiveTimeoutRotationThreshold = 3

const tigerBeetleRequest = <A>(
  getClient: Effect.Effect<ActiveTigerBeetleClient, OperationalError>,
  invalidateClient: (active: ActiveTigerBeetleClient, trigger: string) => Effect.Effect<void>,
  recordSuccess: (active: ActiveTigerBeetleClient) => Effect.Effect<void>,
  onAcquire: (active: ActiveTigerBeetleClient) => void,
  operation: string,
  execute: (active: TigerBeetleClient) => Promise<A>,
): Effect.Effect<A, OperationalError> =>
  getClient.pipe(
    Effect.flatMap((active) => {
      onAcquire(active)
      return Effect.tryPromise({
        try: () => execute(active.client),
        catch: (cause) => new TigerBeetleTransportError(operation, `TigerBeetle ${operation} failed`, cause),
      }).pipe(
        Effect.tap(() => recordSuccess(active)),
        // Keep the shared VSR session intact across single-request timeouts and fiber cancellation;
        // destroy and replace only when the native client reports an unrecoverable failure.
        Effect.tapError((error) =>
          isUnrecoverableTigerBeetleClientError(error.cause)
            ? invalidateClient(active, `failed:${operation}`)
            : Effect.void,
        ),
      )
    }),
    withObservedStage('bayn.tigerbeetle.request', { dependency: 'tigerbeetle', operation }),
    Effect.annotateLogs({ operation }),
  )

export const makeTigerBeetleRequestClient = (
  config: Pick<RuntimeConfig, 'operationTimeoutMs' | 'tigerBeetle'>,
  dependencies: JournalDependencies = makeDefaultDependencies(),
) =>
  Effect.gen(function* () {
    let generation = 0
    const acquireClient: AcquireTigerBeetleClient = Effect.acquireRelease(
      connectTigerBeetleClient(config, dependencies).pipe(
        Effect.map((client): ActiveTigerBeetleClient => ({ client, consecutiveTimeouts: 0 })),
      ),
      (active) => {
        generation += 1
        active.consecutiveTimeouts = 0
        return closeTigerBeetleClient(active.client)
      },
    )
    const clients = yield* ScopedRef.fromAcquire(acquireClient.pipe(Effect.map(Option.some)))
    const clientState = yield* Semaphore.make(1)
    const getClient = getTigerBeetleClient(clients, clientState, acquireClient)
    const invalidateClient = (active: ActiveTigerBeetleClient, trigger: string) =>
      invalidateTigerBeetleClient(clients, clientState, active, trigger)
    const recordSuccess = (active: ActiveTigerBeetleClient) =>
      Effect.sync(() => {
        active.consecutiveTimeouts = 0
      })
    const recordTransportTimeout = (active: ActiveTigerBeetleClient, operation: string) =>
      Effect.suspend(() => {
        active.consecutiveTimeouts += 1
        if (active.consecutiveTimeouts >= tigerBeetleConsecutiveTimeoutRotationThreshold) {
          active.consecutiveTimeouts = 0
          // Native tb_client holds static Pod IPs from initial DNS resolution; rotate after consecutive
          // transport timeouts without an intervening success so the next request re-resolves headless DNS.
          return invalidateClient(active, `consecutive-timeouts:${operation}`)
        }
        return Effect.void
      })
    const client: TigerBeetleRequestClient = {
      request: <A>(operation: string, execute: (active: TigerBeetleClient) => Promise<A>) =>
        Effect.suspend(() => {
          let observedClient: ActiveTigerBeetleClient | undefined
          return tigerBeetleRequest(
            getClient,
            invalidateClient,
            recordSuccess,
            (active) => {
              observedClient = active
            },
            operation,
            execute,
          ).pipe(
            operationTimeoutOrElse({
              duration: config.operationTimeoutMs,
              orElse: () =>
                (observedClient !== undefined ? recordTransportTimeout(observedClient, operation) : Effect.void).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new TigerBeetleTransportError(
                        operation,
                        `TigerBeetle ${operation} timed out after ${config.operationTimeoutMs}ms`,
                      ),
                    ),
                  ),
                ),
            }),
          )
        }),
    }
    return { ...client, generation: () => generation }
  })
