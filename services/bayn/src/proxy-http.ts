import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import { Effect, Layer, Redacted } from 'effect'

import { decodeBrokerProxyUrl } from './proxy-url'

export interface ProxyDependencies {
  readonly create: (url: string) => Undici.Dispatcher
  readonly destroy: (dispatcher: Undici.Dispatcher) => Promise<void>
}

export const proxyAgentOptions = (uri: string): Undici.ProxyAgent.Options => ({
  uri,
  // Keep tunnels warm across the one-minute bar cadence, with a bounded upstream burst.
  keepAliveTimeout: 65_000,
  keepAliveMaxTimeout: 120_000,
  connections: 8,
})

const defaultProxy: ProxyDependencies = {
  create: (uri) => new Undici.ProxyAgent(proxyAgentOptions(uri)),
  destroy: (dispatcher) => dispatcher.destroy(),
}

export const proxyHttpClientLayer = <E>(
  proxyUrl: string,
  failure: (stage: 'origin' | 'dispatcher', cause: Redacted.Redacted<unknown>) => E,
  dependencies: ProxyDependencies = defaultProxy,
) => {
  const acquire = Effect.fromResult(decodeBrokerProxyUrl(proxyUrl)).pipe(
    Effect.mapError((cause) => failure('origin', Redacted.make(cause))),
    Effect.flatMap((origin) =>
      Effect.try({
        try: () => dependencies.create(origin),
        catch: (cause) => failure('dispatcher', Redacted.make(cause)),
      }),
    ),
  )
  const dispatcher = Effect.acquireRelease(acquire, (agent) => Effect.promise(() => dependencies.destroy(agent)))
  return NodeHttpClient.layerUndiciNoDispatcher.pipe(Layer.provide(Layer.effect(NodeHttpClient.Dispatcher, dispatcher)))
}
