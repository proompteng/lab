package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.SeqTracker
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.parameter
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class LatestMarketDataTest {
  @Test
  fun `REST minute bars require completion and retain their actual event start`() {
    val now = Instant.parse("2026-11-13T15:00:05Z")

    fun body(
      at: String,
      high: Int = 102,
    ) = """{"bars":{"AAPL":{"t":"$at","o":100,"h":$high,"l":99,"c":101,"v":1234,"n":34,"vw":100.5}}}"""
    val decoded = decodeLatestMarketData(body("2026-11-13T14:59:00Z"), LatestMarketDataChannel.Bars, setOf("AAPL"), now, 10_000).messages
    val bar = assertIs<AlpacaBar>(decoded.single())
    assertEquals("2026-11-13T14:59:00Z", bar.timestamp)
    assertEquals(1234.0, bar.volume)
    for (at in listOf("2026-11-13T15:00:00Z", "2026-11-13T14:58:00Z")) {
      assertTrue(decodeLatestMarketData(body(at), LatestMarketDataChannel.Bars, setOf("AAPL"), now, 10_000).messages.isEmpty())
    }
    for (invalid in listOf(body("2026-11-13T14:59:01Z"), body("2026-11-13T14:59:00Z", 98))) {
      assertFailsWith<IllegalArgumentException> {
        decodeLatestMarketData(
          invalid,
          LatestMarketDataChannel.Bars,
          setOf("AAPL"),
          now,
          10_000,
        )
      }
    }
  }

  @Test
  fun `REST bar acknowledgement follows publication and a blocked quote cannot delay a bar`() =
    runBlocking {
      val at = Instant.parse("2026-11-13T15:00:05Z")
      val barPublished = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            if (channel == "quotes") barPublished.await()
            respond(
              when (channel) {
                "bars" -> """{"bars":{"AAPL":{"t":"2026-11-13T14:59:00Z","o":100,"h":102,"l":99,"c":101,"v":1234}}}"""
                "quotes" -> """{"quotes":{}}"""
                else -> """{"trades":{}}"""
              },
            )
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            LatestMarketDataConfig(listOf("AAPL"), 2000, 10_000, listOf("AAPL")),
            config.alpacaBaseUrl,
            AlpacaRestClient(config, client),
          ) {
            at.toEpochMilli()
          }
        var attempts = 0
        val delivered = mutableListOf<Envelope<JsonElement>>()
        val publish: suspend (Envelope<JsonElement>) -> Unit = { envelope ->
          if (envelope.channel == "bars") {
            attempts++
            barPublished.complete(Unit)
            if (attempts == 1) error("publication failed")
          }
          delivered += envelope
        }
        poller.poll(SeqTracker()::next, publish)
        assertEquals(listOf("AAPL"), poller.coverage().unavailableSymbols["bars"])
        assertTrue(poller.coverage().errors.containsKey("bars"))
        poller.poll(SeqTracker()::next, publish)
        poller.poll(SeqTracker()::next, publish)
        assertEquals(2, attempts)
        assertEquals(1, delivered.count { it.channel == "bars" })
        assertEquals(emptyList(), poller.coverage().unavailableSymbols["bars"])
        assertEquals(emptyMap(), poller.coverage().errors)
      } finally {
        client.close()
      }
    }

  @Test
  fun `rate-limit headers preserve retry dates reset boundaries and unknown cooldowns`() {
    val now = Instant.parse("2026-09-11T14:00:00Z").toEpochMilli()
    assertEquals(null, alpacaRestResumeAtMs(200, headersOf("X-RateLimit-Remaining", "1"), now))
    assertEquals(now, alpacaRestResumeAtMs(429, headersOf("Retry-After", "0"), now))
    assertEquals(now + 3000, alpacaRestResumeAtMs(429, headersOf("Retry-After", "Fri, 11 Sep 2026 14:00:03 GMT"), now))
    assertEquals(now + 3000, alpacaRestResumeAtMs(503, headersOf("Retry-After", "3"), now))
    assertEquals(now + 60_000, alpacaRestResumeAtMs(429, headersOf("Retry-After", "invalid"), now))
    assertEquals(now + 60_000, alpacaRestResumeAtMs(429, headersOf("Retry-After", Long.MAX_VALUE.toString()), now))
    assertEquals(
      now + 5000,
      alpacaRestResumeAtMs(
        200,
        headersOf(
          "X-RateLimit-Remaining" to listOf("0"),
          "X-RateLimit-Reset" to listOf((now / 1000 + 4).toString()),
        ),
        now,
      ),
    )
  }

  private val fixture = Json.parseToJsonElement(File("../fixtures/alpaca-latest-v1.json").readText()).jsonObject
  private val observedAt = Instant.parse(fixture.getValue("observedAt").jsonPrimitive.content)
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
  private val json = Json { encodeDefaults = true }

  @Test
  fun `provider samples match the shared Bayn contract and only acknowledged values deduplicate`() =
    runBlocking {
      val client =
        HttpClient(
          MockEngine { request ->
            assertEquals("iex", request.url.parameters["feed"])
            assertEquals("AAPL,AMD", request.url.parameters["symbols"])
            assertEquals("key", request.headers["APCA-API-KEY-ID"])
            val channel = request.url.encodedPath.split('/')[3]
            respond(fixture.getValue("${channel}Response").toString())
          },
        )
      try {
        var observationMs = observedAt.toEpochMilli()
        val now = { observationMs }
        val poller =
          LatestMarketDataPoller(requireNotNull(config.latestMarketData), config.alpacaBaseUrl, AlpacaRestClient(config, client), now)
        val delivered = mutableListOf<Envelope<JsonElement>>()
        poller.poll(SeqTracker()::next) { delivered += it }
        val expected = requireNotNull(fixture["envelopes"] as? JsonArray)
        assertEquals(expected, JsonArray(delivered.map { json.encodeToJsonElement(Envelope.serializer(JsonElement.serializer()), it) }))
        poller.poll(SeqTracker()::next) { error("duplicate sample was published") }
        assertTrue(
          poller
            .coverage()
            .unavailableSymbols.values
            .all { it.isEmpty() },
        )
        observationMs += 10_001
        assertEquals(listOf("AAPL", "AMD"), poller.coverage().unavailableSymbols["quotes"])
      } finally {
        client.close()
      }
    }

  @Test
  fun `failed delivery retries and successful channels remain independent`() =
    runBlocking {
      val client =
        HttpClient(
          MockEngine { request ->
            respond(fixture.getValue("${request.url.encodedPath.split('/')[3]}Response").toString())
          },
        )
      try {
        var observationMs = observedAt.toEpochMilli()
        val now = { observationMs }
        val poller =
          LatestMarketDataPoller(requireNotNull(config.latestMarketData), config.alpacaBaseUrl, AlpacaRestClient(config, client), now)
        val attempts = mutableListOf<Pair<String, String>>()
        var failQuote = true
        val publish: suspend (Envelope<JsonElement>) -> Unit = { envelope ->
          attempts += envelope.channel to envelope.symbol
          if (envelope.channel == "quotes" && failQuote) error("Kafka failed")
        }
        poller.poll(SeqTracker()::next, publish)
        assertEquals(listOf("AAPL", "AMD"), poller.coverage().unavailableSymbols["quotes"])
        assertEquals(emptyList(), poller.coverage().unavailableSymbols["trades"])
        failQuote = false
        poller.poll(SeqTracker()::next, publish)
        poller.poll(SeqTracker()::next, publish)
        assertEquals(listOf("quotes" to "AAPL", "trades" to "AAPL", "trades" to "AMD", "quotes" to "AAPL", "quotes" to "AMD"), attempts)
      } finally {
        client.close()
      }
    }

  @Test
  fun `HTTP failures remain unavailable and cancellation interrupts an in-flight request`() =
    runBlocking {
      val fail = AtomicBoolean(true)
      val entered = CompletableDeferred<Unit>()
      val canceled = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine {
            if (fail.get()) {
              respond("unavailable", HttpStatusCode.ServiceUnavailable)
            } else {
              entered.complete(Unit)
              try {
                awaitCancellation()
              } finally {
                canceled.complete(Unit)
              }
            }
          },
        )
      try {
        var observationMs = observedAt.toEpochMilli()
        val now = { observationMs }
        val poller =
          LatestMarketDataPoller(requireNotNull(config.latestMarketData), config.alpacaBaseUrl, AlpacaRestClient(config, client), now)
        poller.poll(SeqTracker()::next) { error("must not publish") }
        assertEquals(setOf("quotes", "trades"), poller.coverage().errors.keys)
        assertTrue(poller.coverage().acknowledgedEventAtMs.isEmpty())
        fail.set(false)
        val job = async { poller.poll(SeqTracker()::next) { error("must not publish") } }
        withTimeout(10_000) {
          entered.await()
          job.cancelAndJoin()
          canceled.await()
        }
        assertTrue(job.isCancelled)
      } finally {
        client.close()
      }
    }

  @Test
  fun `missing stale future malformed and wrong-symbol values cannot create fresh observations`() {
    val body = fixture.getValue("quotesResponse").jsonObject
    val quote =
      body
        .getValue("quotes")
        .jsonObject
        .getValue("AAPL")
        .jsonObject

    fun response(
      value: JsonElement,
      symbol: String = "AAPL",
    ) = JsonObject(mapOf("quotes" to JsonObject(mapOf(symbol to value)))).toString()

    fun decode(value: String) = decodeLatestMarketData(value, LatestMarketDataChannel.Quotes, setOf("AAPL"), observedAt, 10_000).messages
    assertEquals(emptyList(), decode("""{"quotes":{}}"""))
    for (at in listOf(observedAt.minusSeconds(11), observedAt.plusNanos(1))) {
      assertEquals(emptyList(), decode(response(JsonObject(quote + ("t" to JsonPrimitive(at.toString()))))))
    }
    assertEquals(1, decode(response(JsonObject(quote + ("bs" to JsonPrimitive(0))))).size)
    // Structural response errors still fail fast.
    for (structuralInvalid in listOf(
      response(quote, "MSFT"),
      """{"quotes":null}""",
    )) {
      assertFailsWith<Exception> { decode(structuralInvalid) }
    }
    // Per-symbol malformed/crossed quotes cannot create fresh observations and record explicit drop reasons.
    for ((invalid, expectedReason) in listOf(
      response(JsonObject(quote + ("S" to JsonPrimitive("MSFT")))) to "symbol_mismatch",
      response(JsonObject(quote + ("T" to JsonPrimitive("t")))) to "channel_mismatch",
      response(JsonObject(quote + ("t" to JsonPrimitive("invalid")))) to "invalid_timestamp",
      response(JsonObject(quote + ("bp" to JsonPrimitive(0)))) to "zero_quote_price_with_size",
      response(JsonObject(quote + ("ap" to JsonPrimitive(0)))) to "zero_quote_price_with_size",
      response(JsonObject(quote + ("bs" to JsonPrimitive(-1)))) to "invalid_quote_values",
      response(JsonObject(quote - "t")) to "decode_error",
      response(JsonObject(quote + ("bp" to JsonPrimitive(999)))) to "crossed_quote",
      response(JsonPrimitive("invalid")) to "invalid_observation",
    )) {
      val result = decodeLatestMarketData(invalid, LatestMarketDataChannel.Quotes, setOf("AAPL"), observedAt, 10_000)
      assertEquals(emptyList(), result.messages, "expected empty messages for reason=$expectedReason")
      assertEquals(listOf(LatestSampleDrop("AAPL", expectedReason)), result.droppedSamples)
    }
  }

  @Test
  fun `single crossed or invalid quote skips only the bad symbol while emitting healthy peers and recording drops`() =
    runBlocking {
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      val crossedAapl = JsonObject(quotes.getValue("AAPL").jsonObject + ("bp" to JsonPrimitive(999)))
      val tsla = JsonObject(quotes.getValue("AMD").jsonObject + ("S" to JsonPrimitive("TSLA")))
      val cohr = JsonObject(quotes.getValue("AMD").jsonObject + ("S" to JsonPrimitive("COHR")))
      val diagnosticNvda = JsonObject(quotes.getValue("AMD").jsonObject + ("S" to JsonPrimitive("NVDA")))
      val batchBody =
        JsonObject(
          mapOf(
            "quotes" to
              JsonObject(
                mapOf(
                  "AAPL" to crossedAapl,
                  "AMD" to quotes.getValue("AMD"),
                  "TSLA" to tsla,
                  "COHR" to cohr,
                  "NVDA" to diagnosticNvda,
                ),
              ),
          ),
        ).toString()

      val decoded =
        decodeLatestMarketData(
          body = batchBody,
          channel = LatestMarketDataChannel.Quotes,
          symbols = setOf("AAPL", "AMD", "TSLA", "COHR"),
          observedAt = observedAt,
          maximumAgeMs = 10_000,
          checkSymbols = setOf("NVDA"),
        )
      assertEquals(
        listOf("AMD", "COHR", "TSLA"),
        decoded.messages
          .filterIsInstance<AlpacaQuote>()
          .map { it.symbol }
          .sorted(),
      )
      assertEquals(listOf(LatestSampleDrop("AAPL", "crossed_quote")), decoded.droppedSamples)
      assertEquals(setOf("NVDA"), decoded.quoteComparison?.times?.keys)

      val trades =
        fixture
          .getValue("tradesResponse")
          .jsonObject
          .getValue("trades")
          .jsonObject
      val badTradeBody =
        JsonObject(
          mapOf(
            "trades" to
              JsonObject(
                mapOf(
                  "AAPL" to JsonObject(trades.getValue("AAPL").jsonObject + ("p" to JsonPrimitive(-1))),
                  "AMD" to trades.getValue("AMD"),
                ),
              ),
          ),
        ).toString()
      val decodedTrades =
        decodeLatestMarketData(badTradeBody, LatestMarketDataChannel.Trades, setOf("AAPL", "AMD"), observedAt, 10_000)
      assertEquals(listOf("AMD"), decodedTrades.messages.filterIsInstance<AlpacaTrade>().map { it.symbol })
      assertEquals(listOf(LatestSampleDrop("AAPL", "invalid_trade_values")), decodedTrades.droppedSamples)

      val droppedCallbacks = mutableListOf<Triple<String, String, String>>()
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            respond(
              if (channel == "quotes") {
                JsonObject(mapOf("quotes" to JsonObject(quotes + ("AAPL" to crossedAapl)))).toString()
              } else {
                badTradeBody
              },
            )
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            config = requireNotNull(config.latestMarketData),
            baseUrl = config.alpacaBaseUrl,
            rest = AlpacaRestClient(config, client),
            nowMs = { observedAt.toEpochMilli() },
            onSampleDropped = { ch, sym, reason -> droppedCallbacks += Triple(ch, sym, reason) },
          )
        val delivered = mutableListOf<Envelope<JsonElement>>()
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(listOf("AMD"), delivered.filter { it.channel == "quotes" }.map { it.symbol })
        assertEquals(listOf("AMD"), delivered.filter { it.channel == "trades" }.map { it.symbol })
        assertEquals(listOf("AAPL"), poller.coverage().unavailableSymbols["quotes"])
        assertEquals(listOf("AAPL"), poller.coverage().unavailableSymbols["trades"])
        assertTrue(poller.coverage().errors.isEmpty())
        assertEquals(
          setOf(
            Triple("quotes", "AAPL", "crossed_quote"),
            Triple("trades", "AAPL", "invalid_trade_values"),
          ),
          droppedCallbacks.toSet(),
        )
      } finally {
        client.close()
      }
    }

  @Test
  fun `fresh withdrawn quote side stays observable without dropping healthy peers`() {
    val quotes =
      fixture
        .getValue("quotesResponse")
        .jsonObject
        .getValue("quotes")
        .jsonObject
    val withdrawnBid =
      JsonObject(
        quotes.getValue("AAPL").jsonObject +
          mapOf("bp" to JsonPrimitive(0), "bs" to JsonPrimitive(0), "t" to JsonPrimitive(observedAt.toString())),
      )
    val withdrawnAsk =
      JsonObject(
        quotes.getValue("AAPL").jsonObject +
          mapOf("ap" to JsonPrimitive(0), "as" to JsonPrimitive(0), "t" to JsonPrimitive(observedAt.toString())),
      )
    for (withdrawn in listOf(withdrawnBid, withdrawnAsk)) {
      val body = JsonObject(mapOf("quotes" to JsonObject(quotes + ("AAPL" to withdrawn)))).toString()
      val decoded = decodeLatestMarketData(body, LatestMarketDataChannel.Quotes, setOf("AAPL", "AMD"), observedAt, 10_000).messages
      assertEquals(listOf("AAPL", "AMD"), decoded.filterIsInstance<AlpacaQuote>().map { it.symbol })
    }
  }

  @Test
  fun `stale and future non-executable quotes cannot discard fresh peers`() {
    val quotes =
      fixture
        .getValue("quotesResponse")
        .jsonObject
        .getValue("quotes")
        .jsonObject
    for (at in listOf(observedAt.minusSeconds(11), observedAt.plusNanos(1))) {
      val expired =
        JsonObject(
          quotes.getValue("AAPL").jsonObject +
            mapOf("ap" to JsonPrimitive(0), "as" to JsonPrimitive(0), "t" to JsonPrimitive(at.toString())),
        )
      val body = JsonObject(mapOf("quotes" to JsonObject(quotes + ("AAPL" to expired)))).toString()
      val decoded = decodeLatestMarketData(body, LatestMarketDataChannel.Quotes, setOf("AAPL", "AMD"), observedAt, 10_000).messages
      assertEquals("AMD", assertIs<AlpacaQuote>(decoded.single()).symbol)
    }
  }

  @Test
  fun `stale closing quotes leave only their own symbols unavailable`() =
    runBlocking {
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      val closing =
        JsonObject(
          quotes.getValue("AAPL").jsonObject +
            mapOf("ap" to JsonPrimitive(0), "as" to JsonPrimitive(0), "t" to JsonPrimitive(observedAt.minusSeconds(11).toString())),
        )
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            respond(
              if (channel == "quotes") {
                JsonObject(mapOf("quotes" to JsonObject(quotes + ("AAPL" to closing)))).toString()
              } else {
                fixture.getValue("tradesResponse").toString()
              },
            )
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            requireNotNull(config.latestMarketData),
            config.alpacaBaseUrl,
            AlpacaRestClient(config, client),
          ) { observedAt.toEpochMilli() }
        val delivered = mutableListOf<Envelope<JsonElement>>()
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(listOf("AMD"), delivered.filter { it.channel == "quotes" }.map { it.symbol })
        assertEquals(listOf("AAPL"), poller.coverage().unavailableSymbols["quotes"])
        assertEquals(emptyList(), poller.coverage().unavailableSymbols["trades"])
        assertTrue(poller.coverage().errors.isEmpty())
      } finally {
        client.close()
      }
    }

  @Test
  fun `an HTTP deadline remains retryable without canceling its recovery caller`() =
    runBlocking {
      val canceled = CompletableDeferred<Unit>()
      val requests = AtomicInteger(0)
      val client =
        HttpClient(
          MockEngine {
            if (requests.incrementAndGet() == 1) {
              try {
                awaitCancellation()
              } finally {
                canceled.complete(Unit)
              }
            } else {
              respond("{}")
            }
          },
        )
      try {
        val rest = AlpacaRestClient(config, client)
        assertFailsWith<TimeoutException> { rest.get("https://data.alpaca.markets/v2/stocks/bars") {} }
        withTimeout(5_000) { canceled.await() }
        assertTrue(isActive)
        assertEquals("{}", rest.get("https://data.alpaca.markets/v2/stocks/bars") {})
        assertEquals(2, requests.get())
      } finally {
        client.close()
      }
    }

  @Test
  fun `latest requests and historical pages share pacing and provider backoff`() =
    runBlocking {
      var now = 10_000L
      val sleeps = mutableListOf<Long>()
      val requests = mutableListOf<Long>()
      val client =
        HttpClient(
          MockEngine {
            requests += now
            when (requests.size) {
              1 -> {
                now += 200L
                respond("{}")
              }
              2 -> {
                now += 150L
                respond("rate limited", HttpStatusCode.TooManyRequests, headersOf("Retry-After", "3"))
              }
              else -> respond("{}")
            }
          },
        )
      try {
        val rest =
          AlpacaRestClient(
            config,
            client,
            nowMs = { now },
            sleep = { ms ->
              sleeps += ms
              now += ms
            },
          )
        rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") { parameter("feed", "iex") }
        assertFailsWith<io.ktor.client.plugins.ClientRequestException> { rest.get("https://data.alpaca.markets/v2/stocks/bars") {} }
        rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {}
        assertEquals(3, requests.size)
        assertTrue(requests[1] - requests[0] >= 500, "provider request spacing was ${requests[1] - requests[0]} ms")
        assertTrue(requests[2] - requests[1] >= 3000, "provider backoff was ${requests[2] - requests[1]} ms")
        assertEquals(listOf(10_000L, 10_500L, 13_650L), requests)
        assertEquals(listOf(300L, 3_000L), sleeps)
      } finally {
        client.close()
      }
    }

  @Test
  fun `realtime and backfill lanes share global pacing and 3s provider backoff deterministically with slow HTTP`() =
    runBlocking {
      var now = 10_000L
      val sleeps = mutableListOf<Long>()
      val requests = mutableListOf<Long>()
      val client =
        HttpClient(
          MockEngine {
            requests += now
            when (requests.size) {
              1 -> {
                now += 200L
                respond("{}")
              }
              2 -> {
                now += 150L
                respond("rate limited", HttpStatusCode.TooManyRequests, headersOf("Retry-After", "3"))
              }
              else -> respond("{}")
            }
          },
        )
      try {
        val rest =
          AlpacaRestClient(
            config,
            client,
            nowMs = { now },
            sleep = { ms ->
              sleeps += ms
              now += ms
            },
          )
        rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest", priority = RestRequestPriority.REALTIME) {
          parameter("feed", "iex")
        }
        assertFailsWith<io.ktor.client.plugins.ClientRequestException> {
          rest.get("https://data.alpaca.markets/v2/stocks/bars", priority = RestRequestPriority.BACKFILL) {}
        }
        rest.get("https://data.alpaca.markets/v2/stocks/trades/latest", priority = RestRequestPriority.REALTIME) {}
        assertEquals(3, requests.size)
        assertTrue(requests[1] - requests[0] >= 320, "global request spacing was ${requests[1] - requests[0]} ms")
        assertTrue(requests[2] - requests[1] >= 3000, "provider backoff was ${requests[2] - requests[1]} ms")
        assertEquals(listOf(10_000L, 10_320L, 13_470L), requests)
        assertEquals(listOf(120L, 3_000L), sleeps)
      } finally {
        client.close()
      }
    }

  @Test
  fun `AlpacaRestClient uses dispatch pacing without post-completion penalty and preserves 429 and 5xx backoff`() =
    runBlocking {
      var now = 10_000L
      val sleeps = mutableListOf<Long>()
      val dispatchedAt = mutableListOf<Long>()
      var call = 0
      val client =
        HttpClient(
          MockEngine {
            call++
            dispatchedAt += now
            when (call) {
              // 300ms HTTP RTT: next dispatch must only wait the remaining 200ms, not another 500ms after completion.
              1 -> {
                now += 300L
                respond("""{"ok":1}""")
              }
              // 600ms HTTP RTT: dispatch window already elapsed during RTT, so next call must dispatch with zero wait.
              2 -> {
                now += 600L
                respond("""{"ok":2}""")
              }
              3 -> {
                now += 100L
                respond("rate limited", HttpStatusCode.TooManyRequests, headersOf("Retry-After", "4"))
              }
              4 -> {
                now += 100L
                respond("unavailable", HttpStatusCode.ServiceUnavailable)
              }
              else -> respond("""{"ok":5}""")
            }
          },
        )
      try {
        val rest =
          AlpacaRestClient(
            config,
            client,
            nowMs = { now },
            sleep = { ms ->
              sleeps += ms
              now += ms
            },
          )
        assertEquals("""{"ok":1}""", rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {})
        assertEquals("""{"ok":2}""", rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {})
        assertFailsWith<io.ktor.client.plugins.ClientRequestException> {
          rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {}
        }
        assertFailsWith<io.ktor.client.plugins.ServerResponseException> {
          rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {}
        }
        assertEquals("""{"ok":5}""", rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {})

        assertEquals(listOf(10_000L, 10_500L, 11_100L, 15_200L, 16_300L), dispatchedAt)
        assertEquals(listOf(200L, 4_000L, 1_000L), sleeps)
      } finally {
        client.close()
      }
    }

  @Test
  fun `decoupled channel polling delivers fresh quotes while trades endpoint is stalled`() =
    runBlocking {
      var now = observedAt.toEpochMilli()
      val tradesEntered = CompletableDeferred<Unit>()
      val releaseTrades = CompletableDeferred<Unit>()
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      var quotePoll = 0
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            if (channel == "trades") {
              tradesEntered.complete(Unit)
              releaseTrades.await()
              respond(fixture.getValue("tradesResponse").toString())
            } else {
              quotePoll++
              val ts = Instant.ofEpochMilli(now).toString()
              val updated =
                quotes.mapValues { (_, element) ->
                  JsonObject(
                    element.jsonObject +
                      ("t" to JsonPrimitive(ts)) +
                      ("bp" to JsonPrimitive(130.0 + quotePoll)) +
                      ("ap" to JsonPrimitive(131.0 + quotePoll)),
                  )
                }
              respond(JsonObject(mapOf("quotes" to JsonObject(updated))).toString())
            }
          },
        )
      try {
        val rest = AlpacaRestClient(config, client, nowMs = { now }, sleep = { ms -> now += ms })
        val poller = LatestMarketDataPoller(requireNotNull(config.latestMarketData), config.alpacaBaseUrl, rest, nowMs = { now })
        val sequence = SeqTracker()
        val deliveredQuotes = mutableListOf<Envelope<JsonElement>>()
        val deliveredTrades = mutableListOf<Envelope<JsonElement>>()

        val stalledTrades =
          launch {
            poller.pollChannelBatch(LatestMarketDataChannel.Trades, sequence::next) { envelopes, ack ->
              for (env in envelopes) {
                deliveredTrades += env
                ack(env)
              }
            }
          }
        withTimeout(5_000) { tradesEntered.await() }

        repeat(3) {
          now += 1_000L
          poller.pollChannelBatch(LatestMarketDataChannel.Quotes, sequence::next) { envelopes, ack ->
            for (env in envelopes) {
              deliveredQuotes += env
              ack(env)
            }
          }
        }
        assertTrue(stalledTrades.isActive, "trades poll should still be blocked")
        assertEquals(6, deliveredQuotes.size)
        assertEquals(emptyList(), poller.coverage().unavailableSymbols["quotes"])

        releaseTrades.complete(Unit)
        withTimeout(5_000) { stalledTrades.join() }
        assertEquals(2, deliveredTrades.size)
      } finally {
        releaseTrades.complete(Unit)
        client.close()
      }
    }

  @Test
  fun `fixed-rate poll delay subtracts pass elapsed time and clamps overruns and clock skew`() {
    assertEquals(1_250L, latestPollDelayMs(2_000L, startedAtMs = 10_000L, completedAtMs = 10_750L))
    assertEquals(0L, latestPollDelayMs(2_000L, startedAtMs = 10_000L, completedAtMs = 12_000L))
    assertEquals(0L, latestPollDelayMs(2_000L, startedAtMs = 10_000L, completedAtMs = 13_500L))
    assertEquals(2_000L, latestPollDelayMs(2_000L, startedAtMs = 10_000L, completedAtMs = 9_500L))
  }

  @Test
  fun `split quote and trade symbol lists poll independent endpoints and track coverage per channel`() =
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
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      val amdQuoteOnly = JsonObject(mapOf("quotes" to JsonObject(mapOf("AMD" to quotes.getValue("AMD"))))).toString()
      val requestedByChannel = mutableMapOf<String, String>()
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            requestedByChannel[channel] = requireNotNull(request.url.parameters["symbols"])
            respond(if (channel == "quotes") amdQuoteOnly else fixture.getValue("tradesResponse").toString())
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            requireNotNull(splitConfig.latestMarketData),
            splitConfig.alpacaBaseUrl,
            AlpacaRestClient(splitConfig, client),
          ) { observedAt.toEpochMilli() }
        val delivered = mutableListOf<Envelope<JsonElement>>()
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(mapOf("quotes" to "AMD", "trades" to "AAPL,AMD"), requestedByChannel)
        assertEquals(listOf("AMD"), delivered.filter { it.channel == "quotes" }.map { it.symbol })
        assertEquals(listOf("AAPL", "AMD"), delivered.filter { it.channel == "trades" }.map { it.symbol })
        val coverage = poller.coverage()
        assertEquals(listOf("AMD"), coverage.quoteSymbols)
        assertEquals(listOf("AAPL", "AMD"), coverage.tradeSymbols)
        assertEquals(emptyList(), coverage.unavailableSymbols["quotes"])
        assertEquals(emptyList(), coverage.unavailableSymbols["trades"])
        assertTrue(coverage.errors.isEmpty())
      } finally {
        client.close()
      }
    }

  @Test
  fun `single-channel latest config only polls the configured endpoint`() =
    runBlocking {
      val tradesOnlyConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "SYMBOLS" to "AAPL,AMD,SPY",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to "AAPL,AMD,SPY",
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to "SPY",
            "ALPACA_LATEST_TRADE_SYMBOLS" to "AAPL,AMD",
          ),
        )
      val requestedChannels = mutableListOf<String>()
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            requestedChannels += channel
            respond(fixture.getValue("${channel}Response").toString())
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            requireNotNull(tradesOnlyConfig.latestMarketData),
            tradesOnlyConfig.alpacaBaseUrl,
            AlpacaRestClient(tradesOnlyConfig, client),
          ) { observedAt.toEpochMilli() }
        val delivered = mutableListOf<Envelope<JsonElement>>()
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(listOf("trades"), requestedChannels)
        assertEquals(listOf("AAPL", "AMD"), delivered.map { it.symbol })
        val coverage = poller.coverage()
        assertEquals(emptyList(), coverage.quoteSymbols)
        assertEquals(listOf("AAPL", "AMD"), coverage.tradeSymbols)
        assertEquals(setOf("trades"), coverage.unavailableSymbols.keys)
        assertEquals(emptyList(), coverage.unavailableSymbols["trades"])
      } finally {
        client.close()
      }
    }

  @Test
  fun `postmarket silence requires the same IEX quotes and active streamed bars without republishing quotes`() =
    runBlocking {
      val close = Instant.parse("2026-12-28T21:00:03.584808Z")
      val first = Instant.parse("2026-12-28T21:00:00.012057Z")
      var now = close.toEpochMilli()
      val tracker =
        MarketDataChannelFreshnessTracker(
          listOf("quotes", "bars"),
          180_000,
          0,
          { now },
          AlpacaMarketType.EQUITY,
          equityFeed = EquityFeed.Iex,
        )
      tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "NVDA"), "bars" to listOf("QQQ")))
      for ((symbol, timestamp) in mapOf("AAPL" to first, "NVDA" to close)) {
        tracker.recordProviderEvent("quotes", symbol)
        tracker.recordKafkaSuccess("quotes", symbol, tracker.recordSerializedEvent("quotes", symbol), timestamp)
      }
      now += 181_000
      tracker.recordProviderEvent("bars", "QQQ")
      tracker.recordKafkaSuccess("bars", "QQQ", tracker.recordSerializedEvent("bars", "QQQ"))
      assertFalse(tracker.ready())
      val requested = mutableListOf<String>()
      val sent = mutableListOf<String>()
      val sequence = SeqTracker()

      fun quote(at: Instant) = """{"t":"$at","ap":131,"as":100,"ax":"V","bp":130,"bs":100,"bx":"V","c":["R"],"z":"C"}"""

      var diagnostic = ""","AAPL":${quote(first)},"NVDA":${quote(close)}"""
      val client =
        HttpClient(
          MockEngine { request ->
            requested += requireNotNull(request.url.parameters["symbols"])
            respond("""{"quotes":{"QQQ":${quote(Instant.ofEpochMilli(now))}$diagnostic}}""")
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            LatestMarketDataConfig(listOf("QQQ"), 1_000, 10_000, tradeSymbols = emptyList()),
            config.alpacaBaseUrl,
            AlpacaRestClient(config, client) { now },
          ) { now }

        suspend fun poll() =
          poller.pollBatch(sequence::next, tracker) { envelopes, acknowledge ->
            for (envelope in envelopes) {
              sent += envelope.symbol
              acknowledge(envelope)
            }
          }

        poll()
        val status = tracker.snapshot().first { it.channel == "quotes" }
        assertTrue(status.ready, status.toString())
        assertEquals("market_data_channel_provider_quiet", status.reason)
        assertEquals(181_000L, status.lagMs)
        assertEquals(0, status.freshSymbolCount)
        assertEquals(listOf("QQQ,AAPL,NVDA"), requested)
        assertEquals(listOf("QQQ"), sent)
        assertEquals(setOf("QQQ"), poller.coverage().acknowledgedEventAtMs["quotes"]?.keys)
        now += 10_001
        assertFalse(tracker.ready())
        poll()
        assertTrue(tracker.ready())
        val both = diagnostic
        val incomplete = ""","AAPL":${quote(first)}"""
        val invalid =
          listOf(
            "",
            incomplete,
            """$incomplete,"NVDA":${quote(close.plusNanos(1))}""",
            """$incomplete,"NVDA":${quote(Instant.ofEpochMilli(now))}""",
            """$incomplete,"NVDA":{"t":"$close"}""",
          )
        for (other in invalid) {
          diagnostic = other
          now += 1_000
          poll()
          assertFalse(tracker.ready())
          assertEquals(requested.size, sent.size)
          assertTrue(sent.all { it == "QQQ" })
          diagnostic = both
          now += 1_000
          poll()
          assertTrue(tracker.ready())
        }
        now += 180_001
        poll()
        assertFalse(tracker.ready())
      } finally {
        client.close()
      }
    }

  @Test
  fun `premarket 1-of-7 IEX quotes verify quiet state on the existing batch without publishing diagnostic quotes`() =
    runBlocking {
      val subscribedAt = Instant.parse("2026-12-30T13:15:36Z")
      val nvdaQuoteAt = Instant.parse("2026-12-30T13:51:00Z")
      val preStart = subscribedAt.minusMillis(1)
      val symbols = listOf("AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA", "QQQ")
      val unacked = symbols - "NVDA"
      var now = subscribedAt.toEpochMilli()
      val tracker =
        MarketDataChannelFreshnessTracker(
          listOf("quotes", "bars"),
          180_000,
          120_000,
          { now },
          AlpacaMarketType.EQUITY,
          equityFeed = EquityFeed.Iex,
        )
      tracker.recordSubscriptionByChannel(mapOf("quotes" to symbols, "bars" to listOf("SPY")))
      now = nvdaQuoteAt.toEpochMilli()
      tracker.recordProviderEvent("quotes", "NVDA")
      tracker.recordKafkaSuccess("quotes", "NVDA", tracker.recordSerializedEvent("quotes", "NVDA"), nvdaQuoteAt)
      now = nvdaQuoteAt.toEpochMilli() + 749_571L
      tracker.recordProviderEvent("bars", "SPY")
      tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
      assertFalse(tracker.ready())

      fun quote(
        at: String,
        bid: Int = 130,
        ask: Int = 131,
        bidSize: Int = 100,
        extra: String = "",
      ) = """{"t":"$at","ap":$ask,"as":100,"ax":"V","bp":$bid,"bs":$bidSize,"bx":"V","c":["R"],"z":"C"$extra}"""

      fun diagnosticEntries(
        aapl: String? = quote(preStart.toString()),
        nvda: String? = quote(nvdaQuoteAt.toString()),
      ): String =
        buildList {
          if (aapl != null) add(""""AAPL":$aapl""")
          for (sym in listOf("AMZN", "GOOGL", "META", "MSFT", "QQQ")) {
            add(""""$sym":${quote(preStart.toString())}""")
          }
          if (nvda != null) add(""""NVDA":$nvda""")
        }.joinToString(",")

      val requested = mutableListOf<String>()
      val sent = mutableListOf<String>()
      val sequence = SeqTracker()
      var diagnostic = diagnosticEntries()
      var responseStatus = HttpStatusCode.OK
      val client =
        HttpClient(
          MockEngine { request ->
            requested += requireNotNull(request.url.parameters["symbols"])
            val body =
              if (responseStatus == HttpStatusCode.OK) {
                """{"quotes":{"TSLA":${quote(Instant.ofEpochMilli(now).toString())},$diagnostic}}"""
              } else {
                "unavailable"
              }
            respond(body, responseStatus)
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            LatestMarketDataConfig(listOf("TSLA"), 1_000, 10_000, tradeSymbols = emptyList()),
            config.alpacaBaseUrl,
            AlpacaRestClient(config, client) { now },
          ) { now }

        suspend fun poll() =
          poller.pollBatch(sequence::next, tracker) { envelopes, acknowledge ->
            for (envelope in envelopes) {
              sent += envelope.symbol
              acknowledge(envelope)
            }
          }

        poll()
        val status = tracker.snapshot().single { it.channel == "quotes" }
        assertTrue(status.ready, status.toString())
        assertEquals("market_data_channel_provider_quiet", status.reason)
        assertEquals(749_571L, status.lagMs)
        assertEquals(1, status.observedSymbolCount)
        assertEquals(0, status.freshSymbolCount)
        assertEquals(unacked, status.missingSymbols)
        assertEquals(listOf("TSLA," + symbols.joinToString(",")), requested)
        assertEquals(listOf("TSLA"), sent)
        assertEquals(setOf("TSLA"), poller.coverage().acknowledgedEventAtMs["quotes"]?.keys)

        val invalidDiagnostics =
          listOf(
            diagnosticEntries(aapl = null),
            diagnosticEntries(aapl = """{"t":"$preStart"}"""),
            diagnosticEntries(aapl = quote(preStart.toString(), extra = ""","S":"MSFT"""")),
            diagnosticEntries(aapl = quote(preStart.toString(), extra = ""","T":"t"""")),
            diagnosticEntries(aapl = quote(preStart.toString(), bid = -1)),
            diagnosticEntries(aapl = quote(preStart.toString(), bidSize = -1)),
            diagnosticEntries(aapl = quote("2026-12-30T08:15:35-05:00")),
            diagnosticEntries(aapl = quote(Instant.ofEpochMilli(now).plusNanos(1).toString())),
            diagnosticEntries(aapl = quote(subscribedAt.toString())),
            diagnosticEntries(aapl = quote(subscribedAt.plusNanos(1).toString())),
            diagnosticEntries(nvda = quote(nvdaQuoteAt.plusNanos(1).toString())),
            diagnosticEntries(nvda = quote(nvdaQuoteAt.minusNanos(1).toString())),
          )
        for (bad in invalidDiagnostics) {
          diagnostic = bad
          now += 1_000
          poll()
          assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready, "bad=$bad")
          assertTrue(sent.all { it == "TSLA" })
          diagnostic = diagnosticEntries()
          now += 1_000
          poll()
          assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)
        }

        responseStatus = HttpStatusCode.ServiceUnavailable
        now += 1_000
        poll()
        assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
        assertTrue(sent.all { it == "TSLA" })
      } finally {
        client.close()
      }
    }

  @Test
  fun `slow latest quote check expires from request start and cannot cross a reconnect`() =
    runBlocking {
      val t0 = Instant.parse("2026-12-30T13:15:36Z")
      val preStart = t0.minusMillis(1)
      var now = t0.toEpochMilli()
      val tracker =
        MarketDataChannelFreshnessTracker(
          listOf("quotes", "bars"),
          180_000,
          0,
          { now },
          AlpacaMarketType.EQUITY,
          equityFeed = EquityFeed.Iex,
        )
      tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL"), "bars" to listOf("SPY")))
      now = t0.toEpochMilli() + 200_000
      tracker.recordProviderEvent("bars", "SPY")
      tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))

      fun quote(at: Instant) = """{"t":"$at","ap":131,"as":100,"ax":"V","bp":130,"bs":100,"bx":"V","c":["R"],"z":"C"}"""

      val requestStartedAt = now
      val inFlightEntered = CompletableDeferred<Unit>()
      val releaseInFlight = CompletableDeferred<Unit>()
      val failedInFlightEntered = CompletableDeferred<Unit>()
      val releaseFailedInFlight = CompletableDeferred<Unit>()
      var staleQuoteAt = preStart
      var mode = "slow"
      val client =
        HttpClient(
          MockEngine {
            when (mode) {
              "slow" -> {
                now = requestStartedAt + 6_000
                respond("""{"quotes":{"TSLA":${quote(Instant.ofEpochMilli(now))},"AAPL":${quote(preStart)}}}""")
              }
              "suspend_ok" -> {
                inFlightEntered.complete(Unit)
                releaseInFlight.await()
                respond("""{"quotes":{"TSLA":${quote(Instant.ofEpochMilli(now))},"AAPL":${quote(staleQuoteAt)}}}""")
              }
              else -> {
                failedInFlightEntered.complete(Unit)
                releaseFailedInFlight.await()
                respond("unavailable", HttpStatusCode.ServiceUnavailable)
              }
            }
          },
        )
      try {
        val poller =
          LatestMarketDataPoller(
            LatestMarketDataConfig(listOf("TSLA"), 1_000, 10_000, tradeSymbols = emptyList()),
            config.alpacaBaseUrl,
            AlpacaRestClient(config, client) { now },
          ) { now }
        val sequence = SeqTracker()

        suspend fun poll() =
          poller.pollBatch(sequence::next, tracker) { envelopes, acknowledge ->
            envelopes.forEach(acknowledge)
          }

        poll()
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)
        // Expires at requestStartedAt + 10_000, not responseTime + 10_000 (requestStartedAt + 16_000).
        now = requestStartedAt + 10_000
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)
        now = requestStartedAt + 10_001
        assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)

        // Start an in-flight poll on epoch 1, disconnect and install a valid proof on epoch 2,
        // then let the epoch 1 poll complete with a quote timestamp invalid on epoch 2;
        // epoch 2's proof must stay untouched.
        mode = "suspend_ok"
        val inFlight = async { poll() }
        withTimeout(5_000) { inFlightEntered.await() }
        now += 1_000
        tracker.clearSubscription()
        now += 1_000
        val t1 = Instant.ofEpochMilli(now)
        staleQuoteAt = t1
        tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL"), "bars" to listOf("SPY")))
        tracker.recordProviderEvent("bars", "SPY")
        tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
        tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t1.minusMillis(1))))
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

        releaseInFlight.complete(Unit)
        withTimeout(5_000) { inFlight.await() }
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

        // Same race when the superseded poll fails with HTTP 503 (null comparison):
        // it must not clear the valid proof installed on the newer epoch.
        now += 1_000
        mode = "suspend_fail"
        val failedInFlight = async { poll() }
        withTimeout(5_000) { failedInFlightEntered.await() }
        now += 1_000
        tracker.clearSubscription()
        now += 1_000
        val t2 = Instant.ofEpochMilli(now)
        tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL"), "bars" to listOf("SPY")))
        tracker.recordProviderEvent("bars", "SPY")
        tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
        tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t2.minusMillis(1))))
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

        releaseFailedInFlight.complete(Unit)
        withTimeout(5_000) { failedInFlight.await() }
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)
      } finally {
        client.close()
      }
    }

  @Test
  fun `failure backoff progression caps at 15s`() {
    assertEquals(
      listOf(0L, 1_000L, 2_000L, 4_000L, 8_000L, 15_000L, 15_000L),
      (0..6).map { alpacaRestFailureBackoffMs(it) },
    )
  }

  @Test
  fun `consecutive transport failures back off, serialize concurrent probes, and reset on restore`() =
    runBlocking {
      var now = 10_000L
      val sleeps = mutableListOf<Long>()
      var attempt = 0
      val probeEntered = CompletableDeferred<Unit>()
      val releaseProbe = CompletableDeferred<Unit>()
      val client =
        HttpClient(
          MockEngine {
            attempt += 1
            when (attempt) {
              1 -> respond("unavailable", HttpStatusCode.ServiceUnavailable)
              2 -> throw IOException("reset")
              3 -> {
                probeEntered.complete(Unit)
                releaseProbe.await()
                respond("""{"ok":true}""")
              }
              4 -> respond("rate limited", HttpStatusCode.TooManyRequests, headersOf("Retry-After", "4"))
              else -> respond("""{"ok":true}""")
            }
          },
        )
      try {
        val rest =
          AlpacaRestClient(
            config,
            client,
            nowMs = { now },
            sleep = { ms ->
              sleeps += ms
              now += ms
            },
          )
        assertFailsWith<io.ktor.client.plugins.ServerResponseException> {
          rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {}
        }
        assertFailsWith<IOException> {
          rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {}
        }
        // First failure backs off 1s; second backs off 2s.
        assertEquals(listOf(1_000L), sleeps)
        sleeps.clear()

        // First probe wakes after 2s; while it stays in flight past the backoff window, a sibling must wait.
        val firstProbe =
          launch {
            assertEquals(
              """{"ok":true}""",
              rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {},
            )
          }
        withTimeout(5_000) { probeEntered.await() }
        val sibling =
          launch {
            assertFailsWith<io.ktor.client.plugins.ClientRequestException> {
              rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {}
            }
          }
        // Advance clock past the 2s failure backoff while the probe is still in flight.
        now += 4_000L
        delay(50)
        assertTrue(sibling.isActive)
        assertEquals(3, attempt)
        releaseProbe.complete(Unit)
        withTimeout(5_000) { firstProbe.join() }
        withTimeout(5_000) { sibling.join() }
        assertEquals(listOf(2_000L), sleeps)
        assertEquals(4, attempt)

        // Provider 429 Retry-After remains enforced after transport failure backoff resets.
        sleeps.clear()
        assertEquals("""{"ok":true}""", rest.get("https://data.alpaca.markets/v2/stocks/bars") {})
        assertEquals(listOf(4_000L), sleeps)
      } finally {
        client.close()
      }
    }

  @Test
  fun `caller canceled while waiting in failure backoff does not escalate backoff`() =
    runBlocking {
      var now = 10_000L
      val waiting = CompletableDeferred<Unit>()
      val sleeps = mutableListOf<Long>()
      var attempt = 0
      val client =
        HttpClient(
          MockEngine {
            attempt += 1
            if (attempt == 1) respond("unavailable", HttpStatusCode.ServiceUnavailable) else respond("""{"ok":true}""")
          },
        )
      try {
        val rest =
          AlpacaRestClient(
            config,
            client,
            nowMs = { now },
            sleep = { ms ->
              sleeps += ms
              waiting.complete(Unit)
              awaitCancellation()
            },
          )
        assertFailsWith<io.ktor.client.plugins.ServerResponseException> {
          rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {}
        }
        val canceled =
          withTimeoutOrNull(100) {
            rest.get("https://data.alpaca.markets/v2/stocks/trades/latest") {}
          }
        assertEquals(null, canceled)
        assertTrue(waiting.isCompleted)
        assertEquals(1, attempt)
        // Advance clock past the original 1s backoff only; if canceled waiter escalated it to 2s, this would hang.
        now += 1_000L
        assertEquals("""{"ok":true}""", rest.get("https://data.alpaca.markets/v2/stocks/quotes/latest") {})
        assertEquals(2, attempt)
      } finally {
        client.close()
      }
    }

  @Test
  fun `live supplemental websocket symbols skip duplicate REST polls and resume immediately on disconnect`() =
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
      val quotes =
        fixture
          .getValue("quotesResponse")
          .jsonObject
          .getValue("quotes")
          .jsonObject
      val amdQuoteOnly = JsonObject(mapOf("quotes" to JsonObject(mapOf("AMD" to quotes.getValue("AMD"))))).toString()
      val trades =
        fixture
          .getValue("tradesResponse")
          .jsonObject
          .getValue("trades")
          .jsonObject
      val requestedByChannel = mutableListOf<Pair<String, String>>()
      val liveWs =
        mutableMapOf<String, Map<String, Long>>(
          "quotes" to mapOf("AMD" to observedAt.toEpochMilli()),
          "trades" to mapOf("AAPL" to observedAt.toEpochMilli()),
        )
      val client =
        HttpClient(
          MockEngine { request ->
            val channel = request.url.encodedPath.split('/')[3]
            val symbols = requireNotNull(request.url.parameters["symbols"])
            requestedByChannel += channel to symbols
            if (channel == "quotes") {
              respond(amdQuoteOnly)
            } else {
              val body =
                JsonObject(
                  mapOf(
                    "trades" to
                      JsonObject(
                        symbols.split(",").associateWith { trades.getValue(it) },
                      ),
                  ),
                ).toString()
              respond(body)
            }
          },
        )
      try {
        var now = observedAt.toEpochMilli()
        val poller =
          LatestMarketDataPoller(
            requireNotNull(splitConfig.latestMarketData),
            splitConfig.alpacaBaseUrl,
            AlpacaRestClient(splitConfig, client),
            nowMs = { now },
            liveWebsocketEventAtMsByChannel = { liveWs.toMap() },
          )
        val delivered = mutableListOf<Envelope<JsonElement>>()
        // Quotes channel is fully covered by a fresh Kafka-acked supplemental WS event so no HTTP request is issued;
        // trades polls only AMD.
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(listOf("trades" to "AMD"), requestedByChannel)
        assertEquals(listOf("AMD"), delivered.map { it.symbol })
        val coveredState = poller.coverage()
        assertEquals(emptyList(), coveredState.unavailableSymbols["quotes"])
        assertEquals(emptyList(), coveredState.unavailableSymbols["trades"])

        // When a supplemental WS delivery ages past maximumAgeMs (10s), unavailability and REST polling resume.
        now += 10_001
        assertEquals(listOf("AMD"), poller.coverage().unavailableSymbols["quotes"])
        assertEquals(listOf("AAPL", "AMD"), poller.coverage().unavailableSymbols["trades"])
        requestedByChannel.clear()
        poller.poll(SeqTracker()::next) { error("stale fixture sample must not publish") }
        assertEquals(
          listOf("quotes" to "AMD", "trades" to "AAPL,AMD"),
          requestedByChannel.sortedBy { it.first },
        )

        // Reset clock to fixture time and clear supplemental WS deliveries (e.g. silent/never-delivered or disconnect):
        // REST polling resumes immediately for AMD quote and AAPL trade.
        now = observedAt.toEpochMilli()
        liveWs.clear()
        requestedByChannel.clear()
        delivered.clear()
        poller.poll(SeqTracker()::next) { delivered += it }
        assertEquals(
          listOf("quotes" to "AMD", "trades" to "AAPL,AMD"),
          requestedByChannel.sortedBy { it.first },
        )
        assertEquals(
          listOf("quotes" to "AMD", "trades" to "AAPL"),
          delivered.map { it.channel to it.symbol }.sortedWith(compareBy({ it.first }, { it.second })),
        )
      } finally {
        client.close()
      }
    }
}
