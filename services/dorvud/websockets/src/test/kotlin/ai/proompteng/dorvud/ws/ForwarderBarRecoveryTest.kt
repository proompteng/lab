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
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import java.time.Duration
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

internal data class RetainedTopicRecord(
  val partition: Int,
  val offset: Long,
  val timestampMs: Long,
  val key: String?,
  val value: String?,
)

internal fun emptyRetainedConsumer(topic: String): Consumer<String, String> =
  retainedTopicConsumer(topic, partitionCount = 1, records = emptyList())

internal fun retainedTopicConsumer(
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
  every { consumer.beginningOffsets(any<Collection<TopicPartition>>(), any<Duration>()) } answers {
    firstArg<Collection<TopicPartition>>().associateWith { beginnings.getValue(it) }
  }
  every { consumer.endOffsets(any<Collection<TopicPartition>>(), any<Duration>()) } answers {
    firstArg<Collection<TopicPartition>>().associateWith { ends.getValue(it) }
  }
  every { consumer.offsetsForTimes(any<Map<TopicPartition, Long>>(), any<Duration>()) } answers {
    firstArg<Map<TopicPartition, Long>>().mapValues { (tp, sinceMs) ->
      byPartition[tp]
        ?.firstOrNull { it.timestampMs >= sinceMs }
        ?.let { OffsetAndTimestamp(it.offset, it.timestampMs) }
    }
  }
  every { consumer.assign(any<Collection<TopicPartition>>()) } answers {
    val next = firstArg<Collection<TopicPartition>>().toSet()
    // Match Kafka 4.1: preserve paused state across unchanged manual assignments.
    paused.retainAll(next)
    assigned = next
  }
  every { consumer.seek(any<TopicPartition>(), any<Long>()) } answers {
    positions[firstArg()] = secondArg()
  }
  every { consumer.position(any<TopicPartition>(), any<Duration>()) } answers {
    positions.getValue(firstArg())
  }
  every { consumer.pause(any<Collection<TopicPartition>>()) } answers {
    paused.addAll(firstArg<Collection<TopicPartition>>())
  }
  every { consumer.resume(any<Collection<TopicPartition>>()) } answers {
    paused.removeAll(firstArg<Collection<TopicPartition>>().toSet())
  }
  every { consumer.poll(any<Duration>()) } answers {
    val out = mutableMapOf<TopicPartition, List<ConsumerRecord<String, String>>>()
    var remaining = batchLimit
    for (tp in assigned) {
      if (tp in paused || remaining <= 0) continue
      val pos = positions.getValue(tp)
      val end = ends.getValue(tp)
      val rows = byPartition.getValue(tp).filter { it.offset in pos until end }.take(remaining)
      if (rows.isNotEmpty()) {
        out[tp] = rows.map { ConsumerRecord(topic, it.partition, it.offset, it.key, it.value) }
        positions[tp] = rows.last().offset + 1L
        remaining -= rows.size
      } else {
        positions[tp] = maxOf(pos, end)
      }
    }
    ConsumerRecords(out, emptyMap())
  }
  every { consumer.close(any<CloseOptions>()) } returns Unit
  return consumer
}

