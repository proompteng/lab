import Undici, { EnvHttpProxyAgent, Pool, type Dispatcher1Wrapper } from '@effect/platform-node/Undici'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'

const envProxyConnectTimeoutMs = 4_500
const envProxyConnections = 8

export const envProxyAgentOptions = (): EnvHttpProxyAgent.Options => ({
  // Keep tunnels warm across the one-minute bar cadence, with a bounded upstream burst.
  keepAliveTimeout: 65_000,
  keepAliveMaxTimeout: 120_000,
  connections: envProxyConnections,
  // Skip Undici's HTTP/2 protocol probe gate so concurrent tunnels open in parallel on cold pools.
  allowH2: false,
  // Exceeds Squid's 4s connect_timeout so real 503 responses arrive before the client aborts.
  connectTimeout: envProxyConnectTimeoutMs,
  // Bound stalled HTTP CONNECT handshakes without capping slow post-CONNECT or direct NO_PROXY responses.
  clientFactory: (origin, opts) =>
    new Pool(origin, {
      ...opts,
      allowH2: false,
      connections: envProxyConnections,
      headersTimeout: envProxyConnectTimeoutMs,
      bodyTimeout: envProxyConnectTimeoutMs,
    }),
})

/**
 * Provides a Fetch implementation backed by Undici's `EnvHttpProxyAgent` in Node.
 *
 * Bundled `undici@8` initializes `Symbol.for('undici.globalDispatcher.2')` with a bare direct
 * `Agent` and writes a `Dispatcher1Wrapper` over Node 24's `Symbol.for('undici.globalDispatcher.1')`,
 * clobbering `NODE_USE_ENV_PROXY=1`. Passing an explicit `EnvHttpProxyAgent` dispatcher preserves
 * `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` routing across all `FetchHttpClient` callers.
 * Under Bun (where `Dispatcher1Wrapper` is absent and `fetch` reads env proxies natively), falls
 * back cleanly to `globalThis.fetch`.
 */
export const envProxyFetchLayer = Layer.effect(
  FetchHttpClient.Fetch,
  Effect.gen(function* () {
    const Wrapper = Undici.Dispatcher1Wrapper as (new (dispatcher: EnvHttpProxyAgent) => Dispatcher1Wrapper) | undefined
    if (typeof Wrapper !== 'function') return fetch
    const dispatcher = yield* Effect.acquireRelease(
      Effect.sync(() => new Wrapper(new EnvHttpProxyAgent(envProxyAgentOptions()))),
      (agent) => Effect.promise(() => agent.destroy()),
    )
    const wrappedFetch: typeof fetch = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const options: NonNullable<Parameters<typeof fetch>[1]> = { ...init }
        Reflect.set(options, 'dispatcher', dispatcher)
        return fetch(input, options)
      },
      fetch,
    )
    return wrappedFetch
  }),
)

export const envProxyHttpClientLayer = Layer.merge(FetchHttpClient.layer, envProxyFetchLayer)
