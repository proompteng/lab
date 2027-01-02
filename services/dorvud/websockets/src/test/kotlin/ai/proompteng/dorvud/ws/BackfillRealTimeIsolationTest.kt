package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.KafkaProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import org.apache.kafka.common.TopicPartition
import org.apache.kafka.common.errors.TimeoutException
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.ArrayDeque
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import java.util.zip.CRC32
import kotlin.concurrent.withLock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Deterministic bounded-buffer producer modeling Kafka BufferPool blocking, FIFO drain, and batch timeout. */
private class BoundedBufferKafkaProducer(
  val clientId: String,
  private val capacityBytes: Long,
  private val drainIntervalNanos: Long,
  private val deliveryTimeoutMs: Long = 60_000L,
  private val maxBlockMs: Long = 10_000L,
) {
  private class QueuedRecord(
    val record: ProducerRecord<String, String>,
    val bytes: Int,
    val enqueuedAtNanos: Long,
    val callback: Callback,
    val future: CompletableFuture<RecordMetadata>,
  )

  private val lock = ReentrantLock()
  private val spaceAvailable = lock.newCondition()
  private val workAvailable = lock.newCondition()
  private val queue = ArrayDeque<QueuedRecord>()
  private val offsets = mutableMapOf<String, Long>()
  private var usedBytes = 0L
  private var closed = false

  val blockedSends = AtomicInteger(0)
  val sendErrors = AtomicInteger(0)
  val maxUsedBytes = AtomicLong(0)
  val deliveredRecords = ConcurrentLinkedQueue<Pair<ProducerRecord<String, String>, Long>>()

  private val drainer =
    Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "bounded-producer-$clientId").apply { isDaemon = true }
    }

  val mock: KafkaProducer<String, String> = mockk(relaxed = true)

  init {
    drainer.execute(::drainLoop)
    every { mock.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
      enqueue(firstArg(), secondArg())
    }
    every { mock.flush() } answers {
      awaitDrained()
    }
    every { mock.close() } answers {
      shutdown()
    }
  }

  private fun enqueue(
    record: ProducerRecord<String, String>,
    callback: Callback,
  ): CompletableFuture<RecordMetadata> {
    val bytes = record.value().length + record.key().orEmpty().length + 32
    val future = CompletableFuture<RecordMetadata>()
    val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxBlockMs)
    lock.withLock {
      while (!closed && usedBytes + bytes > capacityBytes) {
        blockedSends.incrementAndGet()
        val remaining = deadlineNanos - System.nanoTime()
        if (remaining <= 0) {
          sendErrors.incrementAndGet()
          val err = TimeoutException("Buffer exhausted for client=$clientId")
          callback.onCompletion(null, err)
          future.completeExceptionally(err)
          return future
        }
        spaceAvailable.awaitNanos(remaining)
      }
      if (closed) {
        val err = IllegalStateException("Producer closed client=$clientId")
        callback.onCompletion(null, err)
        future.completeExceptionally(err)
        return future
      }
      usedBytes += bytes
      maxUsedBytes.accumulateAndGet(usedBytes, ::maxOf)
      queue.addLast(QueuedRecord(record, bytes, System.nanoTime(), callback, future))
      workAvailable.signal()
    }
    return future
  }

  private fun drainLoop() {
    while (true) {
      val item =
        lock.withLock {
          while (queue.isEmpty() && !closed) {
            workAvailable.await()
          }
          if (queue.isEmpty() && closed) return
          queue.removeFirst()
        }
      if (drainIntervalNanos > 0) {
        TimeUnit.NANOSECONDS.sleep(drainIntervalNanos)
      }
      val nowNanos = System.nanoTime()
      val ageMs = TimeUnit.NANOSECONDS.toMillis(nowNanos - item.enqueuedAtNanos)
      lock.withLock {
        usedBytes -= item.bytes
        spaceAvailable.signalAll()
      }
      if (ageMs > deliveryTimeoutMs) {
        sendErrors.incrementAndGet()
        val err = TimeoutException("Expiring record for ${item.record.topic()}: ${ageMs}ms")
        item.callback.onCompletion(null, err)
        item.future.completeExceptionally(err)
      } else {
        val offset = lock.withLock { offsets.merge(item.record.topic(), 1L, Long::plus) ?: 1L }
        val metadata = RecordMetadata(TopicPartition(item.record.topic(), 0), offset, 0, 0L, 0, 0)
        deliveredRecords += item.record to ageMs
        item.callback.onCompletion(metadata, null)
        item.future.complete(metadata)
      }
    }
  }

  private fun awaitDrained() {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (System.nanoTime() < deadline) {
      val empty = lock.withLock { queue.isEmpty() }
      if (empty) return
      Thread.sleep(5)
    }
  }

  private fun shutdown() {
    lock.withLock {
      closed = true
      workAvailable.signalAll()
      spaceAvailable.signalAll()
    }
    drainer.shutdownNow()
    drainer.awaitTermination(2, TimeUnit.SECONDS)
  }
}

class BackfillRealTimeIsolationTest {
  private val json =
    Json {
      encodeDefaults = true
      ignoreUnknownKeys = true
    }

  private val symbols22 =
    listOf(
      "AAPL",
      "AMD",
      "AMZN",
      "AVGO",
      "COHR",
      "CRDO",
      "GOOGL",
      "INTC",
      "IWM",
      "LITE",
      "META",
      "MRVL",
      "MSFT",
      "MU",
      "NFLX",
      "NVDA",
      "QQQ",
      "SMH",
      "SNDK",
      "SPY",
      "TSLA",
      "WDC",
    )

  private val wsQuotes7 = listOf("AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA", "QQQ")
  private val wsTrades1 = listOf("NVDA")

