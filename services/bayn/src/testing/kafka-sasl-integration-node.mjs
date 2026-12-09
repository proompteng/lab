import assert from 'node:assert/strict'
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { Deferred, Effect, Exit, Logger, Redacted, Scope } from 'effect'
import { MarketChangeReason } from '../execution/events.ts'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap.ts'
import { makeKafkaMarketProjection, platformaticProjectionTransport } from '../market-data/streaming/kafka.ts'
import { historicalRawArrivals } from './historical-streaming-fixture.ts'
import { streamingFixture } from './streaming-market-fixture.ts'

const kafkaEntry = import.meta.resolve('@platformatic/kafka')
const { Writer } = await import(new URL('./protocol/writer.js', kafkaEntry))
const { Reader } = await import(new URL('./protocol/reader.js', kafkaEntry))
const { createRecordsBatch } = await import(new URL('./protocol/records.js', kafkaEntry))

const mode = process.argv[2] ?? 'fin-apiversions'
assert.ok(['fin-apiversions', 'auth-fail-rst'].includes(mode))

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

const xorBuffer = (left, right) => {
  const result = Buffer.alloc(left.length)
  for (let index = 0; index < left.length; index++) result[index] = left[index] ^ right[index]
  return result
}

const createScramBroker = ({ username, password, logs, firstFault }) => {
  const salt = randomBytes(16)
  const saltBase64 = salt.toString('base64')
  const iterations = 4096
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 64, 'sha512')
  const clientKey = createHmac('sha512', saltedPassword).update('Client Key').digest()
  const storedKey = createHash('sha512').update(clientKey).digest()
  const serverKey = createHmac('sha512', saltedPassword).update('Server Key').digest()
  const stats = { connections: 0, faultsInjected: 0, scramSuccesses: 0, leaveGroups: 0 }
  let port = 0
  const server = createServer((socket) => {
    const connectionIndex = ++stats.connections
    const fault = connectionIndex === 1 ? firstFault : 'none'
    let buffer = Buffer.alloc(0)
    let sasl = { stage: 'init' }
    let memberId = `bayn-sasl-member-${connectionIndex}`
    const assignmentsByMember = new Map()
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 4) {
        const length = buffer.readInt32BE(0)
        if (buffer.length < 4 + length) break
        const frame = buffer.subarray(4, 4 + length)
        buffer = buffer.subarray(4 + length)
        const reader = Reader.from(frame)
        const apiKey = reader.readInt16()
        const apiVersion = reader.readInt16()
        const correlationId = reader.readInt32()
        reader.readNullableString(false)
        if ((apiKey === 36 && apiVersion >= 2) || (apiKey === 18 && apiVersion >= 3)) reader.readTaggedFields()

        if (apiKey === 18) {
          if (fault === 'fin-apiversions') {
            stats.faultsInjected++
            socket.end()
            return
          }
          const apis = [
            [18, 0, 3],
            [17, 0, 1],
            [36, 0, 2],
            [3, 1, 1],
            [2, 2, 2],
            [10, 0, 0],
            [11, 2, 2],
            [14, 1, 1],
            [12, 0, 0],
            [13, 0, 0],
            [1, 4, 4],
          ]
          const writer = Writer.create().appendInt16(0)
          if (apiVersion >= 3) {
            writer
              .appendArray(
                apis,
                (arrayWriter, [key, min, max]) =>
                  arrayWriter.appendInt16(key).appendInt16(min).appendInt16(max).appendTaggedFields(),
                true,
                false,
              )
              .appendInt32(0)
              .appendTaggedFields()
          } else {
            writer.appendInt32(apis.length)
            for (const [key, min, max] of apis) writer.appendInt16(key).appendInt16(min).appendInt16(max)
            if (apiVersion >= 1) writer.appendInt32(0)
          }
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 17) {
          const mechanism = reader.readString(false)
          assert.equal(mechanism, 'SCRAM-SHA-512')
          sasl = { stage: 'handshake' }
          const writer = Writer.create().appendInt16(0).appendInt32(1).appendString('SCRAM-SHA-512', false)
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 36) {
          const authBytes = reader.readBytes(apiVersion >= 2)
          if (apiVersion >= 2) reader.readTaggedFields()
          const message = authBytes.toString('utf8')
          if (sasl.stage === 'handshake') {
            if (fault === 'auth-fail-rst') {
              stats.faultsInjected++
              const writer = Writer.create()
                .appendInt16(58)
                .appendString('Authentication failed', true)
                .appendBytes(Buffer.alloc(0), true)
                .appendInt64(0n)
                .appendTaggedFields()
              socket.write(frameResponse(correlationId, writer.buffer, true))
              socket.once('end', () => socket.resetAndDestroy())
              return
            }
            assert.ok(message.startsWith('n,,'))
            const clientFirstBare = message.slice(3)
            const parts = Object.fromEntries(
              clientFirstBare.split(',').map((entry) => [entry.slice(0, 1), entry.slice(2)]),
            )
            assert.equal(parts.n, username)
            const serverNonce = parts.r + randomBytes(12).toString('base64url')
            const serverFirst = `r=${serverNonce},s=${saltBase64},i=${iterations}`
            sasl = { stage: 'server-first', clientFirstBare, serverFirst }
            const writer = Writer.create()
              .appendInt16(0)
              .appendString(null, true)
              .appendBytes(Buffer.from(serverFirst, 'utf8'), true)
              .appendInt64(0n)
              .appendTaggedFields()
            socket.write(frameResponse(correlationId, writer.buffer, true))
          } else if (sasl.stage === 'server-first') {
            const proofIndex = message.lastIndexOf(',p=')
            assert.ok(proofIndex > 0)
            const clientFinalWithoutProof = message.slice(0, proofIndex)
            const clientProof = Buffer.from(message.slice(proofIndex + 3), 'base64')
            const authMessage = `${sasl.clientFirstBare},${sasl.serverFirst},${clientFinalWithoutProof}`
            const clientSignature = createHmac('sha512', storedKey).update(authMessage).digest()
            const recoveredClientKey = xorBuffer(clientProof, clientSignature)
            assert.deepEqual(createHash('sha512').update(recoveredClientKey).digest(), storedKey)
            const serverSignature = createHmac('sha512', serverKey).update(authMessage).digest().toString('base64')
            sasl = { stage: 'authenticated' }
            stats.scramSuccesses++
            const writer = Writer.create()
              .appendInt16(0)
              .appendString(null, true)
              .appendBytes(Buffer.from(`v=${serverSignature}`, 'utf8'), true)
              .appendInt64(0n)
              .appendTaggedFields()
            socket.write(frameResponse(correlationId, writer.buffer, true))
          }
        } else if (apiKey === 3) {
          assert.equal(sasl.stage, 'authenticated')
          const requestedTopics = reader.readArray((arrayReader) => arrayReader.readString(false), false, false)
          const topics = requestedTopics.length > 0 ? requestedTopics : [...logs.keys()]
          const writer = Writer.create()
            .appendInt32(1)
            .appendInt32(1)
            .appendString('127.0.0.1', false)
            .appendInt32(port)
            .appendString(null, false)
            .appendInt32(1)
            .appendInt32(topics.length)
          for (const topic of topics) {
            writer
              .appendInt16(0)
              .appendString(topic, false)
              .appendBoolean(false)
              .appendInt32(1)
              .appendInt16(0)
              .appendInt32(0)
              .appendInt32(1)
              .appendInt32(1)
              .appendInt32(1)
              .appendInt32(1)
              .appendInt32(1)
          }
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 2) {
          assert.equal(sasl.stage, 'authenticated')
          reader.readInt32()
          reader.readInt8()
          const topics = reader.readArray(
            (topicReader) => ({
              name: topicReader.readString(false),
              partitions: topicReader.readArray(
                (partitionReader) => ({
                  partitionIndex: partitionReader.readInt32(),
                  timestamp: partitionReader.readInt64(),
                }),
                false,
                false,
              ),
            }),
            false,
            false,
          )
          const writer = Writer.create().appendInt32(0).appendInt32(topics.length)
          for (const topic of topics) {
            const list = logs.get(topic.name) ?? []
            const endOffset = list.length === 0 ? 0n : BigInt(list[list.length - 1].offset) + 1n
            writer.appendString(topic.name, false).appendInt32(topic.partitions.length)
            for (const partition of topic.partitions) {
              let offset = 0n
              let timestamp = 0n
              if (partition.timestamp === -2n) offset = list.length === 0 ? 0n : BigInt(list[0].offset)
              else if (partition.timestamp === -1n) offset = endOffset
              else {
                const match = list.find((record) => BigInt(record.timestampMs) >= partition.timestamp)
                offset = match ? BigInt(match.offset) : -1n
                timestamp = match ? BigInt(match.timestampMs) : -1n
              }
              writer.appendInt32(partition.partitionIndex).appendInt16(0).appendInt64(timestamp).appendInt64(offset)
            }
          }
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 10) {
          const writer = Writer.create()
            .appendInt16(0)
            .appendInt32(1)
            .appendString('127.0.0.1', false)
            .appendInt32(port)
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 11) {
          reader.readString(false)
          reader.readInt32()
          reader.readInt32()
          const requestedMemberId = reader.readString(false)
          reader.readString(false)
          const protocols = reader.readArray(
            (protocolReader) => ({
              name: protocolReader.readString(false),
              metadata: protocolReader.readBytes(false),
            }),
            false,
            false,
          )
          if (requestedMemberId) memberId = requestedMemberId
          const chosen = protocols[0]
          const writer = Writer.create()
            .appendInt32(0)
            .appendInt16(0)
            .appendInt32(1)
            .appendString(chosen.name, false)
            .appendString(memberId, false)
            .appendString(memberId, false)
            .appendInt32(1)
            .appendString(memberId, false)
            .appendBytes(chosen.metadata, false)
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 14) {
          reader.readString(false)
          reader.readInt32()
          const requestedMemberId = reader.readString(false)
          const assignments = reader.readArray(
            (assignmentReader) => ({
              memberId: assignmentReader.readString(false),
              assignment: assignmentReader.readBytes(false),
            }),
            false,
            false,
          )
          for (const entry of assignments) assignmentsByMember.set(entry.memberId, entry.assignment)
          const writer = Writer.create()
            .appendInt32(0)
            .appendInt16(0)
            .appendBytes(assignmentsByMember.get(requestedMemberId) ?? Buffer.alloc(0), false)
          socket.write(frameResponse(correlationId, writer.buffer, false))
        } else if (apiKey === 12) {
          socket.write(frameResponse(correlationId, Writer.create().appendInt16(0).buffer, false))
        } else if (apiKey === 13) {
          stats.leaveGroups++
          socket.write(frameResponse(correlationId, Writer.create().appendInt16(0).buffer, false))
        } else if (apiKey === 1) {
          assert.equal(sasl.stage, 'authenticated')
          reader.readInt32()
          const maxWaitMs = reader.readInt32()
          reader.readInt32()
          reader.readInt32()
          reader.readInt8()
          const topics = reader.readArray(
            (topicReader) => ({
              topic: topicReader.readString(false),
              partitions: topicReader.readArray(
                (partitionReader) => ({
                  partition: partitionReader.readInt32(),
                  fetchOffset: partitionReader.readInt64(),
                  maxBytes: partitionReader.readInt32(),
                }),
                false,
                false,
              ),
            }),
            false,
            false,
          )
          let delivered = false
          const writer = Writer.create().appendInt32(0).appendInt32(topics.length)
          for (const topic of topics) {
            const list = logs.get(topic.topic) ?? []
            const endOffset = list.length === 0 ? 0n : BigInt(list[list.length - 1].offset) + 1n
            writer.appendString(topic.topic, false).appendInt32(topic.partitions.length)
            for (const partition of topic.partitions) {
              const matching = list.filter((record) => BigInt(record.offset) >= partition.fetchOffset)
              writer
                .appendInt32(partition.partition)
                .appendInt16(0)
                .appendInt64(endOffset)
                .appendInt64(endOffset)
                .appendInt32(0)
              if (matching.length > 0) {
                delivered = true
                const firstOffset = BigInt(matching[0].offset)
                const batchWriter = createRecordsBatch(
                  matching.map((record) => ({
                    topic: topic.topic,
                    partition: partition.partition,
                    key: null,
                    value: Buffer.from(record.value, 'utf8'),
                    headers: new Map(),
                    timestamp: BigInt(record.timestampMs),
                  })),
                  { partitionLeaderEpoch: 1 },
                )
                const batchBytes = Buffer.from(batchWriter.buffer)
                batchBytes.writeBigInt64BE(firstOffset, 0)
                writer.appendBytes(batchBytes, false)
              } else {
                writer.appendBytes(Buffer.alloc(0), false)
              }
            }
          }
          const send = () => {
            if (!socket.destroyed) socket.write(frameResponse(correlationId, writer.buffer, false))
          }
          if (delivered) send()
          else setTimeout(send, Math.min(maxWaitMs, 40))
        } else {
          throw new Error(`Unexpected Kafka API key=${apiKey} version=${apiVersion}`)
        }
      }
    })
  })
  return {
    stats,
    async start() {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      port = server.address().port
      return port
    },
    async stop() {
      const closed = once(server, 'close')
      server.closeAllConnections?.()
      server.close()
      await closed
    },
  }
}

