package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.SeqTracker
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.ServerResponseException
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.apache.kafka.clients.consumer.CloseOptions
import org.apache.kafka.clients.consumer.Consumer
import org.apache.kafka.clients.consumer.ConsumerConfig
import org.apache.kafka.clients.consumer.ConsumerRecord
import org.apache.kafka.clients.consumer.ConsumerRecords
import org.apache.kafka.clients.consumer.OffsetAndTimestamp
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.KafkaProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import org.apache.kafka.common.Node
import org.apache.kafka.common.PartitionInfo
import org.apache.kafka.common.TopicPartition
import org.apache.kafka.common.config.SaslConfigs
import org.apache.kafka.common.errors.TimeoutException
import java.time.Duration
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

internal data class RetainedTopicRecord(
  val partition: Int,
  val offset: Long,
  val timestampMs: Long,
  val key: String?,
  val value: String?,
)

internal fun emptyBarsConsumer(topic: String): Consumer<String, String> =
  retainedBarsConsumer(topic, partitionCount = 1, records = emptyList())

internal fun retainedBarsConsumer(
  topic: String,
  partitionCount: Int,
  records: List<RetainedTopicRecord>,
  beginningOffsetsByPartition: Map<Int, Long> = emptyMap(),
  endOffsetsByPartition: Map<Int, Long> = emptyMap(),
  batchLimit: Int = Int.MAX_VALUE,
): Consumer<String, String> {
  val byPartition =
    (0 until partitionCount).associate { partition ->
      TopicPartition(topic, partition) to records.filter { it.partition == partition }.sortedBy { it.offset }
    }
  val beginnings =
    byPartition.mapValues { (tp, rows) ->
      beginningOffsetsByPartition[tp.partition()] ?: rows.firstOrNull()?.offset ?: 0L
    }
  val ends =
    byPartition.mapValues { (tp, rows) ->
      endOffsetsByPartition[tp.partition()] ?: rows.lastOrNull()?.let { it.offset + 1L } ?: beginnings.getValue(tp)
    }
  var assigned = emptySet<TopicPartition>()
  val paused = mutableSetOf<TopicPartition>()
  val positions = beginnings.toMutableMap()

  val consumer = mockk<Consumer<String, String>>()
  every { consumer.partitionsFor(any<String>(), any<Duration>()) } answers {
    val requested = firstArg<String>()
    if (requested == topic) {
      (0 until partitionCount).map { PartitionInfo(topic, it, null, emptyArray<Node>(), emptyArray<Node>()) }
    } else {
      emptyList()
    }
  }
  every { consumer.assign(any()) } answers {
    assigned = firstArg<Collection<TopicPartition>>().toSet()
    paused.retainAll(assigned)
  }
  every { consumer.beginningOffsets(any(), any<Duration>()) } answers {
    firstArg<Collection<TopicPartition>>().associateWith { beginnings.getValue(it) }
  }
  every { consumer.endOffsets(any(), any<Duration>()) } answers {
    firstArg<Collection<TopicPartition>>().associateWith { ends.getValue(it) }
  }
  every { consumer.offsetsForTimes(any(), any<Duration>()) } answers {
    firstArg<Map<TopicPartition, Long>>().mapValues { (tp, targetTs) ->
      byPartition[tp]?.firstOrNull { it.timestampMs >= targetTs }?.let { OffsetAndTimestamp(it.offset, it.timestampMs) }
    }
  }
  every { consumer.seek(any(), any<Long>()) } answers {
    positions[firstArg()] = secondArg()
  }
  every { consumer.position(any(), any<Duration>()) } answers {
    positions.getValue(firstArg())
  }
  every { consumer.pause(any()) } answers {
    paused.addAll(firstArg<Collection<TopicPartition>>())
  }
  every { consumer.poll(any<Duration>()) } answers {
    val batch = linkedMapOf<TopicPartition, List<ConsumerRecord<String, String>>>()
    var remainingBudget = batchLimit
    for (tp in assigned.sortedBy { it.partition() }) {
      if (tp in paused || remainingBudget <= 0) continue
      val currentPos = positions.getValue(tp)
      val end = ends.getValue(tp)
      if (currentPos >= end) continue
      val rows =
        byPartition
          .getValue(tp)
          .filter { it.offset >= currentPos && it.offset < end }
          .take(remainingBudget)
      if (rows.isEmpty()) {
        positions[tp] = end
      } else {
        batch[tp] = rows.map { ConsumerRecord(topic, it.partition, it.offset, it.key, it.value) }
        positions[tp] = rows.last().offset + 1L
        remainingBudget -= rows.size
      }
    }
    if (batch.isEmpty()) ConsumerRecords.empty() else ConsumerRecords(batch, emptyMap())
  }
  every { consumer.wakeup() } answers {}
  every { consumer.close(any<CloseOptions>()) } answers {}
  return consumer
}

