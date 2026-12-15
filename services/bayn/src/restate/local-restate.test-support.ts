import { createServer } from 'node:http2'
import { describe } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { Config, Effect, Option } from 'effect'

import { acquireRestateHttp2Server } from './restate-http2-server'

const admin = Effect.runSync(Config.option(Config.String('BAYN_TEST_RESTATE_ADMIN_URL'))).pipe(Option.getOrUndefined)
const ingress = Effect.runSync(Config.option(Config.String('BAYN_TEST_RESTATE_INGRESS_URL'))).pipe(
  Option.getOrUndefined,
)
export const describeRestate = admin === undefined || ingress === undefined ? describe.skip : describe

export const json = (url: string, body?: unknown, headers?: Record<string, string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        signal,
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        headers: { 'content-type': 'application/json', ...headers },
      })
      if (!response.ok) throw new Error(`Local Restate returned ${response.status}: ${await response.text()}`)
      return response.json() as Promise<unknown>
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error('Local Restate request failed', { cause })),
  })

// SDK definitions deliberately hide implementation options in their public client type.
// Override only the test endpoint, rather than weakening production's operation deadline.
export const alwaysReplay = <A extends { name: string }>(service: A): A => {
  const definition = service as A & { options?: restate.ObjectOptions }
  definition.options = { ...definition.options, inactivityTimeout: 0 }
  return service
}
export const localTargets = () => {
  if (admin === undefined || ingress === undefined) throw new Error('Missing local Restate URLs')
  for (const target of [admin, ingress])
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(target).hostname))
      throw new Error('Restate integration targets must be local')
  return { admin, ingress }
}
export const deployRestate = (
  adminUrl: string,
  services: Parameters<typeof restate.createEndpointHandler>[0]['services'],
) =>
  Effect.gen(function* () {
    const server = createServer(restate.createEndpointHandler({ services }))
    yield* acquireRestateHttp2Server(server, 0)
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing endpoint address')
    yield* json(`${adminUrl}/deployments`, { uri: `http://host.docker.internal:${address.port}`, force: true })
  })