const fixture = streamingFixture()
const rangeStartMs = Date.parse(fixture.query.rangeStartAt)
const raw = historicalRawArrivals(fixture.snapshot, Date.parse(fixture.query.observedAt)).map(({ record }) => ({
  topic: record.topic,
  offset: record.offset,
  timestampMs: Date.parse(JSON.parse(record.value).ingestTs),
  value: record.value,
}))
const features = [...fixture.cut.projection.features.values()].flat().map((feature) => ({
  topic: feature.topic,
  offset: feature.offset,
  timestampMs: feature.value.computedAtMs,
  value: JSON.stringify(feature.value),
}))
const source = {
  universeId: fixture.protocol.universeId,
  universeSymbolHash: fixture.protocol.universeSymbolHash,
  symbols: fixture.protocol.universe,
  topics: { ...fixture.protocol.sourceTopics, features: fixture.protocol.streamingInput.featureTopic },
}

// Prepend one pre-cutoff bar at offset 0 and shift retained bar offsets by +1 to assert the
// bootstrap ProducerClock cutoff skips older retained records while consuming every in-window bar.
const logs = new Map()
const barRecords = raw.filter((record) => record.topic === source.topics.bars)
const expectedBars = barRecords.length
const preCutoffBar = {
  ...barRecords[0],
  offset: '0',
  timestampMs: rangeStartMs - 60_000,
}
logs.set(source.topics.bars, [
  preCutoffBar,
  ...barRecords.map((record, index) => ({ ...record, offset: String(index + 1) })),
])
for (const topic of [source.topics.quotes, source.topics.trades]) {
  logs.set(
    topic,
    raw
      .filter((record) => record.topic === topic)
      .sort((left, right) => Number(BigInt(left.offset) - BigInt(right.offset))),
  )
}
logs.set(
  source.topics.features,
  features.sort((left, right) => Number(BigInt(left.offset) - BigInt(right.offset))),
)

