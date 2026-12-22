import * as Undici from '@effect/platform-node/Undici'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'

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
    const Wrapper = Undici.Dispatcher1Wrapper as
      | (new (dispatcher: Undici.EnvHttpProxyAgent) => Undici.Dispatcher1Wrapper)
      | undefined
    if (typeof Wrapper !== 'function') return fetch
    const dispatcher = yield* Effect.acquireRelease(
      Effect.sync(() => new Wrapper(new Undici.EnvHttpProxyAgent())),
      (agent) => Effect.promise(() => agent.destroy()),
    )
    return Object.assign(
      (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const options = { ...init, dispatcher }
        return fetch(input, options)
      },
      { preconnect: fetch.preconnect },
    )
  }),
)

export const envProxyHttpClientLayer = Layer.merge(FetchHttpClient.layer, envProxyFetchLayer)
