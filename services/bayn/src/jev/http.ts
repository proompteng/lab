import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Layer, Redacted } from 'effect'

import { decodeBrokerProxyUrl } from '../broker/connection'
import { JevError } from './client'
import { JevFailure } from './contract'

interface ProxyDependencies {
  readonly create: (url: string) => Undici.Dispatcher
  readonly destroy: (dispatcher: Undici.Dispatcher) => Promise<void>
}

/** Exceeds the 60s bar cadence so CONNECT/TLS connections stay warm across consecutive minute cycles. */
export const jevProxyKeepAliveTimeoutMs = 65_000
export const jevProxyKeepAliveMaxTimeoutMs = 120_000
/** Caps simultaneous in-flight HTTP/1.1 TypeSafe connections below upstream burst-limit spikes across 17+ symbols. */
export const jevProxyMaxConnections = 8

export const jevProxyAgentOptions = (uri: string): Undici.ProxyAgent.Options => ({
  uri,
  keepAliveTimeout: jevProxyKeepAliveTimeoutMs,
  keepAliveMaxTimeout: jevProxyKeepAliveMaxTimeoutMs,
  connections: jevProxyMaxConnections,
})

export const JevHttpClientLive = (
  proxyUrl: string,
  dependencies: ProxyDependencies = {
    create: (uri) => new Undici.ProxyAgent(jevProxyAgentOptions(uri)),
    destroy: (dispatcher) => dispatcher.destroy(),
  },
) =>
  NodeHttpClient.layerUndiciNoDispatcher.pipe(
    Layer.provide(
      Layer.effect(
        NodeHttpClient.Dispatcher,
        Effect.acquireRelease(
          Effect.fromResult(decodeBrokerProxyUrl(proxyUrl)).pipe(
            Effect.mapError(
              (cause) =>
                new JevError({
                  failure: JevFailure.Request,
                  message: 'Jev proxy must be an HTTP or HTTPS origin without credentials',
                  cause: Redacted.make(cause),
                }),
            ),
            Effect.flatMap((origin) =>
              Effect.try({
                try: () => dependencies.create(origin),
                catch: (cause) =>
                  new JevError({
                    failure: JevFailure.Transport,
                    message: 'Jev proxy dispatcher acquisition failed',
                    cause: Redacted.make(cause),
                  }),
              }),
            ),
          ),
          (dispatcher) => Effect.promise(() => dependencies.destroy(dispatcher)),
        ),
      ),
    ),
  )
