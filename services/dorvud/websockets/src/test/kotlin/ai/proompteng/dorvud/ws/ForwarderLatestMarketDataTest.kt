package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Metrics
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.KafkaProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import java.io.File
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ForwarderLatestMarketDataTest {
  private val fixture = Json.parseToJsonElement(File("../fixtures/alpaca-latest-v1.json").readText()).jsonObject
  private val observedAt = Instant.parse(fixture.getValue("observedAt").jsonPrimitive.content).toEpochMilli()
  private val config =
    ForwarderConfig.fromEnv(
      mapOf(
        "ALPACA_KEY_ID" to "key",
        "ALPACA_SECRET_KEY" to "secret",
        "SYMBOLS" to "AAPL,AMD,SPY",
        "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to "SPY",
        "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to "SPY",
        "ALPACA_LATEST_SYMBOLS" to "AAPL,AMD",
      ),
    )

  private fun producer(records: ConcurrentLinkedQueue<ProducerRecord<String, String>>): KafkaProducer<String, String> {
    val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
    val metadata = mockk<RecordMetadata>()
    every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
      records += firstArg<ProducerRecord<String, String>>()
      secondArg<Callback>().onCompletion(metadata, null)
      CompletableFuture.completedFuture(metadata)
    }
    return producer
  }

  @Test
  fun `native Kafka records match the Bayn fixture without satisfying websocket readiness`() =
    runBlocking {
      val client =
        HttpClient(
          MockEngine { request ->
            respond(fixture.getValue("${request.url.encodedPath.split('/')[3]}Response").toString())
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app = ForwarderApp(config, nowMs = { observedAt }, httpClient = client)
      try {
        val producer = producer(records)
        app.pollLatestMarketData(producer)
        app.pollLatestMarketData(producer)
        assertEquals(fixture.getValue("envelopes"), JsonArray(records.map { Json.parseToJsonElement(it.value()) }))
        assertEquals(
          listOf(config.topics.quotes, config.topics.quotes, config.topics.trades, config.topics.trades),
          records.map { it.topic() },
        )
        assertTrue(requireNotNull(app.readinessInfo().latestRestObservations).unavailableSymbols.values.all { it.isEmpty() })
        assertFalse(app.readinessInfo().gates.alpacaWs)
        assertEquals(0, app.readinessInfo().alpacaMarketDataWs.subscribedSymbolCount)
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `canceling publication interrupts a blocking Kafka send without acknowledging the sample`() =
    runBlocking {
      val client =
        HttpClient(
          MockEngine { request ->
            respond(fixture.getValue("${request.url.encodedPath.split('/')[3]}Response").toString())
          },
        )
      val entered = CompletableDeferred<Unit>()
      val interrupted = CompletableDeferred<Unit>()
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        entered.complete(Unit)
        try {
          Thread.sleep(3000)
          CompletableFuture.completedFuture(mockk<RecordMetadata>())
        } catch (error: InterruptedException) {
          interrupted.complete(Unit)
          throw error
        }
      }
      val app = ForwarderApp(config, nowMs = { observedAt }, httpClient = client)
      val publication = launch(Dispatchers.Default) { app.pollLatestMarketData(producer) }
      try {
        withTimeout(5000) { entered.await() }
        withTimeout(1000) {
          publication.cancelAndJoin()
          interrupted.await()
        }
        assertTrue(requireNotNull(app.readinessInfo().latestRestObservations).acknowledgedEventAtMs.isEmpty())
      } finally {
        publication.cancelAndJoin()
        app.stop()
        client.close()
      }
    }

  @Test
  fun `polling starts without a websocket and application shutdown cancels its HTTP request`() =
    runBlocking {
      val entered = CompletableDeferred<Unit>()
      val canceled = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine { request ->
            if (request.url.encodedPath.endsWith("/latest")) {
              entered.complete(Unit)
              try {
                awaitCancellation()
              } finally {
                canceled.complete(Unit)
              }
            } else {
              error("no websocket connection")
            }
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app = ForwarderApp(config, producerFactory = { producer(records) }, nowMs = { observedAt }, httpClient = client)
      val job = app.start()
      try {
        withTimeout(5000) { entered.await() }
      } finally {
        app.stop()
        withTimeout(5000) {
          job.join()
          canceled.await()
        }
        client.close()
      }
      assertTrue(job.isCompleted)
      assertTrue(records.none { it.topic() == config.topics.quotes || it.topic() == config.topics.trades })
    }

  @Test
  fun `channel publication pipelines Kafka sends before awaiting broker acks and preserves partial retries`() =
    runBlocking {
      val client =
        HttpClient(
          MockEngine { request ->
            respond(fixture.getValue("${request.url.encodedPath.split('/')[3]}Response").toString())
          },
        )
      val metadata = mockk<RecordMetadata>()
      val quoteLock = Any()
      val pendingQuotes = mutableListOf<Pair<String, Callback>>()
      val sentQuotes = mutableListOf<String>()
      val failAaplQuote = AtomicBoolean(true)
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        val record = firstArg<ProducerRecord<String, String>>()
        val callback = secondArg<Callback>()
        if (record.topic() == config.topics.quotes) {
          val shouldFailAapl = failAaplQuote.get()
          val toComplete =
            synchronized(quoteLock) {
              sentQuotes += record.key()
              if (shouldFailAapl) {
                pendingQuotes += record.key() to callback
                // Complete both callbacks only after both symbols have been enqueued into Kafka.
                if (pendingQuotes.size == 2) {
                  pendingQuotes.toList().also { pendingQuotes.clear() }
                } else {
                  emptyList()
                }
              } else {
                listOf(record.key() to callback)
              }
            }
          for ((symbol, cb) in toComplete) {
            if (shouldFailAapl && symbol == "AAPL") {
              cb.onCompletion(null, RuntimeException("transient broker error"))
            } else {
              cb.onCompletion(metadata, null)
            }
          }
        } else {
          callback.onCompletion(metadata, null)
        }
        CompletableFuture.completedFuture(metadata)
      }
      val app = ForwarderApp(config, nowMs = { observedAt }, httpClient = client)
      try {
        withTimeout(15_000) {
          app.pollLatestMarketData(producer)
          assertEquals(listOf("AAPL", "AMD"), synchronized(quoteLock) { sentQuotes.toList() })
          val afterPartialFailure = requireNotNull(app.readinessInfo().latestRestObservations)
          assertEquals(listOf("AAPL"), afterPartialFailure.unavailableSymbols["quotes"])
          assertTrue(afterPartialFailure.errors.containsKey("quotes"))
          assertEquals(emptyList(), afterPartialFailure.unavailableSymbols["trades"])

          failAaplQuote.set(false)
          app.pollLatestMarketData(producer)
          // AMD was already broker-acknowledged on pass 1 and must not be re-emitted; only AAPL retries.
          assertEquals(listOf("AAPL", "AMD", "AAPL"), synchronized(quoteLock) { sentQuotes.toList() })
          val afterRetry = requireNotNull(app.readinessInfo().latestRestObservations)
          assertEquals(emptyList(), afterRetry.unavailableSymbols["quotes"])
          assertEquals(emptyMap(), afterRetry.errors)
        }
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `asymmetric latest quote and trade channels publish independently to native Kafka topics`() =
    runBlocking {
      val splitConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "SYMBOLS" to "AAPL,AMD,SPY",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to "AAPL,SPY",
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to "SPY",
            "ALPACA_LATEST_QUOTE_SYMBOLS" to "AMD",
            "ALPACA_LATEST_TRADE_SYMBOLS" to "AAPL,AMD",
          ),
        )
      val amdQuoteBody =
        """{"quotes":{"AMD":${fixture.getValue("quotesResponse").jsonObject.getValue("quotes").jsonObject.getValue("AMD")}}}"""
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            respond(if (channel == "quotes") amdQuoteBody else fixture.getValue("tradesResponse").toString())
          },
        )
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app = ForwarderApp(splitConfig, nowMs = { observedAt }, httpClient = client)
      try {
        app.pollLatestMarketData(producer(records))
        assertEquals(
          listOf(splitConfig.topics.quotes to "AMD", splitConfig.topics.trades to "AAPL", splitConfig.topics.trades to "AMD"),
          records.map { it.topic() to it.key() }.sortedWith(compareBy({ it.first }, { it.second })),
        )
        val coverage = requireNotNull(app.readinessInfo().latestRestObservations)
        assertEquals(listOf("AMD"), coverage.quoteSymbols)
        assertEquals(listOf("AAPL", "AMD"), coverage.tradeSymbols)
        assertEquals(emptyList(), coverage.unavailableSymbols["quotes"])
        assertEquals(emptyList(), coverage.unavailableSymbols["trades"])
      } finally {
        app.stop()
        client.close()
      }
    }

  @Test
  fun `decoupled latest loops keep publishing valid quotes while trades stalls and meter crossed quote drops`() =
    runBlocking {
      val fastConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "SYMBOLS" to "AAPL,AMD,SPY",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to "SPY",
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to "SPY",
            "ALPACA_LATEST_SYMBOLS" to "AAPL,AMD",
            "ALPACA_LATEST_POLL_INTERVAL_MS" to "1000",
          ),
        )
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      val crossedAapl = JsonObject(quotes.getValue("AAPL").jsonObject + ("bp" to JsonPrimitive(999)))
      val clockMs = AtomicLong(observedAt)
      val quoteCalls = AtomicInteger(0)
      val tradesEntered = CompletableDeferred<Unit>()
      val releaseTrades = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine { request ->
            val path = request.url.encodedPath
            when {
              path.endsWith("/quotes/latest") -> {
                val n = quoteCalls.incrementAndGet()
                val ts = Instant.ofEpochMilli(clockMs.addAndGet(1_000L)).toString()
                val validAmd =
                  JsonObject(
                    quotes.getValue("AMD").jsonObject +
                      ("t" to JsonPrimitive(ts)) +
                      ("bp" to JsonPrimitive(130.0 + n)) +
                      ("ap" to JsonPrimitive(131.0 + n)),
                  )
                val crossed = JsonObject(crossedAapl + ("t" to JsonPrimitive(ts)))
                respond(JsonObject(mapOf("quotes" to JsonObject(mapOf("AAPL" to crossed, "AMD" to validAmd)))).toString())
              }
              path.endsWith("/trades/latest") -> {
                tradesEntered.complete(Unit)
                releaseTrades.await()
                respond(fixture.getValue("tradesResponse").toString())
              }
              else -> error("no websocket connection")
            }
          },
        )
      val beforeDrops =
        Metrics.registry
          .find("torghut_ws_market_data_drops_total")
          .tag("channel", "quotes")
          .tag("reason", "latest_rest_crossed_quote")
          .counter()
          ?.count() ?: 0.0
      val records = ConcurrentLinkedQueue<ProducerRecord<String, String>>()
      val app =
        ForwarderApp(
          fastConfig,
          producerFactory = { producer(records) },
          nowMs = { clockMs.get() },
          httpClient = client,
        )
      val job = app.start()
      try {
        withTimeout(10_000) {
          tradesEntered.await()
          while (records.count { it.topic() == fastConfig.topics.quotes && it.key() == "AMD" } < 2) {
            delay(50)
          }
        }
        assertTrue(records.none { it.topic() == fastConfig.topics.quotes && it.key() == "AAPL" })
        val afterDrops =
          Metrics.registry
            .find("torghut_ws_market_data_drops_total")
            .tag("channel", "quotes")
            .tag("reason", "latest_rest_crossed_quote")
            .counter()
            ?.count() ?: 0.0
        assertTrue(afterDrops >= beforeDrops + 2.0, "expected crossed quote drop counter to increment")
      } finally {
        releaseTrades.complete(Unit)
        app.stop()
        withTimeout(5_000) { job.join() }
        client.close()
      }
    }
}