  @Test
  fun `shared bounded producer reproduces multi-second live quote stall under unpaced trade burst`() =
    runBlocking {
      val shared =
        BoundedBufferKafkaProducer(
          clientId = "shared-stall-repro",
          capacityBytes = 120_000L,
          drainIntervalNanos = TimeUnit.MICROSECONDS.toNanos(4_500L),
        )
      try {
        val quoteLatenciesMs = ConcurrentLinkedQueue<Long>()
        val burstStarted = CompletableDeferred<Unit>()
        val payloadPadding = "x".repeat(400)
        val liveQuotes =
          launch(Dispatchers.IO) {
            burstStarted.await()
            repeat(20) { idx ->
              val sentAt = System.nanoTime()
              shared.mock.send(ProducerRecord("torghut.quotes.v1", "NVDA", """{"seq":$idx,"pad":"$payloadPadding"}""")) { _, err ->
                if (err == null) {
                  quoteLatenciesMs += TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - sentAt)
                }
              }
              delay(15)
            }
          }
        val tradeBurst =
          launch(Dispatchers.IO) {
            burstStarted.complete(Unit)
            repeat(600) { idx ->
              shared.mock.send(ProducerRecord("torghut.trades.v1", "NVDA", """{"id":$idx,"pad":"$payloadPadding"}""")) { _, _ -> }
            }
          }
        withTimeout(15_000) {
          tradeBurst.join()
          liveQuotes.join()
        }
        val maxQuoteLatencyMs = quoteLatenciesMs.maxOrNull() ?: 0L
        assertTrue(shared.blockedSends.get() > 0, "expected shared BufferPool blocking")
        assertTrue(
          maxQuoteLatencyMs > 1_000L,
          "expected multi-second live quote stall on shared producer, got max=${maxQuoteLatencyMs}ms",
        )
      } finally {
        shared.mock.close()
      }
    }

  @Test
  fun `isolated backfill producer and paced recovery preserve live quote freshness during cold recovery`() =
    runBlocking {
      val activeBackfills = AtomicInteger(0)
      val maxConcurrentBackfills = AtomicInteger(0)
      val tradePagesServed = AtomicInteger(0)
      val barPagesServed = AtomicInteger(0)
      val now = Instant.now()
      val baseMinute = now.truncatedTo(ChronoUnit.MINUTES).minus(Duration.ofMinutes(51))
      val tradesPerSymbol = 50
      val tradeCountTotal = symbols22.size * tradesPerSymbol
      val barsPerSymbol = 50
      val expectedBarsTotal = symbols22.size * barsPerSymbol
      val liveQuotesSent = AtomicInteger(0)
      val recoveryDone = CompletableDeferred<Unit>()
      val wsStopped = CompletableDeferred<Unit>()
      val requestedTradeSymbols = ConcurrentLinkedQueue<String>()

      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            get("/v2/stocks/trades") {
              val concurrent = activeBackfills.incrementAndGet()
              maxConcurrentBackfills.accumulateAndGet(concurrent, ::maxOf)
              try {
                val page = tradePagesServed.incrementAndGet()
                val requested =
                  call.request.queryParameters["symbols"]
                    .orEmpty()
                    .split(",")
                    .filter { it.isNotEmpty() }
                requestedTradeSymbols += requested
                val bySymbol =
                  requested.joinToString(",") { sym ->
                    val symbolOffset = (symbols22.indexOf(sym).coerceAtLeast(0)) * 1_000
                    val rows =
                      (0 until tradesPerSymbol).joinToString(",") { idx ->
                        val ts = now.minusSeconds((idx + 10).toLong()).toString()
                        """{"t":"$ts","p":140.5,"s":10,"i":${10_000 + symbolOffset + idx},"x":"V"}"""
                      }
                    """"$sym":[$rows]"""
                  }
                call.respondText("""{"trades":{$bySymbol},"next_page_token":null}""")
              } finally {
                activeBackfills.decrementAndGet()
              }
            }
            get("/v2/stocks/bars") {
              val concurrent = activeBackfills.incrementAndGet()
              maxConcurrentBackfills.accumulateAndGet(concurrent, ::maxOf)
              try {
                barPagesServed.incrementAndGet()
                val bySymbol =
                  symbols22.joinToString(",") { sym ->
                    val bars =
                      (0 until barsPerSymbol).joinToString(",") { m ->
                        val ts = baseMinute.plus(Duration.ofMinutes(m.toLong())).toString()
                        """{"t":"$ts","o":100,"h":101,"l":99,"c":100.5,"v":10,"n":2,"vw":100.2}"""
                      }
                    """"$sym":[$bars]"""
                  }
                call.respondText("""{"bars":{$bySymbol},"next_page_token":null}""")
              } finally {
                activeBackfills.decrementAndGet()
              }
            }
            get("/v2/stocks/quotes/latest") {
              val raw = call.request.queryParameters["symbols"].orEmpty()
              val syms = raw.split(",").filter { it.isNotEmpty() }
              val ts = Instant.now().toString()
              val body =
                syms.joinToString(",") { sym ->
                  """"$sym":{"t":"$ts","bp":100.0,"bs":100,"ap":100.1,"as":100}"""
                }
              call.respondText("""{"quotes":{$body}}""")
            }
            get("/v2/stocks/trades/latest") {
              val raw = call.request.queryParameters["symbols"].orEmpty()
              val syms = raw.split(",").filter { it.isNotEmpty() }
              val ts = Instant.now().toString()
              val body =
                syms.joinToString(",") { sym ->
                  """"$sym":{"t":"$ts","p":100.05,"s":50,"i":1}"""
                }
              call.respondText("""{"trades":{$body}}""")
            }
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val request = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
              val ack = JsonObject(request - "action" + ("T" to JsonPrimitive("subscription")))
              send(Frame.Text(JsonArray(listOf(ack)).toString()))
              try {
                while (!recoveryDone.isCompleted) {
                  val idx = liveQuotesSent.incrementAndGet()
                  val sym = wsQuotes7[idx % wsQuotes7.size]
                  val bid = 150.0 + (idx % 100) * 0.01
                  val ts = Instant.now().toString()
                  val frame =
                    buildString {
                      append("""[{"T":"q","S":"$sym","t":"$ts","bp":$bid,"bs":100,"ap":${bid + 0.05},"as":100}""")
                      if (idx % 20 == 0) {
                        append(""",{"T":"t","S":"NVDA","t":"$ts","p":141.0,"s":5,"i":${900_000 + idx}}""")
                      }
                      append("]")
                    }
                  send(Frame.Text(frame))
                  delay(10)
                }
                for (frame in incoming) Unit
              } finally {
                wsStopped.complete(Unit)
              }
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val producers = ConcurrentLinkedQueue<BoundedBufferKafkaProducer>()
      val latestQuoteSymbols = symbols22.filterNot { it in wsQuotes7 }
      val latestTradeSymbols = symbols22.filterNot { it in wsTrades1 }
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to symbols22.joinToString(","),
            "SYMBOLS_ALLOWLIST" to symbols22.joinToString(","),
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "ALPACA_MARKET_DATA_BARS_SYMBOLS" to symbols22.joinToString(","),
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to wsQuotes7.joinToString(","),
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to wsTrades1.joinToString(","),
            "ALPACA_LATEST_QUOTE_SYMBOLS" to latestQuoteSymbols.joinToString(","),
            "ALPACA_LATEST_TRADE_SYMBOLS" to latestTradeSymbols.joinToString(","),
            "ALPACA_LATEST_POLL_INTERVAL_MS" to "1000",
            "ENABLE_BARS_BACKFILL" to "true",
            "ENABLE_TRADES_BACKFILL" to "true",
            "TRADES_BACKFILL_MAX_RECORDS" to tradeCountTotal.toString(),
            "KAFKA_BUFFER_MEMORY_BYTES" to "262144",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )
      val app =
        ForwarderApp(
          config = config,
          producerFactory = { cfg ->
            val cap = if (cfg.kafka.clientId.endsWith("-backfill")) 64_000L else cfg.kafka.bufferMemoryBytes
            val drain = if (cfg.kafka.clientId.endsWith("-backfill")) 500_000L else 100_000L
            BoundedBufferKafkaProducer(cfg.kafka.clientId, cap, drain).also { producers += it }.mock
          },
          recoveryConsumerFactory = { cfg, suffix ->
            emptyRetainedConsumer(if (suffix == "bar-recovery") requireNotNull(cfg.topics.bars1m) else cfg.topics.trades)
          },
          startupBackfillGraceMs = 200L,
          backfillBatchPacingMs = 5L,
          retainedReadPacingMs = 0L,
        )
      val job = app.start()
      try {
        withTimeout(30_000) {
          while (true) {
            val backfillProducer = producers.firstOrNull { it.clientId == "dorvud-ws-backfill" }
            val restTrades =
              backfillProducer
                ?.deliveredRecords
                ?.count { (rec, _) -> rec.topic() == config.topics.trades } ?: 0
            val restBars =
              backfillProducer
                ?.deliveredRecords
                ?.count { (rec, _) -> rec.topic() == config.topics.bars1m } ?: 0
            if (restTrades >= tradeCountTotal && restBars >= expectedBarsTotal) break
            delay(25)
          }
          recoveryDone.complete(Unit)
        }
        assertEquals(setOf("dorvud-ws", "dorvud-ws-backfill"), producers.map { it.clientId }.toSet())
        val liveProducer = producers.single { it.clientId == "dorvud-ws" }
        val backfillProducer = producers.single { it.clientId == "dorvud-ws-backfill" }

        assertEquals(0, liveProducer.sendErrors.get(), "live producer must have zero send errors")
        assertEquals(0, backfillProducer.sendErrors.get(), "backfill producer must have zero send errors")
        assertEquals(1, maxConcurrentBackfills.get(), "bar and trade backfill must be serialized")

        val liveQuoteRecords =
          liveProducer.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.quotes && rec.value().contains("\"source\":\"ws\"") }
        assertTrue(liveQuoteRecords.isNotEmpty(), "expected live WS quotes delivered during recovery")
        val maxLiveQueueAgeMs = liveQuoteRecords.maxOf { (_, ageMs) -> ageMs }
        assertTrue(
          maxLiveQueueAgeMs < 500L,
          "expected live WS quote queue age < 500ms during cold recovery, got ${maxLiveQueueAgeMs}ms",
        )

        val backfillTrades =
          backfillProducer.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.trades }
            .map { (rec, _) -> Json.decodeFromString<Envelope<AlpacaTrade>>(rec.value()) }
        assertEquals(tradeCountTotal, backfillTrades.size)
        assertEquals(symbols22.toSet(), backfillTrades.map { it.symbol }.toSet())
        assertEquals(symbols22.toSet(), requestedTradeSymbols.toSet())
        assertTrue(backfillTrades.all { it.source == "rest" })
        val tradeTimes = backfillTrades.map { it.eventTs }
        assertEquals(tradeTimes.sorted(), tradeTimes, "backfill trades must arrive in chronological order")

        val backfillBars =
          backfillProducer.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.bars1m }
            .map { (rec, _) -> Json.decodeFromString<Envelope<AlpacaBar>>(rec.value()) }
        assertEquals(expectedBarsTotal, backfillBars.size)
        assertTrue(backfillBars.all { it.source == "rest" })

        val readiness = app.readinessInfo()
        assertTrue(readiness.gates.alpacaWs)
        assertTrue(readiness.gates.kafka)
      } finally {
        recoveryDone.complete(Unit)
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }

  @Test
  fun `restart seeding skips identical bars preserves corrections and deduplicates retained trades over full bounded lookback`() =
    runBlocking {
      val processStartedAt = Instant.parse("2026-12-30T20:56:20Z")
      val now = processStartedAt.plusSeconds(40)
      val barBase = now.truncatedTo(ChronoUnit.MINUTES).minus(Duration.ofMinutes(205))
      val retainedBars =
        (0 until 200).map { idx ->
          val ts = barBase.plus(Duration.ofMinutes(idx.toLong()))
          val bar =
            AlpacaBar(
              symbol = "NVDA",
              timestamp = ts.toString(),
              open = 100.0,
              high = 101.0,
              low = 99.0,
              close = 100.5,
              volume = 10.0,
            )
          val env =
            Envelope(
              ingestTs = ts.plusSeconds(61),
              eventTs = ts,
              feed = "iex",
              channel = "bars",
              symbol = "NVDA",
              seq = idx.toLong() + 1L,
              payload = bar,
              provider = "alpaca",
              marketSession = classifyMarketSession(ts).id,
              delayClass = marketDataDelayClass(EquityFeed.Iex, "bars").id,
              isFinal = true,
              source = "ws",
              version = 2,
            )
          RetainedTopicRecord(0, idx.toLong(), ts.plusSeconds(61).toEpochMilli(), "NVDA", json.encodeToString(env))
        }
      val priorTradeAt = processStartedAt.minusSeconds(16)
      val latestSampleAt = processStartedAt.minusSeconds(2)
      val retainedTrades =
        listOf(
          RetainedTopicRecord(
            0,
            0L,
            priorTradeAt.toEpochMilli(),
            "NVDA",
            json.encodeToString(
              Envelope(
                ingestTs = priorTradeAt.plusMillis(15),
                eventTs = priorTradeAt,
                feed = "iex",
                channel = "trades",
                symbol = "NVDA",
                seq = 1L,
                payload = AlpacaTrade(symbol = "NVDA", id = 10L, price = 140.0, size = 100.0, timestamp = priorTradeAt.toString()),
                provider = "alpaca",
                marketSession = classifyMarketSession(priorTradeAt).id,
                delayClass = marketDataDelayClass(EquityFeed.Iex, "trades").id,
                isFinal = true,
                source = "ws",
                version = 2,
              ),
            ),
          ),
          RetainedTopicRecord(
            0,
            1L,
            latestSampleAt.toEpochMilli(),
            "NVDA",
            json.encodeToString(
              Envelope(
                ingestTs = latestSampleAt.plusMillis(20),
                eventTs = latestSampleAt,
                feed = "iex",
                channel = "trades",
                symbol = "NVDA",
                seq = 2L,
                payload = AlpacaTrade(symbol = "NVDA", id = 11L, price = 140.1, size = 50.0, timestamp = latestSampleAt.toString()),
                provider = "alpaca",
                marketSession = classifyMarketSession(latestSampleAt).id,
                delayClass = marketDataDelayClass(EquityFeed.Iex, "trades").id,
                isFinal = true,
                source = LATEST_REST_SOURCE,
                version = 2,
              ),
            ),
          ),
        )

      val capturedTradeStarts = ConcurrentLinkedQueue<String>()
      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            get("/v2/stocks/bars") {
              val rows =
                (0 until 203).joinToString(",") { idx ->
                  val ts = barBase.plus(Duration.ofMinutes(idx.toLong())).toString()
                  val close = if (idx in 10..14) 100.75 else 100.5
                  """{"t":"$ts","o":100,"h":101,"l":99,"c":$close,"v":10}"""
                }
              call.respondText("""{"bars":{"NVDA":[$rows]},"next_page_token":null}""")
            }
            get("/v2/stocks/trades") {
              capturedTradeStarts += requireNotNull(call.request.queryParameters["start"])
              val gapTs = processStartedAt.minusSeconds(5).toString()
              call.respondText(
                """{"trades":{"NVDA":[
                  {"t":"$priorTradeAt","p":140.0,"s":100,"i":10},
                  {"t":"$gapTs","p":140.2,"s":25,"i":12}
                ]},"next_page_token":null}""",
              )
            }
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val request = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
              val ack = JsonObject(request - "action" + ("T" to JsonPrimitive("subscription")))
              send(Frame.Text(JsonArray(listOf(ack)).toString()))
              for (frame in incoming) Unit
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to "NVDA",
            "ENABLE_BARS_BACKFILL" to "true",
            "ENABLE_TRADES_BACKFILL" to "true",
            "BARS_BACKFILL_LOOKBACK_HOURS" to "120",
            "TRADES_BACKFILL_LOOKBACK_HOURS" to "120",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )
      val producers = ConcurrentLinkedQueue<BoundedBufferKafkaProducer>()
      val app =
        ForwarderApp(
          config = config,
          producerFactory = { cfg ->
            BoundedBufferKafkaProducer(cfg.kafka.clientId, 256_000L, 0L).also { producers += it }.mock
          },
          nowMs = { now.toEpochMilli() },
          recoveryConsumerFactory = { cfg, suffix ->
            if (suffix == "bar-recovery") {
              retainedTopicConsumer(requireNotNull(cfg.topics.bars1m), 1, retainedBars)
            } else {
              retainedTopicConsumer(cfg.topics.trades, 1, retainedTrades)
            }
          },
          startupBackfillGraceMs = 50L,
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
        )
      val job = app.start()
      try {
        withTimeout(15_000) {
          while (true) {
            val backfill = producers.firstOrNull { it.clientId == "dorvud-ws-backfill" }
            val bars = backfill?.deliveredRecords?.count { (rec, _) -> rec.topic() == config.topics.bars1m } ?: 0
            val trades = backfill?.deliveredRecords?.count { (rec, _) -> rec.topic() == config.topics.trades } ?: 0
            if (bars >= 8 && trades >= 1 && capturedTradeStarts.isNotEmpty()) break
            delay(20)
          }
        }
        val backfill = producers.single { it.clientId == "dorvud-ws-backfill" }
        val emittedBars =
          backfill.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.bars1m }
            .map { (rec, _) -> Json.decodeFromString<Envelope<AlpacaBar>>(rec.value()) }
        // 5 genuine corrections (indices 10..14) + 3 missing gaps (indices 200..202) = 8 bars.
        assertEquals(8, emittedBars.size)
        assertEquals(5, emittedBars.count { it.payload.close == 100.75 })
        // Trade backfill keeps the full bounded lookback so prior live trades cannot truncate an unrecovered outage gap.
        assertEquals(now.minus(Duration.ofHours(120)).toString(), capturedTradeStarts.single())
        val emittedTrades =
          backfill.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.trades }
            .map { (rec, _) -> Json.decodeFromString<Envelope<AlpacaTrade>>(rec.value()) }
        assertEquals(listOf(12L), emittedTrades.map { it.payload.id })
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }

  @Test
  fun `trade backfill retries transient REST failure without jangarSymbolsUrl and deduplicates live trades`() =
    runBlocking {
      val tradeCalls = AtomicInteger(0)
      val liveTradeAcked = CompletableDeferred<Unit>()
      val now = Instant.parse("2026-12-30T20:57:00Z")
      val liveAt = now.minusSeconds(2)
      val gapAt = now.minusSeconds(15)
      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            get("/v2/stocks/trades") {
              val callNum = tradeCalls.incrementAndGet()
              if (callNum == 1) {
                call.respondText("transient error", status = HttpStatusCode.InternalServerError)
                return@get
              }
              liveTradeAcked.await()
              call.respondText(
                """{"trades":{"NVDA":[
                  {"t":"$liveAt","p":141.0,"s":50,"i":501,"x":"V"},
                  {"t":"$gapAt","p":140.5,"s":25,"i":502,"x":"V"}
                ]},"next_page_token":null}""",
              )
            }
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val request = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
              val ack = JsonObject(request - "action" + ("T" to JsonPrimitive("subscription")))
              send(Frame.Text(JsonArray(listOf(ack)).toString()))
              send(Frame.Text("""[{"T":"t","S":"NVDA","t":"$liveAt","p":141.0,"s":50,"i":501,"x":"V"}]"""))
              for (frame in incoming) Unit
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to "NVDA",
            "ENABLE_BARS_BACKFILL" to "false",
            "ENABLE_TRADES_BACKFILL" to "true",
            "TRADES_BACKFILL_LOOKBACK_HOURS" to "120",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )
      val producers = ConcurrentLinkedQueue<BoundedBufferKafkaProducer>()
      val app =
        ForwarderApp(
          config = config,
          producerFactory = { cfg ->
            BoundedBufferKafkaProducer(cfg.kafka.clientId, 256_000L, 0L).also { producers += it }.mock
          },
          nowMs = { now.toEpochMilli() },
          recoveryConsumerFactory = { cfg, _ -> emptyRetainedConsumer(cfg.topics.trades) },
          startupBackfillGraceMs = 50L,
          backfillBatchPacingMs = 0L,
          retainedReadPacingMs = 0L,
          tradeBackfillRetryBaseMs = 25L,
        )
      val job = app.start()
      try {
        withTimeout(15_000) {
          while (true) {
            val live = producers.firstOrNull { it.clientId == "dorvud-ws" }
            if (!liveTradeAcked.isCompleted &&
              live?.deliveredRecords?.any { (rec, _) -> rec.topic() == config.topics.trades } == true
            ) {
              // Ensure Kafka callback adds the live identity to startupLiveTrades before REST retry returns.
              delay(50)
              liveTradeAcked.complete(Unit)
            }
            val backfill = producers.firstOrNull { it.clientId == "dorvud-ws-backfill" }
            val backfillCount = backfill?.deliveredRecords?.count { (rec, _) -> rec.topic() == config.topics.trades } ?: 0
            if (tradeCalls.get() >= 2 && backfillCount >= 1) break
            delay(20)
          }
        }
        assertTrue(tradeCalls.get() >= 2, "expected transient REST failure retry without jangarSymbolsUrl")
        val backfill = producers.single { it.clientId == "dorvud-ws-backfill" }
        val emittedTrades =
          backfill.deliveredRecords
            .filter { (rec, _) -> rec.topic() == config.topics.trades }
            .map { (rec, _) -> Json.decodeFromString<Envelope<AlpacaTrade>>(rec.value()) }
        assertEquals(listOf(502L), emittedTrades.map { it.payload.id })
      } finally {
        liveTradeAcked.complete(Unit)
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }

  @Test
  fun `AlpacaRestClient reserves HTTP slots for realtime polls while backfill request is blocked`() =
    runBlocking {
      val backfillEntered = CompletableDeferred<Unit>()
      val releaseBackfill = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine { request ->
            if (request.url.encodedPath.endsWith("/bars")) {
              backfillEntered.complete(Unit)
              releaseBackfill.await()
              respond("""{"bars":{}}""")
            } else {
              respond("""{"ok":true}""")
            }
          },
        )
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "SYMBOLS" to "NVDA",
          ),
        )
      try {
        val rest = AlpacaRestClient(config, client)
        val backfill =
          async {
            rest.get("https://data.alpaca.markets/v2/stocks/bars", priority = RestRequestPriority.BACKFILL) {}
          }
        withTimeout(5_000) { backfillEntered.await() }
        val realtime =
          withTimeout(5_000) {
            coroutineScope {
              listOf(
                async { rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest", priority = RestRequestPriority.REALTIME) {} },
                async { rest.get("https://data.alpaca.markets/v2/stocks/trades/latest", priority = RestRequestPriority.REALTIME) {} },
              ).awaitAll()
            }
          }
        assertEquals(listOf("""{"ok":true}""", """{"ok":true}"""), realtime)
        assertTrue(!backfill.isCompleted, "realtime requests must finish while backfill is still blocked")
        releaseBackfill.complete(Unit)
        assertEquals("""{"bars":{}}""", withTimeout(5_000) { backfill.await() })
      } finally {
        releaseBackfill.complete(Unit)
        client.close()
      }
    }

  @Test
  fun `AlpacaRestClient unstarves BarRecovery under continuous 1 Hz latest_rest polling within rate ceiling`() =
    runBlocking {
      val dispatched = ConcurrentLinkedQueue<Pair<String, Long>>()
      val startNanos = System.nanoTime()
      val client =
        HttpClient(
          MockEngine { request ->
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos)
            val lane = if (request.url.encodedPath.endsWith("/bars")) "backfill" else "realtime"
            dispatched += lane to elapsedMs
            respond("""{"ok":true}""")
          },
        )
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "SYMBOLS" to "NVDA",
          ),
        )
      try {
        val rest =
          AlpacaRestClient(
            config = config,
            client = client,
            globalPacingMs = 60L,
            realtimePacingMs = 100L,
            backfillPacingMs = 100L,
          )
        val stopRealtime = CompletableDeferred<Unit>()
        val realtimeQuotes =
          launch {
            while (!stopRealtime.isCompleted) {
              rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest", priority = RestRequestPriority.REALTIME) {}
              delay(100)
            }
          }
        val realtimeTrades =
          launch {
            delay(50)
            while (!stopRealtime.isCompleted) {
              rest.get("https://data.alpaca.markets/v2/stocks/trades/latest", priority = RestRequestPriority.REALTIME) {}
              delay(100)
            }
          }
        delay(80)
        val backfillStart = System.nanoTime()
        repeat(4) {
          rest.get("https://data.alpaca.markets/v2/stocks/bars", priority = RestRequestPriority.BACKFILL) {}
        }
        val backfillElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - backfillStart)
        stopRealtime.complete(Unit)
        withTimeout(5_000) {
          realtimeQuotes.join()
          realtimeTrades.join()
        }
        val events = dispatched.toList()
        val backfillEvents = events.filter { it.first == "backfill" }
        assertEquals(4, backfillEvents.size)
        assertTrue(
          backfillElapsedMs < 2_000L,
          "expected 4 backfill requests to complete promptly under 1 Hz realtime load, took ${backfillElapsedMs}ms",
        )
        assertTrue(events.any { it.first == "realtime" })
        // Verify consecutive dispatches respect the global rate ceiling.
        for (i in 1 until events.size) {
          val spacingMs = events[i].second - events[i - 1].second
          assertTrue(spacingMs >= 45L, "global spacing violation at idx=$i: ${spacingMs}ms")
        }
      } finally {
        client.close()
      }
    }

  @Test
  fun `supplemental WS initializes without relay, isolates stale COHR from readiness, and issues bounded RTH resubscribe`() =
    runBlocking {
      val clockMs = AtomicLong(Instant.parse("2026-12-30T15:00:00Z").toEpochMilli())
      val wsSubscriptions = ConcurrentLinkedQueue<JsonObject>()
      val resubscribeSeen = CompletableDeferred<JsonObject>()
      val restQuotePolls = AtomicInteger(0)
      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            get("/v2/stocks/quotes/latest") {
              restQuotePolls.incrementAndGet()
              val ts = Instant.ofEpochMilli(clockMs.get()).toString()
              call.respondText(
                """{"quotes":{"COHR":{"t":"$ts","bp":95.1,"bs":100,"ap":95.2,"as":100,"bx":"V","ax":"V","c":["R"],"z":"C"}}}""",
              )
            }
            get("/v2/stocks/trades/latest") {
              val ts = Instant.ofEpochMilli(clockMs.get()).toString()
              call.respondText("""{"trades":{"COHR":{"t":"$ts","p":95.15,"s":50,"i":99,"x":"V"}}}""")
            }
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val admittedQuotes = mutableSetOf<String>()
              val admittedTrades = mutableSetOf<String>()
              val admittedBars = mutableSetOf<String>()
              var primarySent = false
              for (frame in incoming) {
                val req = Json.parseToJsonElement((frame as Frame.Text).readText()).jsonObject
                if (req["action"] != JsonPrimitive("subscribe")) continue
                wsSubscriptions += req
                req["quotes"]?.let { arr ->
                  (arr as JsonArray).forEach { admittedQuotes += (it as JsonPrimitive).content }
                }
                req["trades"]?.let { arr ->
                  (arr as JsonArray).forEach { admittedTrades += (it as JsonPrimitive).content }
                }
                req["bars"]?.let { arr ->
                  (arr as JsonArray).forEach { admittedBars += (it as JsonPrimitive).content }
                }
                val ack =
                  JsonObject(
                    mapOf(
                      "T" to JsonPrimitive("subscription"),
                      "quotes" to JsonArray(admittedQuotes.sorted().map(::JsonPrimitive)),
                      "trades" to JsonArray(admittedTrades.sorted().map(::JsonPrimitive)),
                      "bars" to JsonArray(admittedBars.sorted().map(::JsonPrimitive)),
                    ),
                  )
                send(Frame.Text(JsonArray(listOf(ack)).toString()))
                if (!primarySent) {
                  primarySent = true
                  val ts = Instant.ofEpochMilli(clockMs.get()).toString()
                  send(
                    Frame.Text(
                      """[
                        {"T":"q","S":"NVDA","t":"$ts","bp":140.0,"bs":100,"ap":140.05,"as":100},
                        {"T":"t","S":"NVDA","t":"$ts","p":140.02,"s":10,"i":1},
                        {"T":"b","S":"NVDA","t":"2026-12-30T14:59:00Z","o":140.0,"h":140.1,"l":139.9,"c":140.05,"v":100}
                      ]""",
                    ),
                  )
                } else if (wsSubscriptions.size >= 4) {
                  resubscribeSeen.complete(req)
                }
              }
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to "COHR,NVDA",
            "SYMBOLS_ALLOWLIST" to "COHR,NVDA",
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "ALPACA_MARKET_DATA_BARS_SYMBOLS" to "COHR,NVDA",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to "NVDA",
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to "NVDA",
            "ALPACA_LATEST_QUOTE_SYMBOLS" to "COHR",
            "ALPACA_LATEST_TRADE_SYMBOLS" to "COHR",
            "ALPACA_LATEST_POLL_INTERVAL_MS" to "1000",
            "ARANZAL_IEX_RELAY" to "false",
            "MARKET_DATA_CHANNEL_FRESHNESS_WARMUP_MS" to "0",
            "MARKET_DATA_CHANNEL_FRESHNESS_MAX_MS" to "180000",
            "HEALTH_NOT_READY_KILL_AFTER_MS" to "120000",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )
      val producer = BoundedBufferKafkaProducer("dorvud-ws", 256_000L, 0L)
      val app =
        ForwarderApp(
          config = config,
          producerFactory = { producer.mock },
          nowMs = { clockMs.get() },
          supplementalWsStaleAfterMs = 200L,
          supplementalWsResubscribeCooldownBaseMs = 200L,
        )
      val job = app.start()
      try {
        // Wait for primary subscribe + supplemental COHR quotes + supplemental COHR trades (3 subscribes).
        withTimeout(10_000) {
          while (wsSubscriptions.size < 3 || !app.isReady()) {
            delay(25)
          }
        }
        assertTrue(app.isReady())
        assertTrue(app.isAlive())

        // Advance clock by 15s during RTH without any COHR WS events: primary readiness stays green,
        // LatestMarketData falls back to REST /latest, and bounded supplemental WS resubscribe fires.
        clockMs.addAndGet(15_000L)
        val resubscribe = withTimeout(10_000) { resubscribeSeen.await() }
        assertTrue(resubscribe.containsKey("quotes") || resubscribe.containsKey("trades"))
        assertTrue(app.isReady(), "stale supplemental WS symbol must never fail primary pod readiness")
        assertTrue(app.isAlive(), "stale supplemental WS symbol must never trigger liveness kill")
        withTimeout(5_000) {
          while (restQuotePolls.get() < 1) delay(25)
        }
        assertTrue(
          producer.deliveredRecords.any { (rec, _) ->
            rec.topic() == config.topics.quotes && rec.key() == "COHR" && rec.value().contains("\"source\":\"$LATEST_REST_SOURCE\"")
          },
          "expected LatestMarketData REST fallback for stale supplemental COHR quote",
        )
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        producer.mock.close()
        server.stop(0, 1000)
      }
    }

  @Test
  fun `sharded static IEX supplemental subscriptions stay within shard ownership without cross-shard duplicates`() =
    runBlocking {
      val allSymbols = listOf("AAPL", "AMD", "COHR", "CRDO", "GOOGL", "INTC", "META", "NVDA")

      fun shardBucket(symbol: String): Int {
        val crc = CRC32()
        crc.update(symbol.toByteArray(StandardCharsets.UTF_8))
        return (crc.value % 2L).toInt()
      }

      val shard0Owned = allSymbols.filter { shardBucket(it) == 0 }.toSet()
      val shard1Owned = allSymbols.filter { shardBucket(it) == 1 }.toSet()
      assertTrue(shard0Owned.isNotEmpty(), "expected shard 0 to own at least one symbol")
      assertTrue(shard1Owned.isNotEmpty(), "expected shard 1 to own at least one symbol")
      assertTrue((shard0Owned intersect shard1Owned).isEmpty(), "shard ownership sets must be disjoint")
      assertEquals(allSymbols.toSet(), shard0Owned + shard1Owned)

      val ownedByShard = mapOf(0 to shard0Owned, 1 to shard1Owned)
      val requestedByShard =
        mapOf(
          0 to ConcurrentHashMap<String, MutableSet<String>>(),
          1 to ConcurrentHashMap<String, MutableSet<String>>(),
        )
      val ts = Instant.parse("2026-12-30T15:00:00Z").toString()

      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          routing {
            webSocket("/v2/iex") {
              incoming.receive()
              send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
              val admitted =
                mutableMapOf(
                  "bars" to mutableSetOf<String>(),
                  "quotes" to mutableSetOf<String>(),
                  "trades" to mutableSetOf<String>(),
                )
              var shardId: Int? = null
              var testFrameSent = false
              for (frame in incoming) {
                val req = Json.parseToJsonElement((frame as Frame.Text).readText()).jsonObject
                if (req["action"] != JsonPrimitive("subscribe")) continue
                val bars = (req["bars"] as? JsonArray)?.map { (it as JsonPrimitive).content }.orEmpty()
                val quotes = (req["quotes"] as? JsonArray)?.map { (it as JsonPrimitive).content }.orEmpty()
                val trades = (req["trades"] as? JsonArray)?.map { (it as JsonPrimitive).content }.orEmpty()
                if (shardId == null && bars.isNotEmpty()) {
                  shardId =
                    when {
                      bars.all { it in shard0Owned } -> 0
                      bars.all { it in shard1Owned } -> 1
                      else -> error("primary bars subscribe crossed shard boundary: $bars")
                    }
                }
                shardId?.let { id ->
                  val recorded = requestedByShard.getValue(id)
                  recorded.computeIfAbsent("bars") { ConcurrentHashMap.newKeySet() }.addAll(bars)
                  recorded.computeIfAbsent("quotes") { ConcurrentHashMap.newKeySet() }.addAll(quotes)
                  recorded.computeIfAbsent("trades") { ConcurrentHashMap.newKeySet() }.addAll(trades)
                }
                admitted.getValue("bars").addAll(bars)
                admitted.getValue("quotes").addAll(quotes)
                admitted.getValue("trades").addAll(trades)
                val ack =
                  JsonObject(
                    mapOf(
                      "T" to JsonPrimitive("subscription"),
                      "bars" to JsonArray(admitted.getValue("bars").sorted().map(::JsonPrimitive)),
                      "quotes" to JsonArray(admitted.getValue("quotes").sorted().map(::JsonPrimitive)),
                      "trades" to JsonArray(admitted.getValue("trades").sorted().map(::JsonPrimitive)),
                    ),
                  )
                send(Frame.Text(JsonArray(listOf(ack)).toString()))
                val id = shardId
                if (id != null && !testFrameSent) {
                  val expectedOwned = ownedByShard.getValue(id)
                  if (admitted.getValue("quotes").containsAll(expectedOwned) &&
                    admitted.getValue("trades").containsAll(expectedOwned)
                  ) {
                    testFrameSent = true
                    // Put non-owned symbols first and owned symbols last so observing owned deliveries proves
                    // every cross-shard event in the same frame was already filtered out.
                    val nonOwned = allSymbols.filterNot { it in expectedOwned }
                    val orderedSymbols = nonOwned + expectedOwned.sorted()
                    val events =
                      orderedSymbols.flatMap { sym ->
                        listOf(
                          """{"T":"q","S":"$sym","t":"$ts","bp":100.0,"bs":100,"ap":100.1,"as":100}""",
                          """{"T":"t","S":"$sym","t":"$ts","p":100.05,"s":10,"i":${100 + allSymbols.indexOf(sym)}}""",
                        )
                      }
                    // Keep the receive loop active briefly to record/ACK any unexpected supplemental subscribes first.
                    launch {
                      delay(150)
                      send(Frame.Text("[${events.joinToString(",")}]"))
                    }
                  }
                }
              }
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port

      fun shardConfig(shardIndex: Int) =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "SYMBOLS" to allSymbols.joinToString(","),
            "SYMBOLS_ALLOWLIST" to allSymbols.joinToString(","),
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "ARANZAL_IEX_RELAY" to "false",
            "SHARD_COUNT" to "2",
            "SHARD_INDEX" to shardIndex.toString(),
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )

      val config0 = shardConfig(0)
      val config1 = shardConfig(1)
      val producer0 = BoundedBufferKafkaProducer("dorvud-ws-shard-0", 256_000L, 0L)
      val producer1 = BoundedBufferKafkaProducer("dorvud-ws-shard-1", 256_000L, 0L)
      val app0 = ForwarderApp(config = config0, producerFactory = { producer0.mock })
      val app1 = ForwarderApp(config = config1, producerFactory = { producer1.mock })
      val job0 = app0.start()
      val job1 = app1.start()
      try {
        fun publishedSymbols(
          producer: BoundedBufferKafkaProducer,
          topic: String,
        ): List<String> =
          producer.deliveredRecords
            .filter { (rec, _) -> rec.topic() == topic }
            .map { (rec, _) -> rec.key() }

        withTimeout(10_000) {
          while (true) {
            val q0 = publishedSymbols(producer0, config0.topics.quotes).toSet()
            val t0 = publishedSymbols(producer0, config0.topics.trades).toSet()
            val q1 = publishedSymbols(producer1, config1.topics.quotes).toSet()
            val t1 = publishedSymbols(producer1, config1.topics.trades).toSet()
            if (q0.containsAll(shard0Owned) && t0.containsAll(shard0Owned) &&
              q1.containsAll(shard1Owned) && t1.containsAll(shard1Owned)
            ) {
              break
            }
            delay(25)
          }
        }

        for (channel in listOf("bars", "quotes", "trades")) {
          assertEquals(
            shard0Owned,
            requestedByShard.getValue(0)[channel]?.toSet().orEmpty(),
            "shard 0 $channel subscriptions must stay within shard 0 ownership",
          )
          assertEquals(
            shard1Owned,
            requestedByShard.getValue(1)[channel]?.toSet().orEmpty(),
            "shard 1 $channel subscriptions must stay within shard 1 ownership",
          )
        }

        val shard0PublishedQuotes = publishedSymbols(producer0, config0.topics.quotes)
        val shard0PublishedTrades = publishedSymbols(producer0, config0.topics.trades)
        val shard1PublishedQuotes = publishedSymbols(producer1, config1.topics.quotes)
        val shard1PublishedTrades = publishedSymbols(producer1, config1.topics.trades)

        assertEquals(shard0Owned, shard0PublishedQuotes.toSet())
        assertEquals(shard0Owned, shard0PublishedTrades.toSet())
        assertEquals(shard1Owned, shard1PublishedQuotes.toSet())
        assertEquals(shard1Owned, shard1PublishedTrades.toSet())
        assertTrue((shard0PublishedQuotes.toSet() intersect shard1PublishedQuotes.toSet()).isEmpty())
        assertTrue((shard0PublishedTrades.toSet() intersect shard1PublishedTrades.toSet()).isEmpty())
        assertEquals(allSymbols.size, shard0PublishedQuotes.size + shard1PublishedQuotes.size)
        assertEquals(allSymbols.size, shard0PublishedTrades.size + shard1PublishedTrades.size)
      } finally {
        app0.stop()
        app1.stop()
        withTimeout(5_000) {
          job0.join()
          job1.join()
        }
        producer0.mock.close()
        producer1.mock.close()
        server.stop(0, 1000)
      }
    }
}
