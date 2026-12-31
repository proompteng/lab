import { Result } from 'effect'

export type InvalidBrokerProxyUrlReason =
  | 'INVALID_URL'
  | 'HTTP_OR_HTTPS_REQUIRED'
  | 'CREDENTIALS_FORBIDDEN'
  | 'ORIGIN_REQUIRED'

export interface InvalidBrokerProxyUrlFailure {
  readonly _tag: 'InvalidBrokerProxyUrl'
  readonly reason: InvalidBrokerProxyUrlReason
}

const parseUrl = (value: string): Result.Result<URL, 'INVALID_URL'> =>
  Result.try({
    try: () => new URL(value),
    catch: () => 'INVALID_URL' as const,
  })

const invalidBrokerProxyUrl = (reason: InvalidBrokerProxyUrlReason): InvalidBrokerProxyUrlFailure => ({
  _tag: 'InvalidBrokerProxyUrl',
  reason,
})

export const decodeBrokerProxyUrl = (value: string): Result.Result<string, InvalidBrokerProxyUrlFailure> =>
  Result.flatMap(parseUrl(value), (url) => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return Result.fail(invalidBrokerProxyUrl('HTTP_OR_HTTPS_REQUIRED'))
    }
    if (url.username !== '' || url.password !== '') {
      return Result.fail(invalidBrokerProxyUrl('CREDENTIALS_FORBIDDEN'))
    }
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      return Result.fail(invalidBrokerProxyUrl('ORIGIN_REQUIRED'))
    }
    return Result.succeed(url.origin)
  }).pipe(Result.mapError((failure) => (failure === 'INVALID_URL' ? invalidBrokerProxyUrl(failure) : failure)))
