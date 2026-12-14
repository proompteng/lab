import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'

// Exercise the patched SDK connection directly and via ConnectionPool to catch late terminal events
// after single-use readiness and pool listeners have already been consumed.
const kafkaEntry = import.meta.resolve('@platformatic/kafka')
const { Connection } = await import(new URL('./network/connection.js', kafkaEntry))
const { ConnectionPool } = await import(new URL('./network/connection-pool.js', kafkaEntry))
const { Writer } = await import(new URL('./protocol/writer.js', kafkaEntry))

const mode = process.argv[2] ?? 'fin-apiversions'
assert.ok(['fin-apiversions', 'auth-fail-rst', 'handshake-fail-rst', 'connect-timeout'].includes(mode))

const frameResponse = (correlationId, payload, taggedHeader = false) => {
  const headerLength = 4 + (taggedHeader ? 1 : 0)
  const total = headerLength + payload.length
  const buffer = Buffer.alloc(4 + total)
  buffer.writeInt32BE(total, 0)
  buffer.writeInt32BE(correlationId, 4)
  if (taggedHeader) buffer[8] = 0
  payload.copy(buffer, 4 + headerLength)
  return buffer
}

const apiVersionsResponse = (correlationId) => {
  const writer = Writer.create()
  writer.appendInt16(0)
  writer.appendInt32(3)
  for (const [apiKey, minVersion, maxVersion] of [
    [18, 0, 3],
    [17, 0, 1],
    [36, 0, 2],
  ])
    writer.appendInt16(apiKey).appendInt16(minVersion).appendInt16(maxVersion)
  writer.appendInt32(0)
  return frameResponse(correlationId, writer.buffer, false)
}

const handshakeResponse = (correlationId, errorCode, mechanisms) => {
  const writer = Writer.create()
  writer.appendInt16(errorCode)
  writer.appendInt32(mechanisms.length)
  for (const mechanism of mechanisms) writer.appendString(mechanism, false)
  return frameResponse(correlationId, writer.buffer, false)
}

const authFailedResponse = (correlationId) => {
  const writer = Writer.create()
  writer.appendInt16(58)
  writer.appendString('Authentication failed', true)
  writer.appendBytes(Buffer.alloc(0), true)
  writer.appendInt64(0n)
  writer.appendTaggedFields()
  return frameResponse(correlationId, writer.buffer, true)
}

let versionRequests = 0
let resetsSent = 0
const server = createServer((socket) => {
  let buffer = Buffer.alloc(0)
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 4) {
      const length = buffer.readInt32BE(0)
      if (buffer.length < 4 + length) break
      const apiKey = buffer.readInt16BE(4)
      const correlationId = buffer.readInt32BE(8)
      buffer = buffer.subarray(4 + length)
      if (apiKey === 18) {
        versionRequests++
        if (mode === 'fin-apiversions') {
          socket.end()
          return
        }
        socket.write(apiVersionsResponse(correlationId))
      } else if (apiKey === 17) {
        if (mode === 'handshake-fail-rst') {
          socket.write(handshakeResponse(correlationId, 33, ['PLAIN']))
          socket.once('end', () => {
            resetsSent++
            socket.resetAndDestroy()
          })
          return
        }
        if (mode === 'connect-timeout') return
        socket.write(handshakeResponse(correlationId, 0, ['SCRAM-SHA-512']))
      } else if (apiKey === 36 && mode === 'auth-fail-rst') {
        socket.write(authFailedResponse(correlationId))
        socket.once('end', () => {
          resetsSent++
          socket.resetAndDestroy()
        })
      }
    }
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const { port } = server.address()
  const options = {
    sasl: { mechanism: 'SCRAM-SHA-512', username: 'fixture', password: 'fixture' },
    timeout: 1_000,
    connectTimeout: mode === 'connect-timeout' ? 80 : 1_000,
    requestTimeout: 1_000,
  }
  const expected =
    mode === 'fin-apiversions'
      ? /connection closed/i
      : mode === 'connect-timeout'
        ? /timed out/i
        : /connection to 127\.0\.0\.1:\d+ failed/i
  const connection = new Connection('bayn-sasl-close-test', options)
  await assert.rejects(connection.connect('127.0.0.1', port), expected)
  await delay(20)
  await nextTurn()
  const pool = new ConnectionPool('bayn-sasl-close-pool-test', options)
  try {
    await assert.rejects(pool.get({ host: '127.0.0.1', port }), expected)
    await delay(20)
    await nextTurn()
  } finally {
    await pool.close()
  }
  assert.equal(versionRequests, 2)
  if (mode === 'auth-fail-rst' || mode === 'handshake-fail-rst') assert.equal(resetsSent, 2)
  console.log(`${mode}: Kafka socket closed during SASL setup`)
} finally {
  const closed = once(server, 'close')
  server.closeAllConnections?.()
  server.close()
  await closed
}
