package ai.proompteng.dorvud.ws

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class BarRecoveryTest {
  private val now = Instant.parse("2026-09-18T20:01:30Z")
  private val closing = bar("2026-09-18T19:59:00Z")
  private val acknowledged = BarRevision(now, 0, 1)

  private fun bar(
    timestamp: String,
    symbol: String = "SPY",
  ) = AlpacaBar(
    symbol = symbol,
    timestamp = timestamp,
    open = 100.0,
    high = 101.0,
    low = 99.0,
    close = 100.5,
    volume = 10.0,
  )

  private fun delivered(
    bar: AlpacaBar,
    revision: BarRevision = acknowledged,
  ) = DeliveredBar(BarIdentity(bar.symbol, Instant.parse(bar.timestamp)), BarMarketPayload.from(bar), revision)

  private fun BarRecovery.acknowledge(
    bar: AlpacaBar,
    revision: BarRevision = acknowledged,
  ) = recordDelivered(delivered(bar, revision))

  @Test
  fun `skips acknowledged websocket bars and never fills absent or unfinished minutes`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(120), batchPacingMs = 0L)
      recovery.recordDelivered(delivered(closing))
      val result =
        recovery.reconcile(now, setOf("SPY"), { listOf(closing, bar("2026-09-18T20:01:00Z")) }) {
          error("acknowledged or incomplete bar was republished")
        }
      assertEquals(1, result.observed)
      assertEquals(0, result.published)
      val empty = recovery.reconcile(now.plusSeconds(60), setOf("SPY"), { emptyList() }) { error("invented bar") }
      assertEquals(0, empty.observed)
      assertEquals(Instant.parse("2026-09-18T19:56:00Z"), empty.window.start)
    }

  @Test
  fun `rescans the complete lookback hourly and after a symbol change`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(120), batchPacingMs = 0L)
      recovery.reconcile(now, setOf("SPY"), { emptyList() }) { error("invented bar") }
      val later = now.plusSeconds(3600)
      val hourly = recovery.reconcile(later, setOf("SPY"), { listOf(closing) }) { recovery.acknowledge(it) }
      assertEquals(Instant.parse("2026-09-13T21:01:00Z"), hourly.window.start)
      assertEquals(1, hourly.published)
      val newSymbol =
        recovery.reconcile(later.plusSeconds(60), setOf("SPY", "AMZN"), { listOf(closing, closing.copy(symbol = "AMZN")) }) {
          recovery.acknowledge(it)
        }
      assertEquals(Instant.parse("2026-09-13T21:02:00Z"), newSymbol.window.start)
      assertEquals(1, newSymbol.published)
    }

  @Test
  fun `keeps failed publications retryable and preserves successful acknowledgements`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      val first = CompletableDeferred<Unit>()
      val failedBar = closing.copy(symbol = "AMZN")
      assertFailsWith<IllegalStateException> {
        recovery.reconcile(now, setOf("SPY", "AMZN"), { listOf(closing, failedBar) }) { bar ->
          if (bar.symbol == "SPY") {
            recovery.acknowledge(bar)
            first.complete(Unit)
          } else {
            first.await()
            error("broker acknowledgement failed")
          }
        }
      }
      val sent = mutableListOf<String>()
      val retry =
        recovery.reconcile(now.plusSeconds(60), setOf("SPY", "AMZN"), { listOf(closing, failedBar) }) {
          sent += it.symbol
          recovery.acknowledge(it)
        }
      assertEquals(listOf("AMZN"), sent)
      assertEquals(1, retry.published)
      assertEquals(Instant.parse("2026-09-18T08:02:00Z"), retry.window.start)
    }

  @Test
  fun `does not advance the completed scan when fetch or cancellation fails`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      recovery.reconcile(now, setOf("SPY"), { emptyList() }) { error("invented bar") }
      assertFailsWith<IllegalStateException> {
        recovery.reconcile(now.plusSeconds(600), setOf("SPY"), { error("provider failed") }) { error("invented bar") }
      }
      assertFailsWith<CancellationException> {
        recovery.reconcile(now.plusSeconds(660), setOf("SPY"), { listOf(closing) }) { throw CancellationException("stopped") }
      }
      val retry = recovery.reconcile(now.plusSeconds(720), setOf("SPY"), { listOf(closing) }) { recovery.acknowledge(it) }
      assertEquals(Instant.parse("2026-09-18T19:56:00Z"), retry.window.start)
      assertEquals(1, retry.published)
    }

  @Test
  fun `waits for acknowledgement before completing or allowing another scan`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      val publishing = CompletableDeferred<Unit>()
      val delivery = CompletableDeferred<Unit>()
      val first =
        async {
          recovery.reconcile(now, setOf("SPY"), { listOf(closing) }) {
            publishing.complete(Unit)
            delivery.await()
          }
        }
      publishing.await()
      assertFalse(first.isCompleted)
      val second = async { recovery.reconcile(now.plusSeconds(60), setOf("SPY"), { listOf(closing) }) { error("duplicate") } }
      recovery.acknowledge(closing)
      delivery.complete(Unit)
      assertEquals(1, first.await().published)
      assertEquals(0, second.await().published)
    }

  @Test
  fun `rejects duplicate unaligned and foreign input before publishing`() =
    runBlocking {
      for (bars in listOf(listOf(closing, closing), listOf(bar("2026-09-18T19:59:01Z")), listOf(closing.copy(symbol = "AMZN")))) {
        val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
        assertFailsWith<IllegalArgumentException> {
          recovery.reconcile(now, setOf("SPY"), { bars }) { error("invalid bar reached Kafka") }
        }
        assertEquals(1, recovery.reconcile(now, setOf("SPY"), { listOf(closing) }) { recovery.acknowledge(it) }.published)
      }
    }

  @Test
  fun `seeded startup skips payload-identical bars while publishing corrections and holes`() =
    runBlocking {
      val unchanged = bar("2026-09-18T19:58:00Z").copy(vwap = 100.2, tradeCount = 2)
      val correctedBefore = closing.copy(vwap = 100.2, tradeCount = 2)
      val correctedAfter = correctedBefore.copy(close = 100.75, volume = 12.0, vwap = 100.3, tradeCount = 3)
      val hole = bar("2026-09-18T19:57:00Z").copy(vwap = 100.1, tradeCount = 1)
      var seedCalls = 0
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      val sent = mutableListOf<AlpacaBar>()
      val first =
        recovery.reconcile(
          now = now,
          symbols = setOf("SPY"),
          seed = { _, _ ->
            seedCalls += 1
            listOf(
              delivered(unchanged, BarRevision(Instant.parse("2026-09-18T19:59:01Z"), 0, 10L)),
              delivered(correctedBefore, BarRevision(Instant.parse("2026-09-18T20:00:01Z"), 0, 11L)),
            )
          },
          fetch = { listOf(hole, unchanged, correctedAfter) },
          publish = {
            sent += it
            recovery.acknowledge(it)
          },
        )
      assertEquals(1, seedCalls)
      assertEquals(2, first.seeded)
      assertEquals(3, first.observed)
      assertEquals(2, first.published)
      assertEquals(listOf(hole, correctedAfter), sent)
    }

  @Test
  fun `defers stale REST snapshot when a newer live revision arrived during the scan`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      val stale = closing.copy(close = 100.1)
      val live = closing.copy(close = 100.9)
      val corrected = closing.copy(close = 101.2)
      val sent = mutableListOf<AlpacaBar>()
      val first =
        recovery.reconcile(
          now = now,
          symbols = setOf("SPY"),
          fetch = {
            recovery.acknowledge(live, BarRevision(now, 0, 5L))
            listOf(stale)
          },
          publish = {
            sent += it
            recovery.acknowledge(it, BarRevision(now, 0, 6L))
          },
        )
      assertEquals(0, first.published)
      val second =
        recovery.reconcile(
          now = now.plusSeconds(60),
          symbols = setOf("SPY"),
          fetch = { listOf(corrected) },
          publish = {
            sent += it
            recovery.acknowledge(it, BarRevision(now.plusSeconds(60), 0, 7L))
          },
        )
      assertEquals(1, second.published)
      assertEquals(listOf(corrected), sent)
    }

  @Test
  fun `continues provider recovery when seed fails and retries seed on next pass`() =
    runBlocking {
      var seedAttempts = 0
      val recovery = BarRecovery(Duration.ofHours(12), batchPacingMs = 0L)
      val first =
        recovery.reconcile(
          now = now,
          symbols = setOf("SPY"),
          seed = { _, _ ->
            seedAttempts++
            if (seedAttempts == 1) error("Kafka unavailable") else listOf(delivered(closing, BarRevision(now.minusSeconds(10), 0, 1L)))
          },
          fetch = { listOf(closing) },
          publish = {},
        )
      assertEquals(1, first.published)
      assertEquals(0, first.seeded)
      val second =
        recovery.reconcile(
          now = now.plusSeconds(60),
          symbols = setOf("SPY"),
          seed = { _, _ ->
            seedAttempts++
            listOf(delivered(closing, BarRevision(now.minusSeconds(10), 0, 1L)))
          },
          fetch = { listOf(closing) },
          publish = { error("seeded bar was republished") },
        )
      assertEquals(2, seedAttempts)
      assertEquals(1, second.seeded)
      assertEquals(0, second.published)
    }

  @Test
  fun `rechecks delivered revision before each batch during paced multi-batch recovery`() =
    runBlocking {
      val firstBar = bar("2026-09-18T19:57:00Z").copy(close = 100.1)
      val secondBar = bar("2026-09-18T19:58:00Z").copy(close = 100.2)
      val liveSecond = secondBar.copy(close = 101.5)
      val sent = mutableListOf<AlpacaBar>()
      val recovery = BarRecovery(Duration.ofHours(12), publishBatchSize = 1, batchPacingMs = 0L)
      val result =
        recovery.reconcileBatch(
          now = now,
          symbols = setOf("SPY"),
          fetch = { listOf(firstBar, secondBar) },
          publishBatch = { batch ->
            sent += batch
            if (batch.single().timestamp == firstBar.timestamp) {
              // Simulate a live bar acknowledged while batch 1 is in flight.
              recovery.acknowledge(liveSecond, BarRevision(now, 0, 99L))
            }
          },
        )
      assertEquals(1, result.published)
      assertEquals(listOf(firstBar), sent)
    }
}
