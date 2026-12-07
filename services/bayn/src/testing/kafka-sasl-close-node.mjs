import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'

// Exercise the patched SDK connection directly to catch late terminal events before the pool can consume them.
const { Connection } = await import(new URL('./network/connection.js', import.meta.resolve('@platformatic/kafka')))
let versionRequests = 0
const server = createServer((socket) => {
  socket.once('data', () => {
    versionRequests++
    socket.end()
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const { port } = server.address()
  const connection = new Connection('bayn-sasl-close-test', {
    sasl: { mechanism: 'SCRAM-SHA-512', username: 'fixture', password: 'fixture' },
    timeout: 1_000,
    connectTimeout: 1_000,
    requestTimeout: 1_000,
  })
  await assert.rejects(connection.connect('127.0.0.1', port), /connection closed/i)
  await nextTurn()
  assert.equal(versionRequests, 1)
  console.log('Kafka socket closed during SASL setup')
} finally {
  const closed = once(server, 'close')
  server.close()
  await closed
}