const broker = createScramBroker({
  username: 'bayn-fixture',
  password: 'fixture-password-scram',
  logs,
  firstFault: mode,
})
const port = await broker.start()
const scope = Effect.runSync(Scope.make())
try {
  const cut = await Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make()
      const projection = yield* makeKafkaMarketProjection(
        {
          brokers: [`127.0.0.1:${port}`],
          username: 'bayn-fixture',
          password: Redacted.make('fixture-password-scram'),
          groupPrefix: 'bayn-sasl-integration',
          operationTimeoutMs: 2_000,
          bootstrapTimeoutMs: 10_000,
          timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
        },
        [source],
        platformaticProjectionTransport,
        rangeStartMs,
        undefined,
        {
          changed: (reason) =>
            reason === MarketChangeReason.Ready ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void,
        },
      ).pipe(Effect.provideService(Scope.Scope, scope))
      yield* Deferred.await(ready).pipe(Effect.timeout('8 seconds'))
      yield* projection.check
      return yield* projection.read
    }).pipe(Effect.provide(Logger.layer([]))),
  )
  const barsPartition = cut.bootstrap.partitions.find((partition) => partition.topic === source.topics.bars)
  assert.deepEqual(barsPartition, {
    topic: source.topics.bars,
    partition: 0,
    logStartOffset: '0',
    startOffset: '1',
    endOffset: String(expectedBars + 1),
  })
  const observedBars = [...cut.projection.bars.values()].reduce((sum, entries) => sum + entries.length, 0)
  assert.equal(observedBars, expectedBars)
  assert.equal(cut.projection.sequence, raw.length + features.length)
  assert.equal(cut.projection.rejections.size, 0)
  assert.equal(broker.stats.faultsInjected, 1)
  assert.ok(broker.stats.scramSuccesses >= 1)
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  await broker.stop()
}
assert.equal(broker.stats.leaveGroups, 1)
console.log(`${mode}: Kafka SCRAM-SHA-512 reconnect recovered and consumed ${expectedBars} bars`)
