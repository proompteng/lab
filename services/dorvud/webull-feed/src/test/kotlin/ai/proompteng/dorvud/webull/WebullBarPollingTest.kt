package ai.proompteng.dorvud.webull

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WebullBarPollingTest {
  @Test
  fun `priority polling excludes unlisted and repeated symbols and keeps provider batch bounds`() =
    runBlocking {
      val catalog = (1..45).map { "S$it" }
      val captured = mutableListOf<List<String>>()
      val completed = CompletableDeferred<Unit>()
      val polling =
        launch {
          pollWebullBars(
            catalog,
            catalog + "UNLISTED" + catalog.first(),
            collect = { batch, _ ->
              captured += batch
              batch.toSet()
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { completed.complete(Unit) },
            pause = { awaitCancellation() },
            clock = { Instant.parse("2026-11-05T14:30:01.000Z") },
          )
        }
      try {
        withTimeout(1_000) { completed.await() }
        assertEquals(listOf(20, 20, 5), captured.map { it.size })
        assertEquals(catalog, captured.flatten())
      } finally {
        polling.cancelAndJoin()
      }
    }

  @Test
  fun `an empty priority set still polls the complete catalog without empty requests`() =
    runBlocking {
      val catalog = (1..41).map { "S$it" }
      val captured = mutableListOf<List<String>>()
      val completed = CompletableDeferred<Unit>()
      val polling =
        launch {
          pollWebullBars(
            catalog,
            emptyList(),
            collect = { batch, _ ->
              captured += batch
              batch.toSet()
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { completed.complete(Unit) },
            pause = { awaitCancellation() },
            clock = { Instant.parse("2026-11-05T14:30:01.000Z") },
          )
        }
      try {
        withTimeout(1_000) { completed.await() }
        assertEquals(listOf(20, 20, 1), captured.map { it.size })
        assertEquals(catalog, captured.flatten())
      } finally {
        polling.cancelAndJoin()
      }
    }

  @Test
  fun `priority polling aligns to minute close plus one second and skips redundant polls once observed`() =
    runBlocking {
      val priority = listOf("AAPL", "SPY")
      val catalog = (priority + (1..2_000).map { "S$it" }).sorted()
      val requests = Channel<Pair<List<String>, Instant>>(Channel.UNLIMITED)
      val pauses = Channel<Long>(Channel.UNLIMITED)
      val releasePause = Channel<Unit>()
      val backgroundBlocked = CompletableDeferred<Unit>()
      val releaseBackground = CompletableDeferred<Unit>()
      val backgroundSymbols = CompletableDeferred<List<String>>()
      var now = Instant.parse("2026-11-05T14:30:00.200Z")
      val polling =
        launch {
          pollWebullBars(
            catalog,
            priority,
            collect = { batch, cutoff ->
              requests.send(batch to cutoff)
              if (batch != priority) {
                backgroundBlocked.complete(Unit)
                releaseBackground.await()
              }
              batch.toSet()
            },
            sweepStarted = { _, symbols -> backgroundSymbols.complete(symbols) },
            sweepCompleted = { error("The blocked catalog cannot complete") },
            pause = { millis ->
              pauses.send(millis)
              releasePause.receive()
              now = now.plusMillis(millis)
            },
            clock = { now },
          )
        }
      try {
        // Starts at 14:30:00.200Z -> waits 800ms until 14:30:01.000Z.
        assertEquals(800L, withTimeout(1_000) { pauses.receive() })
        withTimeout(1_000) { backgroundBlocked.await() }
        val background = withTimeout(1_000) { requests.receive() }
        assertTrue(background.first.none { it in priority })
        assertEquals(catalog.filter { it !in priority }, withTimeout(1_000) { backgroundSymbols.await() })

        releasePause.send(Unit)
        val first = withTimeout(1_000) { requests.receive() }
        assertEquals(priority, first.first)
        assertEquals(Instant.parse("2026-11-05T14:30:00Z"), first.second)

        // All priority symbols returned the just-closed bar -> sleeps 60s directly to 14:31:01.000Z.
        assertEquals(60_000L, withTimeout(1_000) { pauses.receive() })
        releasePause.send(Unit)
        val nextMinute = withTimeout(1_000) { requests.receive() }
        assertEquals(priority, nextMinute.first)
        assertEquals(Instant.parse("2026-11-05T14:31:00Z"), nextMinute.second)
        assertFalse(releaseBackground.isCompleted)
      } finally {
        polling.cancelAndJoin()
        requests.close()
        pauses.close()
        releasePause.close()
      }
      assertTrue(polling.children.none())
    }

  @Test
  fun `priority polling retries strictly missing symbols with bounded attempts before sleeping to next minute`() =
    runBlocking {
      val priority = listOf("AAPL", "SPY", "NVDA")
      val attempts = mutableListOf<Pair<List<String>, Instant>>()
      val pauses = mutableListOf<Long>()
      val reachedNextMinute = CompletableDeferred<Unit>()
      var now = Instant.parse("2026-11-05T14:30:01.000Z")
      val polling =
        launch {
          pollWebullBars(
            priority,
            priority,
            collect = { batch, cutoff ->
              attempts += batch to cutoff
              if (cutoff == Instant.parse("2026-11-05T14:31:00Z")) {
                reachedNextMinute.complete(Unit)
                awaitCancellation()
              }
              when (attempts.size) {
                1 -> setOf("AAPL")
                2 -> setOf("SPY")
                else -> emptySet()
              }
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { awaitCancellation() },
            pause = { millis ->
              pauses += millis
              now = now.plusMillis(millis)
            },
            clock = { now },
          )
        }
      try {
        withTimeout(1_000) { reachedNextMinute.await() }
        // Attempt 1 (:01.0s): all 3 -> AAPL observed
        // Retry 1 (:02.5s): only [SPY, NVDA] -> SPY observed
        // Retry 2 (:05.0s): only [NVDA] -> still missing
        // Retry 3 (:08.0s): only [NVDA] -> still missing -> bounded retries stop, sleeps 53s to 14:31:01.0s
        assertEquals(
          listOf(
            listOf("AAPL", "SPY", "NVDA") to Instant.parse("2026-11-05T14:30:00Z"),
            listOf("SPY", "NVDA") to Instant.parse("2026-11-05T14:30:00Z"),
            listOf("NVDA") to Instant.parse("2026-11-05T14:30:00Z"),
            listOf("NVDA") to Instant.parse("2026-11-05T14:30:00Z"),
            listOf("AAPL", "SPY", "NVDA") to Instant.parse("2026-11-05T14:31:00Z"),
          ),
          attempts,
        )
        assertEquals(listOf(1_500L, 2_500L, 3_000L, 53_000L), pauses)
      } finally {
        polling.cancelAndJoin()
      }
    }

  @Test
  fun `catalog recovery gaps name background symbols without affecting independently polled priorities`() {
    val previous = Instant.parse("2026-11-05T13:00:00Z")
    val started = previous.plus(6, ChronoUnit.MINUTES)
    val background = listOf("AMD", "NVDA")
    val gap = requireNotNull(webullCatalogSweepGap(previous, started, "catalog", background))
    assertEquals(background, gap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
    assertEquals("2026-11-05T13:00:00Z", gap["from"]?.jsonPrimitive?.content)
    assertEquals("2026-11-05T13:01:00Z", gap["to"]?.jsonPrimitive?.content)
    assertEquals("catalog_sweep", gap["scope"]?.jsonPrimitive?.content)
    assertNull(webullCatalogSweepGap(null, started, "catalog", background))
    assertNull(webullCatalogSweepGap(previous, previous.plus(5, ChronoUnit.MINUTES), "catalog", background))
    assertNull(webullCatalogSweepGap(previous, started, "catalog", emptyList()))
  }

  @Test
  fun `priority polling rolls over cleanly when minute advances between batches`() =
    runBlocking {
      val priority = (1..22).map { "S$it" }
      val times =
        ArrayDeque(
          listOf(
            Instant.parse("2026-11-05T14:30:59.800Z"),
            Instant.parse("2026-11-05T14:30:59.820Z"),
            Instant.parse("2026-11-05T14:30:59.840Z"),
            Instant.parse("2026-11-05T14:30:59.860Z"),
            Instant.parse("2026-11-05T14:31:00.200Z"),
            Instant.parse("2026-11-05T14:31:00.200Z"),
            Instant.parse("2026-11-05T14:31:01.000Z"),
            Instant.parse("2026-11-05T14:31:01.050Z"),
            Instant.parse("2026-11-05T14:31:01.100Z"),
          ),
        )
      val collected = mutableListOf<Pair<Int, Instant>>()
      val pauses = mutableListOf<Long>()
      val restarted = CompletableDeferred<Unit>()
      val polling =
        launch {
          pollWebullBars(
            priority,
            priority,
            collect = { batch, cutoff ->
              collected += batch.size to cutoff
              if (collected.size == 2) {
                restarted.complete(Unit)
                awaitCancellation()
              }
              batch.toSet()
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { awaitCancellation() },
            pause = { millis -> pauses += millis },
            clock = { times.removeFirstOrNull() ?: Instant.parse("2026-11-05T14:31:01.100Z") },
          )
        }
      try {
        withTimeout(1_000) { restarted.await() }
        assertEquals(
          listOf(
            20 to Instant.parse("2026-11-05T14:30:00Z"),
            20 to Instant.parse("2026-11-05T14:31:00Z"),
          ),
          collected,
        )
        assertEquals(listOf(800L), pauses)
      } finally {
        polling.cancelAndJoin()
      }
    }

  @Test
  fun `observedClosedBarSymbols selects only validated symbols carrying the just-closed minute bar`() {
    val cutoff = Instant.parse("2026-11-05T14:32:00Z")
    val requested = listOf("AAPL", "SPY", "NVDA")
    val validResponse =
      Json
        .parseToJsonElement(
          """
          {
            "result": [
              {
                "symbol": "AAPL",
                "delay_minutes": "0",
                "result": [
                  {
                    "time": "2026-11-05T14:31:00.000+0000",
                    "trading_session": "RTH",
                    "open": "100",
                    "high": "101",
                    "low": "99",
                    "close": "100.5",
                    "volume": "1000"
                  }
                ]
              },
              {
                "symbol": "SPY",
                "delay_minutes": "0",
                "result": [
                  {
                    "time": "2026-11-05T14:30:00.000+0000",
                    "trading_session": "RTH",
                    "open": "500",
                    "high": "501",
                    "low": "499",
                    "close": "500.5",
                    "volume": "2000"
                  }
                ]
              },
              {"symbol": "NVDA", "delay_minutes": "0", "result": []}
            ]
          }
          """.trimIndent(),
        ).jsonObject
    assertEquals(setOf("AAPL"), observedClosedBarSymbols(requested, validResponse, cutoff))

    // Malformed OHLC (low > high) fails full batch validation and returns emptySet so retries still fire.
    val invalidOhlcResponse =
      Json
        .parseToJsonElement(
          """
          {
            "result": [
              {
                "symbol": "AAPL",
                "delay_minutes": "0",
                "result": [
                  {
                    "time": "2026-11-05T14:31:00.000+0000",
                    "trading_session": "RTH",
                    "open": "100",
                    "high": "98",
                    "low": "102",
                    "close": "100",
                    "volume": "1000"
                  }
                ]
              }
            ]
          }
          """.trimIndent(),
        ).jsonObject
    assertEquals(emptySet(), observedClosedBarSymbols(listOf("AAPL"), invalidOhlcResponse, cutoff))
  }

  @Test
  fun `priority polling retries when initial response fails OHLC validation and stops once corrected bar arrives`() =
    runBlocking {
      val priority = listOf("AAPL")
      val cutoff = Instant.parse("2026-11-05T14:32:00Z")
      val invalidResponse =
        Json
          .parseToJsonElement(
            """
            {
              "result": [
                {
                  "symbol": "AAPL",
                  "delay_minutes": "0",
                  "result": [
                    {
                      "time": "2026-11-05T14:31:00.000+0000",
                      "trading_session": "RTH",
                      "open": "100",
                      "high": "95",
                      "low": "105",
                      "close": "100",
                      "volume": "1000"
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
          ).jsonObject
      val validResponse =
        Json
          .parseToJsonElement(
            """
            {
              "result": [
                {
                  "symbol": "AAPL",
                  "delay_minutes": "0",
                  "result": [
                    {
                      "time": "2026-11-05T14:31:00.000+0000",
                      "trading_session": "RTH",
                      "open": "100",
                      "high": "101",
                      "low": "99",
                      "close": "100.5",
                      "volume": "1000"
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
          ).jsonObject
      val attempts = mutableListOf<Pair<List<String>, Instant>>()
      val pauses = mutableListOf<Long>()
      val reachedNextMinute = CompletableDeferred<Unit>()
      var now = Instant.parse("2026-11-05T14:32:01.000Z")
      val polling =
        launch {
          pollWebullBars(
            priority,
            priority,
            collect = { batch, pollCutoff ->
              attempts += batch to pollCutoff
              if (pollCutoff > cutoff) {
                reachedNextMinute.complete(Unit)
                awaitCancellation()
              }
              val response = if (attempts.size == 1) invalidResponse else validResponse
              observedClosedBarSymbols(batch, response, pollCutoff)
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { awaitCancellation() },
            pause = { millis ->
              pauses += millis
              now = now.plusMillis(millis)
            },
            clock = { now },
          )
        }
      try {
        withTimeout(1_000) { reachedNextMinute.await() }
        // Attempt 1 (:01.0s) returned invalid OHLC -> AAPL stayed missing -> Retry 1 (:02.5s) succeeded -> slept 58.5s.
        assertEquals(
          listOf(
            listOf("AAPL") to cutoff,
            listOf("AAPL") to cutoff,
            listOf("AAPL") to cutoff.plus(1, ChronoUnit.MINUTES),
          ),
          attempts,
        )
        assertEquals(listOf(1_500L, 58_500L), pauses)
      } finally {
        polling.cancelAndJoin()
      }
    }

  @Test
  fun `mqtt reconnect backoff scales 1s to 10s with bounded jitter and catalog reload stays strictly off-hours`() {
    assertEquals(1_000L, webullMqttReconnectDelayMs(0, 0.0))
    assertEquals(1_250L, webullMqttReconnectDelayMs(0, 1.0))
    assertEquals(2_000L, webullMqttReconnectDelayMs(1, 0.0))
    assertEquals(5_000L, webullMqttReconnectDelayMs(2, 0.0))
    assertEquals(10_000L, webullMqttReconnectDelayMs(3, 0.0))
    assertEquals(12_500L, webullMqttReconnectDelayMs(9, 1.0))

    // 11:00 EST (RTH) schedules next reload at 04:30 EST the following day.
    val midRth = Instant.parse("2026-11-05T16:00:00Z")
    assertTrue(isWebullRegularTradingHours(midRth))
    assertEquals(Instant.parse("2026-11-06T09:30:00Z"), nextWebullCatalogReloadAt(midRth))
    assertFalse(isWebullRegularTradingHours(nextWebullCatalogReloadAt(midRth)))

    // 04:00 EST (before 04:30) schedules today at 04:30 EST (30 minutes away).
    val earlyMorning = Instant.parse("2026-11-05T09:00:00Z")
    assertFalse(isWebullRegularTradingHours(earlyMorning))
    assertEquals(30 * 60_000L, nextWebullCatalogReloadDelayMillis(earlyMorning))

    // Exact 04:30 EST schedules tomorrow at 04:30 EST.
    val atReload = Instant.parse("2026-11-05T09:30:00Z")
    assertEquals(24 * 60 * 60_000L, nextWebullCatalogReloadDelayMillis(atReload))

    // EDT (summer): 04:30 EDT is 08:30Z, outside RTH (13:30Z..20:00Z).
    val summerRth = Instant.parse("2026-07-08T15:00:00Z")
    assertTrue(isWebullRegularTradingHours(summerRth))
    assertEquals(Instant.parse("2026-07-09T08:30:00Z"), nextWebullCatalogReloadAt(summerRth))

    // Weekend at 11:00 ET is not RTH.
    assertFalse(isWebullRegularTradingHours(Instant.parse("2026-11-07T16:00:00Z")))
  }

  @Test
  fun `split INVALID_SYMBOL batch scopes failure gap only to failed subrequest and retries unresolved symbols`() =
    runBlocking {
      val cutoff = Instant.parse("2026-11-05T14:32:00Z")
      val priority = listOf("AAPL", "BAD", "NVDA", "SPY")
      val invalidBarSymbols = mutableSetOf<String>()
      val emittedGaps = mutableListOf<JsonObject>()
      val fetchAttempts = mutableListOf<Pair<List<String>, Instant>>()
      val pauses = mutableListOf<Long>()
      val reachedNextMinute = CompletableDeferred<Unit>()
      var now = Instant.parse("2026-11-05T14:32:01.000Z")
      var rightHalfFailedOnce = false

      fun validBarResponse(symbols: List<String>): JsonObject {
        val groups =
          symbols.joinToString(",") { symbol ->
            """{"symbol":"$symbol","delay_minutes":"0","result":[{"time":"2026-11-05T14:31:00.000+0000",""" +
              """"trading_session":"RTH","open":"100","high":"101","low":"99","close":"100.5","volume":"1000"}]}"""
          }
        return Json.parseToJsonElement("""{"result":[$groups]}""").jsonObject
      }

      val polling =
        launch {
          pollWebullBars(
            priority,
            priority,
            collect = { candidates, pollCutoff ->
              if (pollCutoff > cutoff) {
                reachedNextMinute.complete(Unit)
                awaitCancellation()
              }
              collectWebullBarBatchWithGap(
                candidates = candidates,
                cutoff = pollCutoff,
                invalidBarSymbols = invalidBarSymbols,
                onRequested = { fetchAttempts += it to pollCutoff },
                fetchBars = { subBatch, _ ->
                  when {
                    "BAD" in subBatch -> throw WebullApiFailure(400, "INVALID_SYMBOL", null)
                    subBatch == listOf("NVDA", "SPY") && !rightHalfFailedOnce -> {
                      rightHalfFailedOnce = true
                      throw IOException("transient disconnect")
                    }
                    else -> validBarResponse(subBatch)
                  }
                },
                emitGap = { gap -> emittedGaps += gap },
              )
            },
            sweepStarted = { _, _ -> },
            sweepCompleted = { awaitCancellation() },
            pause = { millis ->
              pauses += millis
              now = now.plusMillis(millis)
            },
            clock = { now },
          )
        }
      try {
        withTimeout(1_000) { reachedNextMinute.await() }
        // Attempt 1 (:01.0s): [AAPL, BAD, NVDA, SPY] -> INVALID_SYMBOL -> split:
        //   left [AAPL, BAD] -> INVALID_SYMBOL -> [AAPL] succeeds, [BAD] marked invalid
        //   right [NVDA, SPY] -> throws IOException -> gap scoped ONLY to [NVDA, SPY] (AAPL stays valid!)
        // Retry 1 (:02.5s): polls ONLY [NVDA, SPY] -> succeeds -> sleeps 58.5s to next minute!
        assertEquals(setOf("BAD"), invalidBarSymbols)
        assertEquals(1, emittedGaps.size)
        assertEquals("bars", emittedGaps.single()["channel"]?.jsonPrimitive?.content)
        assertEquals(
          listOf("NVDA", "SPY"),
          emittedGaps.single()["symbols"]?.jsonArray?.map { it.jsonPrimitive.content },
        )
        assertEquals(
          listOf(
            listOf("AAPL", "BAD", "NVDA", "SPY"),
            listOf("AAPL", "BAD"),
            listOf("AAPL"),
            listOf("BAD"),
            listOf("NVDA", "SPY"),
            listOf("NVDA", "SPY"),
          ),
          fetchAttempts.map { it.first },
        )
        assertEquals(listOf(1_500L, 58_500L), pauses)
      } finally {
        polling.cancelAndJoin()
      }
    }
}
