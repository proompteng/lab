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
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BarRecoveryTest {
  private val now = Instant.parse("2026-09-18T20:01:30Z")
  private val closing = bar("2026-09-18T19:59:00Z")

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

  @Test
  fun `skips acknowledged websocket bars and never fills absent or unfinished minutes`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(120))
      recovery.recordDelivered("SPY", Instant.parse(closing.timestamp), BarMarketPayload.from(closing))
      val result =
        recovery.reconcile(now, setOf("SPY"), { listOf(closing, bar("2026-09-18T20:01:00Z")) }) { _, _ ->
          error("acknowledged or incomplete bar was republished")
        }
      assertEquals(1, result.observed)
      assertEquals(0, result.published)
      assertEquals(0, result.corrections)
      val empty = recovery.reconcile(now.plusSeconds(60), setOf("SPY"), { emptyList() }) { _, _ -> error("invented bar") }
      assertEquals(0, empty.observed)
      assertEquals(Instant.parse("2026-09-18T19:56:00Z"), empty.window.start)
    }

  @Test
  fun `rescans the complete lookback hourly and after a symbol change`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(120))
      recovery.reconcile(now, setOf("SPY"), { emptyList() }) { _, _ -> error("invented bar") }
      val later = now.plusSeconds(3600)
      val hourly = recovery.reconcile(later, setOf("SPY"), { listOf(closing) }) { _, _ -> }
      assertEquals(Instant.parse("2026-09-13T21:01:00Z"), hourly.window.start)
      assertEquals(1, hourly.published)
      val newSymbol =
        recovery.reconcile(
          now = later.plusSeconds(60),
          symbols = setOf("SPY", "AMZN"),
          fetch = { listOf(closing, closing.copy(symbol = "AMZN")) },
          publish = { _, _ -> },
        )
      assertEquals(Instant.parse("2026-09-13T21:02:00Z"), newSymbol.window.start)
      assertEquals(1, newSymbol.published)
    }

  @Test
  fun `keeps failed publications retryable and preserves successful acknowledgements`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12))
      val first = CompletableDeferred<Unit>()
      val failedBar = closing.copy(symbol = "AMZN")
      assertFailsWith<IllegalStateException> {
        recovery.reconcile(now, setOf("SPY", "AMZN"), { listOf(closing, failedBar) }) { publication, _ ->
          val bar = publication.bar
          if (bar.symbol == "SPY") {
            recovery.recordDelivered(bar.symbol, Instant.parse(bar.timestamp), BarMarketPayload.from(bar))
            first.complete(Unit)
          } else {
            first.await()
            error("broker acknowledgement failed")
          }
        }
      }
      val sent = mutableListOf<String>()
      val retry =
        recovery.reconcile(
          now = now.plusSeconds(60),
          symbols = setOf("SPY", "AMZN"),
          fetch = { listOf(closing, failedBar) },
          publish = { pub, _ -> sent += pub.bar.symbol },
        )
      assertEquals(listOf("AMZN"), sent)
      assertEquals(1, retry.published)
      assertEquals(0, retry.corrections)
      assertEquals(Instant.parse("2026-09-18T08:02:00Z"), retry.window.start)
    }

  @Test
  fun `does not advance the completed scan when fetch or cancellation fails`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.reconcile(now, setOf("SPY"), { emptyList() }) { _, _ -> }
      assertFailsWith<IllegalStateException> {
        recovery.reconcile(now.plusSeconds(600), setOf("SPY"), { error("provider failed") }) { _, _ -> }
      }
      assertFailsWith<CancellationException> {
        recovery.reconcile(now.plusSeconds(660), setOf("SPY"), { listOf(closing) }) { _, _ -> throw CancellationException("stopped") }
      }
      val retry = recovery.reconcile(now.plusSeconds(720), setOf("SPY"), { listOf(closing) }) { _, _ -> }
      assertEquals(Instant.parse("2026-09-18T19:56:00Z"), retry.window.start)
      assertEquals(1, retry.published)
    }

  @Test
  fun `waits for acknowledgement before completing or allowing another scan`() =
    runBlocking {
      val recovery = BarRecovery(Duration.ofHours(12))
      val publishing = CompletableDeferred<Unit>()
      val acknowledged = CompletableDeferred<Unit>()
      val first =
        async {
          recovery.reconcile(now, setOf("SPY"), { listOf(closing) }) { _, _ ->
            publishing.complete(Unit)
            acknowledged.await()
          }
        }
      publishing.await()
      assertFalse(first.isCompleted)
      val second = async { recovery.reconcile(now.plusSeconds(60), setOf("SPY"), { listOf(closing) }) { _, _ -> error("duplicate") } }
      acknowledged.complete(Unit)
      assertEquals(1, first.await().published)
      assertEquals(0, second.await().published)
    }

  @Test
  fun `rejects duplicate unaligned and foreign input before publishing`() =
    runBlocking {
      for (bars in listOf(listOf(closing, closing), listOf(bar("2026-09-18T19:59:01Z")), listOf(closing.copy(symbol = "AMZN")))) {
        val recovery = BarRecovery(Duration.ofHours(12))
        assertFailsWith<IllegalArgumentException> {
          recovery.reconcile(now, setOf("SPY"), { bars }) { _, _ -> error("invalid bar reached Kafka") }
        }
        assertEquals(1, recovery.reconcile(now, setOf("SPY"), { listOf(closing) }) { _, _ -> }.published)
      }
    }

  @Test
  fun `a restart repeats the bounded scan with the same source bar`() =
    runBlocking {
      val sent = mutableListOf<AlpacaBar>()
      repeat(2) {
        val recovery = BarRecovery(Duration.ofHours(12))
        assertEquals(1, recovery.reconcile(now, setOf("SPY"), { listOf(closing) }) { pub, _ -> sent += pub.bar }.published)
      }
      assertEquals(listOf(closing, closing), sent)
    }

  @Test
  fun `publishes only changed bar as correction among many unchanged bars and handles subsequent revision`() =
    runBlocking {
      val scanNow = Instant.parse("2026-12-30T14:40:00Z")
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
      val sndkCorrected =
        sndkOriginal.copy(
          close = 86.98,
          volume = 24172.0,
          vwap = 86.674842,
          tradeCount = 313,
        )
      val sndkRevisedAgain = sndkCorrected.copy(volume = 24200.0, tradeCount = 314)
      val unchanged =
        (0..4).map { offset ->
          bar(Instant.parse("2026-12-30T14:35:00Z").plusSeconds(offset * 60L).toString(), "SPY")
        }
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.recordDelivered("SNDK", Instant.parse(sndkOriginal.timestamp), BarMarketPayload.from(sndkOriginal))
      unchanged.forEach { recovery.recordDelivered(it.symbol, Instant.parse(it.timestamp), BarMarketPayload.from(it)) }

      val firstSent = mutableListOf<BarRecoveryPublication>()
      val first = recovery.reconcile(scanNow, setOf("SNDK", "SPY"), { unchanged + sndkCorrected }) { pub, _ -> firstSent += pub }
      assertEquals(6, first.observed)
      assertEquals(1, first.published)
      assertEquals(1, first.corrections)
      assertEquals(listOf(BarRecoveryPublication(sndkCorrected, correction = true)), firstSent)

      val second =
        recovery.reconcile(scanNow.plusSeconds(30), setOf("SNDK", "SPY"), { unchanged + sndkCorrected }) { _, _ ->
          error("unchanged corrected bar was republished")
        }
      assertEquals(0, second.published)
      assertEquals(0, second.corrections)

      val thirdSent = mutableListOf<BarRecoveryPublication>()
      val third =
        recovery.reconcile(scanNow.plusSeconds(60), setOf("SNDK", "SPY"), { unchanged + sndkRevisedAgain }) { pub, _ -> thirdSent += pub }
      assertEquals(1, third.published)
      assertEquals(1, third.corrections)
      assertEquals(listOf(BarRecoveryPublication(sndkRevisedAgain, correction = true)), thirdSent)
    }

  @Test
  fun `detects changes in every market value field and ignores identical values including nulls`() =
    runBlocking {
      val baseTime = Instant.parse("2026-12-30T14:35:00Z")
      val base =
        AlpacaBar(
          symbol = "SPY",
          open = 100.0,
          high = 101.0,
          low = 99.0,
          close = 100.5,
          volume = 1000.0,
          vwap = null,
          tradeCount = null,
          timestamp = baseTime.toString(),
        )
      val variants =
        listOf(
          base.copy(open = 100.01),
          base.copy(high = 101.01),
          base.copy(low = 98.99),
          base.copy(close = 100.51),
          base.copy(volume = 1001.0),
          base.copy(vwap = 100.25),
          base.copy(tradeCount = 1L),
        )
      val scanNow = Instant.parse("2026-12-30T14:38:00Z")
      val identicalRecovery = BarRecovery(Duration.ofHours(12))
      identicalRecovery.recordDelivered("SPY", baseTime, BarMarketPayload.from(base))
      val identical =
        identicalRecovery.reconcile(
          now = scanNow,
          symbols = setOf("SPY"),
          fetch = { listOf(base.copy()) },
          publish = { _, _ -> error("null-identical bar republished") },
        )
      assertEquals(0, identical.published)
      for (changed in variants) {
        val recovery = BarRecovery(Duration.ofHours(12))
        recovery.recordDelivered("SPY", baseTime, BarMarketPayload.from(base))
        val sent = mutableListOf<BarRecoveryPublication>()
        val result = recovery.reconcile(scanNow, setOf("SPY"), { listOf(changed) }) { pub, _ -> sent += pub }
        assertEquals(1, result.published, "expected publish for $changed")
        assertEquals(1, result.corrections, "expected correction for $changed")
        assertEquals(listOf(BarRecoveryPublication(changed, correction = true)), sent)
      }
    }

  @Test
  fun `failed correction keeps prior values and retries as correction while preserving acked bars`() =
    runBlocking {
      val scanNow = Instant.parse("2026-12-30T14:40:00Z")
      val original = closing.copy(symbol = "SNDK", timestamp = "2026-12-30T14:35:00Z")
      val corrected = original.copy(volume = 50.0, tradeCount = 5)
      val newBar = closing.copy(symbol = "SPY", timestamp = "2026-12-30T14:36:00Z")
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.recordDelivered("SNDK", Instant.parse(original.timestamp), BarMarketPayload.from(original))
      val spyAcked = CompletableDeferred<Unit>()
      assertFailsWith<IllegalStateException> {
        recovery.reconcile(scanNow, setOf("SNDK", "SPY"), { listOf(newBar, corrected) }) { publication, _ ->
          if (publication.bar.symbol == "SPY") {
            recovery.recordDelivered("SPY", Instant.parse(newBar.timestamp), BarMarketPayload.from(newBar))
            spyAcked.complete(Unit)
          } else {
            spyAcked.await()
            error("correction broker ack failed")
          }
        }
      }
      val sent = mutableListOf<BarRecoveryPublication>()
      val retry = recovery.reconcile(scanNow.plusSeconds(60), setOf("SNDK", "SPY"), { listOf(newBar, corrected) }) { pub, _ -> sent += pub }
      assertEquals(1, retry.published)
      assertEquals(1, retry.corrections)
      assertEquals(listOf(BarRecoveryPublication(corrected, correction = true)), sent)
    }

  @Test
  fun `concurrent live delivery during fetch prevents stale overwrite and schedules recheck beyond five minutes`() =
    runBlocking {
      val barTime = Instant.parse("2026-12-30T14:35:00Z")
      val stale = closing.copy(symbol = "SNDK", timestamp = barTime.toString(), close = 87.02, volume = 100.0)
      val live = stale.copy(close = 86.98, volume = 120.0)
      val corrected = stale.copy(close = 86.95, volume = 150.0)
      val recovery = BarRecovery(Duration.ofHours(12))
      val firstNow = Instant.parse("2026-12-30T14:40:00Z")
      val sent = mutableListOf<BarRecoveryPublication>()
      val first =
        recovery.reconcile(
          now = firstNow,
          symbols = setOf("SNDK"),
          fetch = {
            recovery.recordLiveDeliveryStarted("SNDK", barTime)
            recovery.recordDelivered(
              "SNDK",
              barTime,
              BarMarketPayload.from(live),
              BarRevision(firstNow.plusSeconds(1), 0, 2L),
              live = true,
            )
            listOf(stale)
          },
          publish = { pub, _ -> sent += pub },
        )
      assertEquals(0, first.published)
      assertTrue(sent.isEmpty())

      // Advance 10 minutes (> 5m incremental lookback, < 1h full scan) to confirm pendingRecheck pulls start back.
      val secondNow = Instant.parse("2026-12-30T14:50:00Z")
      val second =
        recovery.reconcile(
          now = secondNow,
          symbols = setOf("SNDK"),
          fetch = { window ->
            assertEquals(barTime, window.start)
            listOf(corrected)
          },
          publish = { pub, _ -> sent += pub },
        )
      assertEquals(1, second.published)
      assertEquals(1, second.corrections)
      assertEquals(listOf(BarRecoveryPublication(corrected, correction = true)), sent)

      val third =
        recovery.reconcile(
          now = secondNow.plusSeconds(60),
          symbols = setOf("SNDK"),
          fetch = { window ->
            assertEquals(Instant.parse("2026-12-30T14:45:00Z"), window.start)
            emptyList()
          },
          publish = { _, _ -> error("recheck should have cleared") },
        )
      assertEquals(0, third.published)
    }

  @Test
  fun `live correction arriving before recovery send prevents stale publication and schedules recheck`() =
    runBlocking {
      val barTime = Instant.parse("2026-12-30T14:35:00Z")
      val original = closing.copy(symbol = "SNDK", timestamp = barTime.toString(), close = 87.02, volume = 100.0)
      val staleRest = original.copy(close = 87.00, volume = 110.0)
      val liveCorrection = original.copy(close = 86.98, volume = 120.0)
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.recordDelivered("SNDK", barTime, BarMarketPayload.from(original))
      val sent = mutableListOf<BarRecoveryPublication>()
      val firstNow = Instant.parse("2026-12-30T14:40:00Z")
      val first =
        recovery.reconcile(
          now = firstNow,
          symbols = setOf("SNDK"),
          fetch = { listOf(staleRest) },
          publish = { pub, admitPublish ->
            recovery.prepareLiveBarIngestTs("SNDK", barTime, firstNow.toEpochMilli())
            recovery.recordDelivered(
              symbol = "SNDK",
              eventAt = barTime,
              values = BarMarketPayload.from(liveCorrection),
              revision = BarRevision(firstNow.plusSeconds(1), 0, 2L),
              live = true,
            )
            val admitted = admitPublish(firstNow.toEpochMilli())
            assertNull(admitted)
            if (admitted != null) sent += pub
          },
        )
      assertEquals(0, first.published)
      assertEquals(0, first.corrections)
      assertTrue(sent.isEmpty())

      val rechecked =
        recovery.reconcile(
          now = Instant.parse("2026-12-30T14:50:00Z"),
          symbols = setOf("SNDK"),
          fetch = { window ->
            assertEquals(barTime, window.start)
            listOf(liveCorrection)
          },
          publish = { _, _ -> error("live correction already matches") },
        )
      assertEquals(0, rechecked.published)
    }

  @Test
  fun `live bar arriving after recovery admission advances ingest timestamp and schedules recheck`() =
    runBlocking {
      val barTime = Instant.parse("2026-12-30T14:35:00Z")
      val original = closing.copy(symbol = "SNDK", timestamp = barTime.toString(), close = 87.02, volume = 100.0)
      val staleRest = original.copy(close = 87.00, volume = 110.0)
      val liveCorrection = original.copy(close = 86.98, volume = 120.0)
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.recordDelivered("SNDK", barTime, BarMarketPayload.from(original))
      val firstNow = Instant.parse("2026-12-30T14:40:00Z")
      val proposedMs = firstNow.toEpochMilli()
      var liveIngestTs: Instant? = null
      var restIngestTs: Instant? = null
      val first =
        recovery.reconcile(
          now = firstNow,
          symbols = setOf("SNDK"),
          fetch = { listOf(staleRest) },
          publish = { _, admitPublish ->
            restIngestTs = admitPublish(proposedMs)
            liveIngestTs = recovery.prepareLiveBarIngestTs("SNDK", barTime, proposedMs)
            recovery.recordDelivered(
              symbol = "SNDK",
              eventAt = barTime,
              values = BarMarketPayload.from(liveCorrection),
              revision = BarRevision(requireNotNull(liveIngestTs), 0, 2L),
              live = true,
            )
          },
        )
      assertEquals(1, first.published)
      assertEquals(Instant.ofEpochMilli(proposedMs), restIngestTs)
      assertEquals(Instant.ofEpochMilli(proposedMs + 1L), liveIngestTs)

      val rechecked =
        recovery.reconcile(
          now = Instant.parse("2026-12-30T14:50:00Z"),
          symbols = setOf("SNDK"),
          fetch = { window ->
            assertEquals(barTime, window.start)
            listOf(liveCorrection)
          },
          publish = { _, _ -> error("live correction already matches") },
        )
      assertEquals(0, rechecked.published)
    }

  @Test
  fun `out of order acknowledgement keeps newer revision and hourly scan catches late correction`() =
    runBlocking {
      val barTime = Instant.parse("2026-12-30T14:35:00Z")
      val older = closing.copy(symbol = "SNDK", timestamp = barTime.toString(), close = 87.02, volume = 100.0)
      val newer = older.copy(close = 86.98, volume = 120.0)
      val recovery = BarRecovery(Duration.ofHours(12))
      recovery.recordDelivered("SNDK", barTime, BarMarketPayload.from(newer), BarRevision(barTime.plusSeconds(90), 0, 2L))
      recovery.recordDelivered("SNDK", barTime, BarMarketPayload.from(older), BarRevision(barTime.plusSeconds(60), 0, 1L))

      val initial =
        recovery.reconcile(Instant.parse("2026-12-30T14:40:00Z"), setOf("SNDK"), { listOf(newer) }) { _, _ ->
          error("stale ack overwrote newer revision")
        }
      assertEquals(0, initial.published)

      val lateCorrection = newer.copy(volume = 140.0, tradeCount = 12)
      val sent = mutableListOf<BarRecoveryPublication>()
      val hourly =
        recovery.reconcile(Instant.parse("2026-12-30T15:40:00Z"), setOf("SNDK"), { listOf(lateCorrection) }) { pub, _ -> sent += pub }
      assertEquals(1, hourly.published)
      assertEquals(1, hourly.corrections)
      assertEquals(listOf(BarRecoveryPublication(lateCorrection, correction = true)), sent)
    }

  private fun delivered(
    bar: AlpacaBar,
    revision: BarRevision,
  ) = DeliveredBar(BarIdentity(bar.symbol, Instant.parse(bar.timestamp)), BarMarketPayload.from(bar), revision)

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
          publish = { publication, _ -> sent += publication.bar },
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
            recovery.recordDelivered(live.symbol, Instant.parse(live.timestamp), BarMarketPayload.from(live), BarRevision(now, 0, 5L))
            listOf(stale)
          },
          publish = { publication, _ -> sent += publication.bar },
        )
      assertEquals(0, first.published)
      val second =
        recovery.reconcile(
          now = now.plusSeconds(60),
          symbols = setOf("SPY"),
          fetch = { listOf(corrected) },
          publish = { publication, _ -> sent += publication.bar },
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
          publish = { _, _ -> },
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
          publish = { _, _ -> error("seeded bar was republished") },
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
        recovery.reconcile(
          now = now,
          symbols = setOf("SPY"),
          fetch = { listOf(firstBar, secondBar) },
          publish = { publication, _ ->
            sent += publication.bar
            if (publication.bar.timestamp == firstBar.timestamp) {
              // Simulate a live bar acknowledged while batch 1 is in flight.
              recovery.recordDelivered(
                liveSecond.symbol,
                Instant.parse(liveSecond.timestamp),
                BarMarketPayload.from(liveSecond),
                BarRevision(now, 0, 99L),
              )
            }
          },
        )
      assertEquals(1, result.published)
      assertEquals(listOf(firstBar), sent)
    }
}
