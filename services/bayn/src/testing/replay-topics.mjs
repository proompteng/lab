import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Admin } from '@platformatic/kafka'

const { BAYN_TEST_KAFKA_USERNAME: username, BAYN_TEST_KAFKA_PASSWORD: password } = process.env
assert.match(username, /^bayn-fixture-[a-f0-9]{16}$/)
const admin = new Admin({
  bootstrapBrokers: ['127.0.0.1:19092'],
  sasl: { mechanism: 'SCRAM-SHA-512', username, password },
  clientId: username,
})
const topics = [
  'torghut.trades.v1',
  'torghut.quotes.v1',
  'torghut.bars.1m.v1',
  'torghut.status.v1',
  'torghut.ta.bars.1s.v1',
  'torghut.ta.signals.v1',
  'torghut.market-features.v1',
  'torghut.technical-features.v1',
]
try {
  const previous = (await admin.listTopics()).filter((topic) => topics.includes(topic))
  if (previous.length) {
    await admin.deleteTopics({ topics: previous })
    for (let i = 0; i < 50 && (await admin.listTopics()).some((topic) => topics.includes(topic)); i++) await sleep(100)
  }
  await admin.createTopics({
    topics,
    partitions: 1,
    replicas: 1,
    // The broker uses real time while the producer replays a fixed session. Each scenario recreates these topics.
    configs: [{ name: 'retention.ms', value: '-1' }],
  })
} finally {
  await admin.close()
}