class ForwarderBarRecoveryTest {
  private val json =
    Json {
      encodeDefaults = true
      ignoreUnknownKeys = true
    }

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
    close: Double = 100.5,
  ): String {
    val bars =
      minutes.joinToString(",") { minute ->
        """{"t":"2026-09-18T$minute:00Z","o":100,"h":101,"l":99,"c":$close,"v":10,"n":2,"vw":100.2}"""
      }
    val token = pageToken?.let { "\"$it\"" } ?: "null"
    return """{"bars":{"SPY":[$bars]},"next_page_token":$token}"""
  }

  private fun producer(
    records: ConcurrentLinkedQueue<ProducerRecord<String, String>>,
    completion: () -> Exception? = { null },
  ): KafkaProducer<String, String> {
    val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
    val offsets = AtomicInteger()
    every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
      val record = firstArg<ProducerRecord<String, String>>()
      records += record
      val metadata = RecordMetadata(TopicPartition(record.topic(), 0), offsets.incrementAndGet().toLong(), 0, 0L, 0, 0)
      secondArg<Callback>().onCompletion(metadata, completion())
      CompletableFuture.completedFuture(metadata)
    }
    return producer
  }

  private fun retainedBarRecord(
    symbol: String,
    timestamp: String,
    ingestTs: Instant,
    offset: Long,
    close: Double = 100.5,
    source: String = "ws",
  ): RetainedTopicRecord {
    val eventTs = Instant.parse(timestamp)
    val bar =
      AlpacaBar(
        symbol = symbol,
        timestamp = timestamp,
        open = 100.0,
        high = 101.0,
        low = 99.0,
        close = close,
        volume = 10.0,
        vwap = 100.2,
        tradeCount = 2L,
      )
    val env =
      Envelope(
        ingestTs = ingestTs,
        eventTs = eventTs,
        feed = "iex",
        channel = "bars",
        symbol = symbol,
        seq = offset + 1L,
        payload = bar,
        provider = "alpaca",
        marketSession = classifyMarketSession(eventTs).id,
        delayClass = marketDataDelayClass(EquityFeed.Iex, "bars").id,
        isFinal = true,
        source = source,
        version = 2,
      )
    return RetainedTopicRecord(0, offset, ingestTs.toEpochMilli(), symbol, json.encodeToString(env))
  }

  private fun emptyConsumerFactory(): (ForwarderConfig, String) -> Consumer<String, String> =
    { cfg, suffix ->
      emptyRetainedConsumer(if (suffix == "bar-recovery") requireNotNull(cfg.topics.bars1m) else cfg.topics.trades)
    }

  @Test
  fun `recovery consumer disables group membership and keeps SASL identity`() {
    val props = recoveryConsumerProperties(config.kafka, "bar-recovery")
    assertNull(props.getProperty(ConsumerConfig.GROUP_ID_CONFIG))
    assertEquals("dorvud-ws-bar-recovery", props.getProperty(ConsumerConfig.CLIENT_ID_CONFIG))
    assertEquals("read_committed", props.getProperty(ConsumerConfig.ISOLATION_LEVEL_CONFIG))
    assertEquals("none", props.getProperty(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG))
    assertEquals(config.kafka.auth.mechanism, props.getProperty(SaslConfigs.SASL_MECHANISM))
  }

  @Test
  fun `pending Kafka callback retains delivery identity without the decoded envelope`() =
    runBlocking {
      val pending = CompletableDeferred<Callback>()
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      val metadata = RecordMetadata(TopicPartition("bars", 0), 1L, 0, 0L, 0, 0)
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
  fun `canceling bar recovery interrupts blocked Kafka publication and leaves the bar retryable`() =
    runBlocking {
      val entered = CompletableDeferred<Unit>()
      val interrupted = CompletableDeferred<Unit>()
      val blockedProducer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { blockedProducer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        entered.complete(Unit)
        try {
          Thread.sleep(3000)
          CompletableFuture.completedFuture(RecordMetadata(TopicPartition("bars", 0), 1L, 0, 0L, 0, 0))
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
            recoveryConsumerFactory = emptyConsumerFactory(),
            backfillBatchPacingMs = 0L,
            retainedReadPacingMs = 0L,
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
  fun `seeded startup skips unchanged retained bars and republishes genuine corrections and gaps`() =
    runBlocking {
      val now = Instant.parse("2026-09-18T20:01:00Z")
      val retained =
        listOf(
          retainedBarRecord("SPY", "2026-09-18T19:57:00Z", now.minusSeconds(200), offset = 1L, close = 100.5),
          retainedBarRecord("SPY", "2026-09-18T19:58:00Z", now.minusSeconds(140), offset = 2L, close = 100.1),
        )
      val body =
        """{"bars":{"SPY":[
          {"t":"2026-09-18T19:57:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2},
          {"t":"2026-09-18T19:58:00Z","o":100,"h":101,"l":99,"c":100.75,"v":10,"n":2,"vw":100.2},
          {"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}
        ]},"next_page_token":null}"""
      val client = HttpClient(MockEngine { respond(body) })
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app =
        ForwarderApp(
          config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          recoveryConsumerFactory = { _, _ -> retainedTopicConsumer("bars", 1, retained) },
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
        )
      try {
        app.reconcileBars(producer(records), SeqTracker(), listOf("SPY"))
        val emitted = records.map { Json.decodeFromString<Envelope<AlpacaBar>>(it.value()) }
        assertEquals(listOf("2026-09-18T19:58:00Z", "2026-09-18T19:59:00Z"), emitted.map { it.eventTs.toString() })
        assertEquals(100.75, emitted.first().payload.close)
        assertTrue(emitted.all { it.source == "rest" && it.ingestTs == now })
      } finally {
        app.stop()
        client.close()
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          startupBackfillGraceMs = 50L,
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
          recoveryConsumerFactory = emptyConsumerFactory(),
          startupBackfillGraceMs = 50L,
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
      val producer = producer(records)
      val app =
        ForwarderApp(
          config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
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
  fun `delivers timely rest correction after live websocket bar without republishing unchanged bars`() =
    runBlocking {
      val multiConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "SYMBOLS" to "SNDK,SPY",
            "ENABLE_BARS_BACKFILL" to "true",
            "TOPIC_BARS_1M" to "bars",
          ),
        )
      val sndkOriginal =
        AlpacaBar(
          symbol = "SNDK",
          open = 86.89,
          high = 87.08,
          low = 86.34,
          close = 87.02,
          volume = 23796.0,
          vwap = 86.670217,
          tradeCount = 308,
          timestamp = "2026-12-30T14:35:00Z",
        )
      val spyBar =
        AlpacaBar(
          symbol = "SPY",
          open = 728.28,
          high = 728.58,
          low = 728.28,
          close = 728.455,
          volume = 2776.0,
          vwap = 728.446239,
          tradeCount = 62,
          timestamp = "2026-12-30T14:35:00Z",
        )
      var now = Instant.parse("2026-12-30T14:36:00.173Z")
      val restBody =
        """
        {"bars":{
          "SNDK":[{"t":"2026-12-30T14:35:00Z","o":86.89,"h":87.08,"l":86.34,"c":86.98,"v":24172,"n":313,"vw":86.674842}],
          "SPY":[{"t":"2026-12-30T14:35:00Z","o":728.28,"h":728.58,"l":728.28,"c":728.455,"v":2776,"n":62,"vw":728.446239}]
        },"next_page_token":null}
        """.trimIndent()
      val client =
        HttpClient(
          MockEngine {
            respond(restBody, headers = headersOf(HttpHeaders.ContentType, "application/json"))
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val kafkaProducer = producer(records)
      val app =
        ForwarderApp(multiConfig, nowMs = { now.toEpochMilli() }, httpClient = client, recoveryConsumerFactory = emptyConsumerFactory())
      val sequence = SeqTracker()
      try {
        app.handleCoreMarketDataMessage(sndkOriginal, kafkaProducer)
        app.handleCoreMarketDataMessage(spyBar, kafkaProducer)
        assertEquals(2, records.size)

        now = Instant.parse("2026-12-30T14:36:35Z")
        app.reconcileBars(kafkaProducer, sequence, listOf("SNDK", "SPY"))
        assertEquals(3, records.size)
        val correction = Json.decodeFromString<Envelope<JsonElement>>(records.last().value())
        assertEquals("SNDK", correction.symbol)
        assertEquals("updatedBars", correction.channel)
        assertEquals("rest", correction.source)
        assertEquals("iex", correction.feed)
        assertEquals("real_time_exchange_only", correction.delayClass)
        assertEquals("regular", correction.marketSession)
        assertTrue(correction.isFinal)
        assertEquals(2, correction.version)
        assertEquals("2026-12-30T14:35:00Z", correction.eventTs.toString())
        assertEquals(now, correction.ingestTs)
        val correctionPayload = correction.payload.jsonObject
        val close = correctionPayload.getValue("c").jsonPrimitive.content
        val volume = correctionPayload.getValue("v").jsonPrimitive.content
        val tradeCount = correctionPayload.getValue("n").jsonPrimitive.content
        assertEquals("u", correctionPayload.getValue("T").jsonPrimitive.content)
        assertEquals(86.98, close.toDouble())
        assertEquals(24172.0, volume.toDouble())
        assertEquals(313L, tradeCount.toLong())

        now = Instant.parse("2026-12-30T14:37:35Z")
        app.reconcileBars(kafkaProducer, sequence, listOf("SNDK", "SPY"))
        assertEquals(3, records.size)
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `retries failed kafka acknowledgement for rest correction and skips once acknowledged`() =
    runBlocking {
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      var failing = false
      val kafkaProducer = producer(records) { if (failing) IllegalStateException("Kafka send failed") else null }
      val original =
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
      val correctedBody =
        """{"bars":{"SPY":[{"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.25,"v":14,"n":3,"vw":100.18}]},"next_page_token":null}"""
      val client = HttpClient(MockEngine { respond(correctedBody) })
      val app =
        ForwarderApp(config, nowMs = {
          Instant.parse("2026-09-18T20:01:00Z").toEpochMilli()
        }, httpClient = client, recoveryConsumerFactory = emptyConsumerFactory())
      val sequence = SeqTracker()
      try {
        app.handleCoreMarketDataMessage(original, kafkaProducer)
        failing = true
        assertFailsWith<IllegalStateException> { app.reconcileBars(kafkaProducer, sequence, listOf("SPY")) }
        failing = false
        app.reconcileBars(kafkaProducer, sequence, listOf("SPY"))
        app.reconcileBars(kafkaProducer, sequence, listOf("SPY"))
        val envelopes = records.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()) }
        assertEquals(listOf("bars", "updatedBars", "updatedBars"), envelopes.map { it.channel })
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `does not overwrite concurrent live websocket delivery with stale rest snapshot`() =
    runBlocking {
      val fetchEntered = CompletableDeferred<Unit>()
      val allowFetchReturn = CompletableDeferred<Unit>()
      val staleBody =
        """{"bars":{"SPY":[{"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}]},"next_page_token":null}"""
      val client =
        HttpClient(
          MockEngine {
            fetchEntered.complete(Unit)
            allowFetchReturn.await()
            respond(staleBody)
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val kafkaProducer = producer(records)
      val now = Instant.parse("2026-09-18T20:01:00Z")
      val app = ForwarderApp(config, nowMs = { now.toEpochMilli() }, httpClient = client, recoveryConsumerFactory = emptyConsumerFactory())
      val recovery = launch { app.reconcileBars(kafkaProducer, SeqTracker(), listOf("SPY")) }
      try {
        withTimeout(5_000) { fetchEntered.await() }
        val liveBar =
          AlpacaBar(
            symbol = "SPY",
            open = 100.0,
            high = 101.0,
            low = 99.0,
            close = 100.25,
            volume = 14.0,
            vwap = 100.18,
            tradeCount = 3,
            timestamp = "2026-09-18T19:59:00Z",
          )
        app.handleCoreMarketDataMessage(liveBar, kafkaProducer)
        allowFetchReturn.complete(Unit)
        withTimeout(5_000) { recovery.join() }
        val envelopes = records.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()) }
        assertEquals(1, envelopes.size)
        val liveEnvelope = envelopes.single()
        val livePayload = liveEnvelope.payload.jsonObject
        val liveVolume = livePayload.getValue("v").jsonPrimitive.content
        assertEquals("ws", liveEnvelope.source)
        assertEquals("bars", liveEnvelope.channel)
        assertEquals(14.0, liveVolume.toDouble())
      } finally {
        recovery.cancelAndJoin()
        app.stop()
        client.close()
      }
    }

  @Test
  fun `restarted forwarder recovers bar once without republishing unchanged bar on subsequent scans`() =
    runBlocking {
      val body =
        """{"bars":{"SPY":[{"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.25,"v":14,"n":3,"vw":100.18}]},"next_page_token":null}"""
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val kafkaProducer = producer(records)
      repeat(2) {
        val client = HttpClient(MockEngine { respond(body) })
        val app =
          ForwarderApp(config, nowMs = {
            Instant.parse("2026-09-18T20:01:00Z").toEpochMilli()
          }, httpClient = client, recoveryConsumerFactory = emptyConsumerFactory())
        try {
          val sequence = SeqTracker()
          app.reconcileBars(kafkaProducer, sequence, listOf("SPY"))
          app.reconcileBars(kafkaProducer, sequence, listOf("SPY"))
        } finally {
          app.stop()
          client.close()
        }
      }
      assertEquals(2, records.size)
      assertTrue(records.all { Json.decodeFromString<Envelope<JsonElement>>(it.value()).channel == "bars" })
    }

  @Test
  fun `blocked backfill enqueue does not block live bar send and preserves live ingest ordering`() =
    runBlocking {
      val backfillEntered = CompletableDeferred<Unit>()
      val allowBackfillSend = CountDownLatch(1)
      val backfillRecords = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val liveRecords = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val metadata = mockk<RecordMetadata>(relaxed = true)
      val backfillProducer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { backfillProducer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        val record = firstArg<ProducerRecord<String, String>>()
        val callback = secondArg<Callback>()
        backfillEntered.complete(Unit)
        assertTrue(allowBackfillSend.await(5, TimeUnit.SECONDS))
        backfillRecords += record
        callback.onCompletion(metadata, null)
        CompletableFuture.completedFuture(metadata)
      }
      val liveProducer = producer(liveRecords)
      val body =
        """{"bars":{"SPY":[{"t":"2026-09-18T19:59:00Z","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}]},"next_page_token":null}"""
      val client = HttpClient(MockEngine { respond(body) })
      val now = Instant.parse("2026-09-18T20:01:00Z")
      val app =
        ForwarderApp(
          config = config,
          nowMs = { now.toEpochMilli() },
          httpClient = client,
          recoveryConsumerFactory = emptyConsumerFactory(),
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
        )
      val recovery = launch { app.reconcileBars(backfillProducer, SeqTracker(), listOf("SPY")) }
      try {
        withTimeout(5_000) { backfillEntered.await() }
        val liveBar =
          AlpacaBar(
            symbol = "SPY",
            open = 100.0,
            high = 101.0,
            low = 99.0,
            close = 100.25,
            volume = 14.0,
            vwap = 100.18,
            tradeCount = 3,
            timestamp = "2026-09-18T19:59:00Z",
          )
        val liveQuote =
          AlpacaQuote(
            symbol = "SPY",
            bidPrice = 100.24,
            bidSize = 10.0,
            askPrice = 100.26,
            askSize = 10.0,
            timestamp = "2026-09-18T20:00:59Z",
          )
        app.handleCoreMarketDataMessage(liveBar, liveProducer)
        app.handleCoreMarketDataMessage(liveQuote, liveProducer)
        assertEquals(2, liveRecords.size)
        allowBackfillSend.countDown()
        withTimeout(5_000) { recovery.join() }
        val restRecord = backfillRecords.single()
        val restBarEnvelope = Json.decodeFromString<Envelope<JsonElement>>(restRecord.value())
        val liveEnvelopes = liveRecords.map { Json.decodeFromString<Envelope<JsonElement>>(it.value()) }
        val liveBarEnvelope = liveEnvelopes.single { it.channel == "bars" }
        assertEquals("rest", restBarEnvelope.source)
        assertEquals("ws", liveBarEnvelope.source)
        assertTrue(liveBarEnvelope.ingestTs.isAfter(restBarEnvelope.ingestTs))
      } finally {
        allowBackfillSend.countDown()
        recovery.cancelAndJoin()
        app.stop()
        client.close()
      }
    }
}
