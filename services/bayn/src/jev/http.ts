import { proxyHttpClientLayer, type ProxyDependencies } from '../proxy-http'
import { JevError } from './client'
import { JevFailure } from './contract'

export const JevHttpClientLive = (proxyUrl: string, dependencies?: ProxyDependencies) =>
  proxyHttpClientLayer(
    proxyUrl,
    (stage, cause) =>
      new JevError({
        failure: stage === 'origin' ? JevFailure.Request : JevFailure.Transport,
        message:
          stage === 'origin'
            ? 'Jev proxy must be an HTTP or HTTPS origin without credentials'
            : 'Jev proxy dispatcher acquisition failed',
        cause,
      }),
    dependencies,
  )