class ForwarderBarRecoveryTest {
  private val config =
    ForwarderConfig.fromEnv(
      mapOf(
        "ALPACA_KEY_ID" to "key",
        "ALPACA_SECRET_KEY" to "secret",
        "ALPACA_FEED" to "iex",
        "SYMBOLS" to "SPY",
        "ENABLE_BARS_BACKFILL" to "true",
        "TOPIC_BARS_1M" to "bars",
      ),
    )

  private fun response(
    minutes: List<String>,
    pageToken: String? = null,
  ): String {
    val bars =
      minutes.joinToString(",") { minute ->
        """{"t":"2026-09-18T$minute:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}"""
      }
    val token = pageToken?.let { "\"$it\"" } ?: "null"
    return """{"bars":{"SPY":[$bars]},"next_page_token":$token}"""
  }

  private fun producer(
    records: ConcurrentLinkedQueue<ProducerRecord<String, String>>,
    completion: () -> Exception? = { null },
  ): KafkaProducer<String, String> {
    val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
    every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
      val record = firstArg<ProducerRecord<String, String>>()
      records += record
      val metadata = RecordMetadata(TopicPartition(record.topic(), 0), records.size.toLong(), 0, 0L, 0, 0)
      secondArg<Callback>().onCompletion(metadata, completion())
      CompletableFuture.completedFuture(metadata)
    }
    return producer
  }

  @Test
  fun `pending Kafka callback retains delivery identity without the decoded envelope`() =
    runBlocking {
      val pending = CompletableDeferred<Callback>()
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      val metadata = RecordMetadata(TopicPartition("bars", 0), 0L, 0, 0L, 0, 0)
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        pending.complete(secondArg())
        CompletableFuture<RecordMetadata>()
      }
      val client = HttpClient(MockEngine { respond(response(listOf("19:59"))) })
      val app =
        ForwarderApp(
          config,
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val recovery = launch { app.reconcileBars(producer, SeqTracker(), listOf("SPY")) }
      try {
        val callback = withTimeout(5_000) { pending.await() }
        // Inspect the actual producer callback, rather than just the metadata helper. Kafka
        // retains it until acknowledgement, potentially for the entire delivery timeout.
        callback.javaClass.declaredFields.forEach { field ->
          field.isAccessible = true
          val retained = field.get(callback)
          assertFalse(retained is Envelope<*>, "Kafka callback retains decoded envelope in ${field.name}")
          assertFalse(retained is JsonElement, "Kafka callback retains decoded payload in ${field.name}")
          assertFalse(retained is ProducerRecord<*, *>, "Kafka callback retains serialized record in ${field.name}")
        }
        callback.onCompletion(metadata, null)
        withTimeout(5_000) { recovery.join() }
      } finally {
        recovery.cancelAndJoin()
        app.stop()
        client.close()
      }
    }

  @Test
  fun `a late Kafka acknowledgement survives cancellation of the recovery scan`() =
    runBlocking {
      val pending = CompletableDeferred<Callback>()
      val slowProducer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { slowProducer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        pending.complete(secondArg())
        CompletableFuture<RecordMetadata>()
      }
      val client = HttpClient(MockEngine { respond(response(listOf("19:59"))) })
      val app =
        ForwarderApp(
          config,
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val sequence = SeqTracker()
      val recovery = launch { app.reconcileBars(slowProducer, sequence, listOf("SPY")) }
      try {
        val callback = withTimeout(5_000) { pending.await() }
        withTimeout(5_000) { recovery.cancelAndJoin() }
        callback.onCompletion(RecordMetadata(TopicPartition("bars", 0), 1L, 0, 0L, 0, 0), null)

        val repeated = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
        app.reconcileBars(producer(repeated), sequence, listOf("SPY"))
        assertTrue(repeated.isEmpty(), "Kafka already acknowledged this bar after the canceled scan")
      } finally {
        recovery.cancelAndJoin()
        app.stop()
        client.close()
      }
    }

  @Test
  fun `canceling bar recovery interrupts blocked Kafka publication and leaves the bar retryable`() =
    runBlocking {
      val entered = CompletableDeferred<Unit>()
      val interrupted = CompletableDeferred<Unit>()
      val blockedProducer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { blockedProducer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        entered.complete(Unit)
        try {
          Thread.sleep(3000)
          CompletableFuture.completedFuture(mockk<RecordMetadata>())
        } catch (error: InterruptedException) {
          interrupted.complete(Unit)
          throw error
        }
      }
      val client = HttpClient(MockEngine { respond(response(listOf("19:59"))) })
      val app =
        ForwarderApp(
          config,
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val sequence = SeqTracker()
      val caller = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
      val recovery = launch(caller) { app.reconcileBars(blockedProducer, sequence, listOf("SPY")) }
      try {
        withTimeout(5000) { entered.await() }
        withTimeout(1000) {
          withContext(caller) { assertTrue(app.isAlive()) }
          recovery.cancelAndJoin()
          interrupted.await()
        }
        val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
        val retryProducer = producer(records)
        app.reconcileBars(retryProducer, sequence, listOf("SPY"))
        app.reconcileBars(retryProducer, sequence, listOf("SPY"))
        assertEquals(1, records.size)
        val envelope = Json.decodeFromString<Envelope<JsonElement>>(records.single().value())
        assertEquals("2026-09-18T19:59:00Z", envelope.eventTs.toString())
        assertEquals("2026-09-18T20:01:00Z", envelope.ingestTs.toString())
        assertEquals("rest", envelope.source)
      } finally {
        recovery.cancelAndJoin()
        caller.close()
        app.stop()
        client.close()
      }
    }

  @Test
  fun `retries a failed Kafka acknowledgement and skips the bar once acknowledged`() =
    runBlocking {
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      var failing = true
      val producer = producer(records) { if (failing) IllegalStateException("Kafka send failed") else null }
      val client = HttpClient(MockEngine { respond(response(listOf("19:59"))) })
      val app =
        ForwarderApp(
          config,
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      try {
        assertFailsWith<IllegalStateException> { app.reconcileBars(producer, SeqTracker(), listOf("SPY")) }
        failing = false
        app.reconcileBars(producer, SeqTracker(), listOf("SPY"))
        app.reconcileBars(producer, SeqTracker(), listOf("SPY"))
        assertEquals(2, records.size)
        assertEquals(1, records.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()).eventTs }.toSet().size)
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `holds the requested cutoff across pages and excludes the unfinished minute`() =
    runBlocking {
      var now = Instant.parse("2026-09-18T20:01:00Z")
      val ends = mutableListOf<String>()
      val client =
        HttpClient(
          MockEngine { request ->
            ends += requireNotNull(request.url.parameters["end"])
            now = now.plusSeconds(60)
            val body =
              if (request.url.parameters["page_token"] == null) {
                response(listOf("19:58"), "second")
              } else {
                response(listOf("19:59", "20:01"))
              }
            respond(body)
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app =
        ForwarderApp(
          config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      try {
        app.reconcileBars(producer(records), SeqTracker(), listOf("SPY"))
        assertEquals(listOf("2026-09-18T20:01:00Z", "2026-09-18T20:01:00Z"), ends)
        assertEquals(
          listOf("2026-09-18T19:58:00Z", "2026-09-18T19:59:00Z"),
          records.map {
            Json.decodeFromString<Envelope<JsonElement>>(it.value()).eventTs.toString()
          },
        )
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `provider failures malformed bars and repeated cursors leave recovery retryable`() =
    runBlocking {
      for (failure in listOf("http", "malformed", "cursor")) {
        var failing = true
        val client =
          HttpClient(
            MockEngine {
              when {
                !failing -> respond(response(listOf("19:59")))
                failure == "http" -> respond("unavailable", HttpStatusCode.ServiceUnavailable)
                failure == "malformed" -> respond("""{"bars":{"SPY":[{}]}}""")
                else -> respond(response(listOf("19:59"), "repeated"))
              }
            },
          )
        val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
        val producer = producer(records)
        val app =
          ForwarderApp(
            config,
            nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
            httpClient = client,
            barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
          )
        try {
          val error = assertFailsWith<Exception> { withTimeout(1_000) { app.reconcileBars(producer, SeqTracker(), listOf("SPY")) } }
          when (failure) {
            "http" -> assertIs<ServerResponseException>(error)
            "malformed" -> assertIs<SerializationException>(error)
            "cursor" -> assertIs<IllegalArgumentException>(error)
          }
          assertTrue(records.isEmpty())
          failing = false
          app.reconcileBars(producer, SeqTracker(), listOf("SPY"))
          assertEquals(1, records.size)
        } finally {
          app.stop()
          client.close()
        }
      }
    }

  @Test
  fun `recovery runs without a websocket connection and stops with the application`() =
    runBlocking {
      val published = CompletableDeferred<Unit>()
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val producer =
        producer(records) {
          published.complete(Unit)
          null
        }
      val client = HttpClient(MockEngine { respond(response(listOf("19:59"))) })
      val app =
        ForwarderApp(
          config,
          producerFactory = { producer },
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val job = app.start()
      try {
        withTimeout(5_000) { published.await() }
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        client.close()
      }
      assertEquals(1, records.size)
      assertTrue(job.isCompleted)
    }

  @Test
  fun `recovery refreshes requested symbols while the websocket is disconnected`() =
    runBlocking {
      val published = CompletableDeferred<Unit>()
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val producer =
        producer(records) {
          published.complete(Unit)
          null
        }
      val client =
        HttpClient(
          MockEngine { request ->
            if (request.url.encodedPath == "/symbols") {
              respond("""{"symbols":["AMZN"]}""")
            } else {
              respond(response(listOf("19:59")).replace("SPY", requireNotNull(request.url.parameters["symbols"])))
            }
          },
        )
      val app =
        ForwarderApp(
          config.copy(jangarSymbolsUrl = "https://symbols.test/symbols"),
          producerFactory = { producer },
          nowMs = { Instant.parse("2026-09-18T20:01:00Z").toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val job = app.start()
      try {
        withTimeout(5_000) { published.await() }
        assertEquals(listOf("AMZN"), records.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()).symbol })
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        client.close()
      }
    }

  @Test
  fun `recovers a closing bar after startup backfill without republishing acknowledged bars`() =
    runBlocking {
      var now = Instant.parse("2026-09-18T19:59:30Z")
      var requests = 0
      val client =
        HttpClient(
          MockEngine { request ->
            requests += 1
            assertEquals("iex", request.url.parameters["feed"])
            val minutes = if (requests == 1) listOf("19:58") else listOf("19:58", "19:59")
            val bars =
              minutes.joinToString(",") { minute ->
                """{"t":"2026-09-18T$minute:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}"""
              }
            respond("""{"bars":{"SPY":[$bars]},"next_page_token":null}""", headers = headersOf(HttpHeaders.ContentType, "application/json"))
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val producer = mockk<KafkaProducer<String, String>>()
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        val record = firstArg<ProducerRecord<String, String>>()
        records += record
        val metadata = RecordMetadata(TopicPartition(record.topic(), 0), records.size.toLong(), 0, 0L, 0, 0)
        secondArg<Callback>().onCompletion(metadata, null)
        CompletableFuture.completedFuture(metadata)
      }
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "SYMBOLS" to "SPY",
            "ENABLE_BARS_BACKFILL" to "true",
            "TOPIC_BARS_1M" to "bars",
          ),
        )
      val app =
        ForwarderApp(
          config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { emptyBarsConsumer("bars") },
        )
      val sequence = SeqTracker()
      try {
        app.reconcileBars(producer, sequence, listOf("SPY"))
        now = Instant.parse("2026-09-18T20:01:00Z")
        app.reconcileBars(producer, sequence, listOf("SPY"))
        val envelopes = records.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()) }
        assertEquals(listOf("2026-09-18T19:58:00Z", "2026-09-18T19:59:00Z"), envelopes.map { it.eventTs.toString() })
        assertEquals(now, envelopes.last().ingestTs)
        assertEquals("rest", envelopes.last().source)
        assertEquals("iex", envelopes.last().feed)
        assertEquals("regular", envelopes.last().marketSession)
        assertEquals(2, requests)
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `bar recovery consumer properties reuse Kafka identity without consumer group or offset commits`() {
    val cfg =
      ForwarderConfig.fromEnv(
        mapOf(
          "ALPACA_KEY_ID" to "key",
          "ALPACA_SECRET_KEY" to "secret",
          "SYMBOLS" to "SPY",
          "ENABLE_BARS_BACKFILL" to "true",
          "TOPIC_BARS_1M" to "torghut.bars.1m.v1",
          "KAFKA_BOOTSTRAP" to "kafka-kafka-bootstrap.kafka:9092",
          "KAFKA_SECURITY_PROTOCOL" to "SASL_PLAINTEXT",
          "KAFKA_SASL_USER" to "torghut-ws",
          "KAFKA_SASL_PASSWORD" to "secret-pass",
          "KAFKA_SASL_MECH" to "SCRAM-SHA-512",
          "KAFKA_REQUEST_TIMEOUT_MS" to "15000",
        ),
      )

    val props = barRecoveryConsumerProperties(cfg.kafka)

    assertFalse(props.containsKey(ConsumerConfig.GROUP_ID_CONFIG))
    assertEquals(false, props[ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG])
    assertEquals("none", props[ConsumerConfig.AUTO_OFFSET_RESET_CONFIG])
    assertEquals("read_committed", props[ConsumerConfig.ISOLATION_LEVEL_CONFIG])
    assertEquals("kafka-kafka-bootstrap.kafka:9092", props[ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG])
    assertEquals("dorvud-ws-bar-recovery", props[ConsumerConfig.CLIENT_ID_CONFIG])
    assertEquals(15_000, props[ConsumerConfig.REQUEST_TIMEOUT_MS_CONFIG])
    assertEquals(15_000, props[ConsumerConfig.DEFAULT_API_TIMEOUT_MS_CONFIG])
    assertEquals("SASL_PLAINTEXT", props["security.protocol"])
    assertEquals("SCRAM-SHA-512", props[SaslConfigs.SASL_MECHANISM])
    assertTrue((props[SaslConfigs.SASL_JAAS_CONFIG] as String).contains("username=\"torghut-ws\""))
  }

  @Test
  fun `seeds startup recovery from retained topic skipping identical history while publishing corrections and holes`() =
    runBlocking {
      val wireJson = Json { encodeDefaults = true }
      val now = Instant.parse("2026-09-18T20:01:00Z")
      val bar1957 =
        AlpacaBar(
          symbol = "SPY",
          open = 100.0,
          high = 101.0,
          low = 99.0,
          close = 100.5,
          volume = 10.0,
          vwap = 100.2,
          tradeCount = 2,
          timestamp = "2026-09-18T19:57:00Z",
        )
      val bar1958Initial = bar1957.copy(timestamp = "2026-09-18T19:58:00Z", close = 100.4, volume = 9.0)
      val bar1958Updated =
        AlpacaUpdatedBar(
          symbol = "SPY",
          open = 100.0,
          high = 101.0,
          low = 99.0,
          close = 100.6,
          volume = 11.0,
          vwap = 100.25,
          tradeCount = 3,
          timestamp = "2026-09-18T19:58:00Z",
        )
      val bar1959Stale = bar1957.copy(timestamp = "2026-09-18T19:59:00Z", close = 100.5, volume = 10.0)
      val bar2000Foreign = bar1957.copy(timestamp = "2026-09-18T20:00:00Z")

      val ws1957Envelope =
        requireNotNull(AlpacaMapper.toEnvelope(bar1957, AlpacaMarketType.EQUITY, "iex", EquityFeed.Iex) { 1 })
          .copy(ingestTs = Instant.parse("2026-09-18T19:58:01Z"))
      val ws1958InitialEnvelope =
        requireNotNull(AlpacaMapper.toEnvelope(bar1958Initial, AlpacaMarketType.EQUITY, "iex", EquityFeed.Iex) { 2 })
          .copy(ingestTs = Instant.parse("2026-09-18T19:59:01Z"))
      val ws1958UpdatedEnvelope =
        requireNotNull(AlpacaMapper.toEnvelope(bar1958Updated, AlpacaMarketType.EQUITY, "iex", EquityFeed.Iex) { 3 })
          .copy(ingestTs = Instant.parse("2026-09-18T19:59:15Z"))
      val rest1959StaleEnvelope =
        Envelope(
          ingestTs = Instant.parse("2026-09-18T20:00:05Z"),
          eventTs = Instant.parse(bar1959Stale.timestamp),
          feed = "iex",
          channel = "bars",
          symbol = "SPY",
          seq = 4,
          payload = wireJson.encodeToJsonElement(AlpacaBar.serializer(), bar1959Stale),
          provider = "alpaca",
          marketSession = "regular",
          delayClass = "real_time_exchange_only",
          isFinal = true,
          source = "rest",
          version = 2,
        )
      val delayedSip2000Envelope =
        requireNotNull(AlpacaMapper.toEnvelope(bar2000Foreign, AlpacaMarketType.EQUITY, "delayed_sip", EquityFeed.DelayedSip) { 5 })
          .copy(ingestTs = Instant.parse("2026-09-18T20:01:00Z"))
      val expiredRecord =
        ws1957Envelope.copy(
          ingestTs = Instant.parse("2026-09-17T01:00:00Z"),
          eventTs = Instant.parse("2026-09-17T00:59:00Z"),
        )

      val retainedLog =
        mutableListOf(
          RetainedTopicRecord(0, 0L, expiredRecord.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(expiredRecord)),
          RetainedTopicRecord(0, 1L, ws1957Envelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(ws1957Envelope)),
          RetainedTopicRecord(0, 2L, ws1958InitialEnvelope.ingestTs.toEpochMilli(), "SPY", "{corrupt-json"),
          RetainedTopicRecord(0, 3L, ws1958InitialEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(ws1958InitialEnvelope)),
          RetainedTopicRecord(1, 0L, ws1958UpdatedEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(ws1958UpdatedEnvelope)),
          RetainedTopicRecord(1, 1L, rest1959StaleEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(rest1959StaleEnvelope)),
          RetainedTopicRecord(
            1,
            2L,
            delayedSip2000Envelope.ingestTs.toEpochMilli(),
            "SPY",
            wireJson.encodeToString(delayedSip2000Envelope),
          ),
        )

      val restBody =
        """
        {
          "bars": {
            "SPY": [
              {"t":"2026-09-18T19:57:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"vw":100.2,"n":2},
              {"t":"2026-09-18T19:58:00Z","o":100,"h":101,"l":99,"c":100.6,"v":11,"vw":100.25,"n":3},
              {"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.75,"v":12,"vw":100.3,"n":4},
              {"t":"2026-09-18T20:00:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"vw":100.2,"n":2}
            ]
          },
          "next_page_token": null
        }
        """.trimIndent()
      val client = HttpClient(MockEngine { respond(restBody) })
      val published = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app =
        ForwarderApp(
          config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          barRecoveryConsumerFactory = { retainedBarsConsumer("bars", partitionCount = 2, records = retainedLog, batchLimit = 2) },
        )
      try {
        app.reconcileBars(producer(published), SeqTracker(), listOf("SPY"))
        val emitted = published.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()) }
        assertEquals(listOf("2026-09-18T19:59:00Z", "2026-09-18T20:00:00Z"), emitted.map { it.eventTs.toString() })

        // Append the two newly published records to the retained topic and simulate a process restart.
        var nextOffset = 3L
        for (record in published) {
          retainedLog += RetainedTopicRecord(1, nextOffset++, now.toEpochMilli(), record.key(), record.value())
        }
        val restartedPublished = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
        val restarted =
          ForwarderApp(
            config,
            nowMs = { now.toEpochMilli() },
            httpClient = client,
            barRecoveryConsumerFactory = { retainedBarsConsumer("bars", partitionCount = 2, records = retainedLog) },
          )
        try {
          restarted.reconcileBars(producer(restartedPublished), SeqTracker(), listOf("SPY"))
          assertTrue(restartedPublished.isEmpty())
        } finally {
          restarted.stop()
        }
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `kafka seed read failure and bounds leave recovery retryable without delaying live websocket bars`() =
    runBlocking {
      val now = Instant.parse("2026-09-18T20:01:00Z")
      val wireJson = Json { encodeDefaults = true }
      val bar1959Stale =
        AlpacaBar(
          symbol = "SPY",
          open = 100.0,
          high = 101.0,
          low = 99.0,
          close = 100.5,
          volume = 10.0,
          vwap = 100.2,
          tradeCount = 2,
          timestamp = "2026-09-18T19:59:00Z",
        )
      val staleEnvelope =
        requireNotNull(AlpacaMapper.toEnvelope(bar1959Stale, AlpacaMarketType.EQUITY, "iex", EquityFeed.Iex) { 1 })
          .copy(ingestTs = Instant.parse("2026-09-18T20:00:01Z"))
      val retainedRecords =
        listOf(
          RetainedTopicRecord(0, 0L, staleEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(staleEnvelope)),
          RetainedTopicRecord(0, 1L, staleEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(staleEnvelope)),
          RetainedTopicRecord(0, 2L, staleEnvelope.ingestTs.toEpochMilli(), "SPY", wireJson.encodeToString(staleEnvelope)),
        )

      val source = BarRecoverySourceIdentity("bars", "iex", EquityFeed.Iex, null)
      val window = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(12)), now)
      assertFailsWith<IllegalStateException> {
        readRetainedBarsForRecovery(
          consumerFactory = { retainedBarsConsumer("bars", partitionCount = 1, records = retainedRecords) },
          source = source,
          window = window,
          symbols = setOf("SPY"),
          json = wireJson,
          maxRecords = 2,
        )
      }

      val seedStarted = CompletableDeferred<Unit>()
      val releaseSeed = CompletableDeferred<Unit>()
      val seedAttempts = AtomicInteger(0)
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            get("/v2/stocks/bars") {
              call.respondText(
                """{"bars":{"SPY":[{"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.8,"v":15,"vw":100.4,"n":5}]},"next_page_token":null}""",
              )
            }
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val request = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
              val ack = JsonObject(request - "action" + ("T" to JsonPrimitive("subscription")))
              send(Frame.Text(JsonArray(listOf(ack)).toString()))
              send(
                Frame.Text(
                  """[{"T":"b","S":"SPY","t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.8,"v":15,"vw":100.4,"n":5}]""",
                ),
              )
              for (frame in incoming) Unit
            }
          }
        }.start(wait = false)
      val port = server.resolvedConnectors().single().port
      val wsConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to "SPY",
            "ENABLE_BARS_BACKFILL" to "true",
            "TOPIC_BARS_1M" to "bars",
          ),
        )
      val app =
        ForwarderApp(
          wsConfig,
          producerFactory = { producer(records) },
          nowMs = { now.toEpochMilli() },
          barRecoveryConsumerFactory = {
            if (seedAttempts.incrementAndGet() == 1) {
              val failing = mockk<Consumer<String, String>>()
              every { failing.partitionsFor(any<String>(), any<Duration>()) } answers {
                seedStarted.complete(Unit)
                runBlocking { releaseSeed.await() }
                throw TimeoutException("broker metadata timed out")
              }
              every { failing.wakeup() } answers {}
              every { failing.close(any<CloseOptions>()) } answers {}
              failing
            } else {
              retainedBarsConsumer("bars", partitionCount = 1, records = retainedRecords.take(1))
            }
          },
        )
      val job = app.start()
      try {
        withTimeout(5_000) {
          seedStarted.await()
          while (records.none { Json.decodeFromString<Envelope<JsonElement>>(it.value()).source == "ws" }) {
            delay(10)
          }
        }
        // Live WebSocket bar arrived and was delivered while startup Kafka seed was still blocked/failing.
        releaseSeed.complete(Unit)
        val retryRecords = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
        app.reconcileBars(producer(retryRecords), SeqTracker(), listOf("SPY"))
        assertEquals(2, seedAttempts.get())
        // Old seed (close=100.5) must not overwrite newer live bar (close=100.8), so REST returns 0 republishes.
        assertTrue(retryRecords.isEmpty())
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }

  @Test
  fun `sip startup seed matches consolidated wire format and ignores foreign universes`() =
    runBlocking {
      val wireJson = Json { encodeDefaults = true }
      val universe = MarketDataUniverseContract("torghut-core-equity-sip-v1", SIP_73_SYMBOL_HASH, sip73Symbols)
      val foreignUniverse = MarketDataUniverseContract("other-sip-v1", canonicalSymbolHash(listOf("SPY")), listOf("SPY"))
      val bar =
        AlpacaBar(
          symbol = "SPY",
          open = 100.0,
          high = 101.0,
          low = 100.0,
          close = 101.0,
          volume = 50.0,
          timestamp = "2026-11-12T14:30:00Z",
        )
      val envelope =
        Envelope(
          ingestTs = Instant.parse("2026-11-12T14:31:01Z"),
          eventTs = Instant.parse(bar.timestamp),
          feed = "sip",
          channel = "bars",
          symbol = "SPY",
          seq = 1,
          payload = wireJson.encodeToJsonElement(AlpacaBar.serializer(), bar),
          provider = "alpaca",
          marketSession = "regular",
          delayClass = MarketDataDelayClass.RealTimeConsolidated.id,
          isFinal = true,
          source = "rest",
          version = 2,
        )
      val matchingWire = universe.encodeSipKafkaEnvelope(wireJson, envelope)
      val foreignWire = foreignUniverse.encodeSipKafkaEnvelope(wireJson, envelope.copy(ingestTs = Instant.parse("2026-11-12T14:31:05Z")))
      val window = AlpacaBarsBackfillWindow(Instant.parse("2026-11-12T02:32:00Z"), Instant.parse("2026-11-12T14:32:00Z"))
      val source = BarRecoverySourceIdentity("bayn.market-data.sip.bars.1m.v1", "sip", EquityFeed.Sip, universe)
      val seeded =
        readRetainedBarsForRecovery(
          consumerFactory = {
            retainedBarsConsumer(
              topic = source.topic,
              partitionCount = 1,
              records =
                listOf(
                  RetainedTopicRecord(0, 0L, envelope.ingestTs.toEpochMilli(), "SPY", matchingWire),
                  RetainedTopicRecord(0, 1L, envelope.ingestTs.toEpochMilli() + 4_000L, "SPY", foreignWire),
                ),
            )
          },
          source = source,
          window = window,
          symbols = setOf("SPY"),
          json = wireJson,
        )
      assertEquals(1, seeded.size)
      assertEquals(BarMarketPayload.from(bar), seeded.getValue(BarIdentity("SPY", Instant.parse(bar.timestamp))).payload)
    }
}
