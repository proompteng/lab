import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Effect } from 'effect'
import { HttpClient } from 'effect/http'
import { runWithLayer } from './restate-daily-sleeves-server'

const destinations: string[] = []
const proxy = createServer((request, response) => response.end(request.url))
proxy.on('connect', (request, socket) => {
  destinations.push(request.url ?? '')
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
})
proxy.listen(0, '127.0.0.1')
await once(proxy, 'listening')
try {
  const address = proxy.address()
  assert(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  process.env['HTTPS_PROXY'] = origin
  process.env['HTTP_PROXY'] = origin
  process.env['NO_PROXY'] = '127.0.0.1'
  const read = (url: string) =>
    runWithLayer(HttpClient.get(url).pipe(Effect.flatMap((response) => response.text)), AbortSignal.timeout(3000))
  await assert.rejects(read('https://calendar.invalid/v2/calendar'))
  assert.deepEqual(destinations, ['calendar.invalid:443'])
  assert.equal(await read(`${origin}/internal`), '/internal')
  assert.deepEqual(destinations, ['calendar.invalid:443'])
} finally {
  proxy.close()
  proxy.closeAllConnections()
}
