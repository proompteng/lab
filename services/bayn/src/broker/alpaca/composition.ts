import { Effect, Layer } from 'effect'
import { HttpClient } from 'effect/http'

import type { BrokerConnection } from '../connection'
import { BrokerReadError } from './failures'
import { AlpacaHttpClient, alpacaHttpLayer, alpacaMutationProxyConnections } from './http'
import {
  BrokerSession,
  BrokerSessionAcquisitionError,
  BrokerSessionAcquisitionStage,
  cachedLayer as brokerSessionLayer,
} from './session'
import { BrokerRead } from './model'
import { BrokerObservations } from './observed-snapshot'

const brokerSessionAcquisitionError = (
  connection: BrokerConnection,
  cause: BrokerReadError,
): BrokerSessionAcquisitionError =>
  new BrokerSessionAcquisitionError({
    stage: BrokerSessionAcquisitionStage.Connection,
    provider: connection.provider,
    environment: connection.environment,
    baseUrl: connection.baseUrl,
    expectedAccountId: connection.expectedAccountId,
    cause,
  })

const mapHttpAcquisitionError = (
  connection: BrokerConnection,
  http: Layer.Layer<HttpClient.HttpClient, BrokerReadError>,
): Layer.Layer<HttpClient.HttpClient, BrokerSessionAcquisitionError> =>
  http.pipe(
    Layer.catchTag('BrokerReadError', (cause) =>
      Layer.effectContext(Effect.fail(brokerSessionAcquisitionError(connection, cause))),
    ),
  )

export const AlpacaBrokerResourcesLive = (
  connection: BrokerConnection,
  http?: Layer.Layer<HttpClient.HttpClient, BrokerReadError>,
  mutationHttp?: Layer.Layer<HttpClient.HttpClient, BrokerReadError>,
): Layer.Layer<BrokerSession | BrokerRead | AlpacaHttpClient, BrokerSessionAcquisitionError, BrokerObservations> => {
  const readHttp = mapHttpAcquisitionError(connection, http ?? alpacaHttpLayer(connection))
  const writeHttp =
    mutationHttp !== undefined
      ? mapHttpAcquisitionError(connection, mutationHttp)
      : http !== undefined
        ? readHttp
        : mapHttpAcquisitionError(
            connection,
            alpacaHttpLayer(connection, undefined, { connections: alpacaMutationProxyConnections }),
          )
  const session = brokerSessionLayer(connection).pipe(Layer.provide(readHttp))
  const client = Layer.effect(AlpacaHttpClient, HttpClient.HttpClient).pipe(Layer.provide(writeHttp))
  return Layer.merge(session, client)
}
