package ai.proompteng.dorvud.ws

import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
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
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class IexSharingTest {
  private val bars = "AAPL AMD AMZN AVGO COHR CRDO GOOGL INTC IWM LITE META MRVL MSFT MU NFLX NVDA QQQ SMH SNDK SPY TSLA WDC".split(" ")
  private val quotes = "AAPL AMZN GOOGL META MSFT NVDA QQQ".split(" ")
  private val trades = listOf("NVDA")
  private val plan = mapOf("bars" to bars, "trades" to trades, "quotes" to quotes)

  @Test
  fun extraCoverageIsAdditiveAndBounded() {
    val sharing = IexSharing(plan)
    val want = IexRelay.symbols
    assertEquals(14, want.size)
    assertEquals(26, (want + bars).size)
    val additions = requireNotNull(sharing.afterPrimaryAck())
    assertEquals(setOf("trades", "quotes", "statuses", "lulds"), additions.keys)
    assertEquals(29, (want + quotes).size + (want + trades).size)
    assertNull(IexSharing(plan + ("trades" to trades + listOf("IWM", "QQQ"))).afterPrimaryAck())
    assertTrue(sharing.pending)
    assertEquals(want - quotes, additions.getValue("quotes").toSet())
    assertEquals(want - trades, additions.getValue("trades").toSet())
    assertEquals(want, additions.getValue("statuses").toSet())
    assertEquals(want, additions.getValue("lulds").toSet())
    assertNull(sharing.afterPrimaryAck())
    assertNull(IexSharing(plan + ("bars" to bars + listOf("ONE", "TWO", "THREE", "FOUR", "FIVE"))).afterPrimaryAck())
  }

  @Test
  fun primaryCoverageAndTopicsStayUnchanged() {
    val sharing = IexSharing(plan)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    sharing.afterPrimaryAck()
    val union =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    assertEquals(primary, sharing.forPrimary(union))
    assertFalse(sharing.rejectedAddition(405))
    assertEquals(emptyList(), sharing.forPrimary(union.copy(trades = listOf("SPY"))).trades)

    fun accepts(
      tag: String,
      name: String,
    ) = sharing.forPrimary(Json.parseToJsonElement("""{"T":"$tag","S":"$name"}"""))

    for (symbol in bars + want) {
      assertEquals(symbol in bars, accepts("b", symbol))
      assertEquals(symbol in quotes, accepts("q", symbol))
      assertEquals(symbol in trades, accepts("t", symbol))
      for (type in listOf("s", "c", "x", "l")) assertFalse(accepts(type, symbol))
    }
    assertTrue(accepts("error", ""))
  }

  @Test
  fun onlyAPendingSupplementCanBeDeniedLocally() {
    val sharing = IexSharing(plan)
    assertFalse(sharing.rejectedAddition(405))
    sharing.afterPrimaryAck()
    for (code in listOf(400, 401, 406, 407, 409, null)) assertFalse(sharing.rejectedAddition(code))
    assertTrue(sharing.rejectedAddition(405))
    assertFalse(sharing.rejectedAddition(405))
    assertNull(sharing.afterPrimaryAck())
  }

  @Test
  fun stagedSupplementalRequestsPrioritizeCohrQuoteAndExpandWithoutLeakingRelaySymbols() {
    val sharing = IexSharing(plan, bars)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    assertTrue(sharing.admittedSupplementalByChannel().isEmpty())
    assertNull(sharing.nextSupplementalRequest())

    // Stage 1: exact Aranzal relay supplement (quotes=15, trades=14 -> 29/30).
    val stage1 = requireNotNull(sharing.afterPrimaryAck())
    assertTrue(sharing.relayPending)
    assertEquals(want - quotes, stage1.getValue("quotes").toSet())
    assertEquals(want - trades, stage1.getValue("trades").toSet())
    var ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    assertEquals(primary, sharing.forPrimary(ack))
    assertFalse(sharing.relayPending)
    val admittedAfterStage1 = sharing.admittedSupplementalByChannel()
    assertEquals((want intersect bars.toSet()) - trades.toSet(), admittedAfterStage1.getValue("trades"))
    assertEquals((want intersect bars.toSet()) - quotes.toSet(), admittedAfterStage1.getValue("quotes"))
    for (relayOnly in listOf("CSCO", "JPM", "BAC", "CVX")) {
      assertFalse(relayOnly in admittedAfterStage1.getValue("trades"))
      assertFalse(relayOnly in admittedAfterStage1.getValue("quotes"))
      assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"$relayOnly"}""")))
      assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"$relayOnly"}""")))
    }
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"INTC"}""")))
    assertFalse(sharing.forPrimary(Json.parseToJsonElement("""{"T":"t","S":"INTC"}""")))
    assertFalse(sharing.isPrimaryMessage(AlpacaTrade(symbol = "INTC", price = 20.0, size = 100.0, timestamp = "2026-12-30T15:00:00Z")))
    assertTrue(sharing.isPrimaryMessage(AlpacaTrade(symbol = "NVDA", price = 140.0, size = 100.0, timestamp = "2026-12-30T15:00:00Z")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"s","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"l","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"c","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"x","S":"INTC"}""")))

    // Stage 2: COHR quote takes the 1 remaining quotes + trades <= 30 slot (16 + 14 = 30, unique = 26 <= 30).
    val stage2 = requireNotNull(sharing.nextSupplementalRequest())
    assertFalse(sharing.relayPending)
    assertEquals(mapOf("quotes" to listOf("COHR")), stage2)
    ack = ack.copy(quotes = (ack.quotes + "COHR").distinct())
    assertEquals(primary, sharing.forPrimary(ack))
    assertTrue("COHR" in sharing.admittedSupplementalByChannel().getValue("quotes"))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"COHR"}""")))
    assertFalse(sharing.forPrimary(Json.parseToJsonElement("""{"T":"q","S":"COHR"}""")))

    // Stage 3+: remaining 10 Bayn quote symbols then remaining 12 Bayn trade symbols expand in chunks within unique <= 30.
    while (true) {
      val next = sharing.nextSupplementalRequest() ?: break
      val channel = next.keys.single()
      val requestedSymbols = next.getValue(channel)
      assertTrue(requestedSymbols.size <= 4)
      ack =
        when (channel) {
          "quotes" -> ack.copy(quotes = (ack.quotes + requestedSymbols).distinct())
          "trades" -> ack.copy(trades = (ack.trades + requestedSymbols).distinct())
          else -> error("unexpected channel $channel")
        }
      assertEquals(primary, sharing.forPrimary(ack))
    }
    assertEquals(bars.toSet() - quotes.toSet(), sharing.admittedSupplementalByChannel().getValue("quotes"))
    assertEquals(bars.toSet() - trades.toSet(), sharing.admittedSupplementalByChannel().getValue("trades"))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"TSLA"}""")))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"QQQ"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"CSCO"}""")))
  }

  @Test
  fun chunk405BisectsAndAdmitsSurvivingSymbolsWhileBackingOffRejectedOnes() {
    var now = 1_000_000L
    val sharing =
      IexSharing(
        primary = plan,
        primaryUniverse = bars,
        includeRelay = true,
        nowMs = { now },
        supplementalChunkSize = 4,
        rejectionBackoffBaseMs = 30_000L,
        rejectionBackoffMaxMs = 120_000L,
      )
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    sharing.forPrimary(primary)
    sharing.afterPrimaryAck()
    var ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    sharing.forPrimary(ack)

    // COHR takes slot 30.
    assertEquals(mapOf("quotes" to listOf("COHR")), sharing.nextSupplementalRequest())
    ack = ack.copy(quotes = (ack.quotes + "COHR").distinct())
    sharing.forPrimary(ack)

    // Next 4-symbol quote chunk gets 405, bisects to 2 + 2; first 2 succeed, next 2 fail and back off without losing survivors.
    val chunk4 = requireNotNull(sharing.nextSupplementalRequest())
    val chunk4Symbols = chunk4.getValue("quotes")
    assertEquals(listOf("CRDO", "IWM", "LITE", "MRVL"), chunk4Symbols)
    assertTrue(sharing.rejectedAddition(405))

    val left2 = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals(mapOf("quotes" to listOf("CRDO", "IWM")), left2)
    ack = ack.copy(quotes = (ack.quotes + listOf("CRDO", "IWM")).distinct())
    sharing.forPrimary(ack)

    val right2 = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals(mapOf("quotes" to listOf("LITE", "MRVL")), right2)
    assertTrue(sharing.rejectedAddition(405))

    // Bisects to LITE (rejected) then MRVL (rejected) -> enters retryable channel backoff for quotes.
    assertEquals(mapOf("quotes" to listOf("LITE")), sharing.nextSupplementalRequest())
    assertTrue(sharing.rejectedAddition(405))
    assertEquals(mapOf("quotes" to listOf("MRVL")), sharing.nextSupplementalRequest())
    assertTrue(sharing.rejectedAddition(405))

    // Surviving symbols CRDO, IWM, and COHR stay admitted; trades can still be probed independently.
    val admitted = sharing.admittedSupplementalByChannel()
    assertTrue("COHR" in admitted.getValue("quotes"))
    assertTrue("CRDO" in admitted.getValue("quotes"))
    assertTrue("IWM" in admitted.getValue("quotes"))
    assertFalse("LITE" in admitted.getValue("quotes"))

    // Trades probes next (QQQ first among primary-quoted symbols).
    val tradeProbe = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals("QQQ", tradeProbe.getValue("trades").first())
    assertTrue(sharing.rejectedAddition(405))
    // Drain bisection down to single-symbol 405 on QQQ.
    while (true) {
      val step = sharing.nextSupplementalRequest() ?: break
      assertEquals(setOf("trades"), step.keys)
      assertTrue(sharing.rejectedAddition(405))
    }
    // Both channels are now in retryable backoff (not permanently exhausted).
    assertEquals(30_000L, sharing.nextRetryDelayMs())

    // After backoff expires, quotes retry cleanly instead of permanent abandonment.
    now += 30_000L
    val retried = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals("quotes", retried.keys.single())
    assertTrue("LITE" in retried.getValue("quotes"))
  }

  @Test
  fun sharingWithoutRelayInitializesIndependentlyAndPrioritizesCohrQuoteFirst() {
    val sharing = IexSharing(plan, bars, includeRelay = false)
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    assertNull(sharing.afterPrimaryAck())

    // Without relay, quotes=7, trades=1 -> headroom=22. Remaining 15 universe quotes start with COHR (before AMD/AVGO).
    val first = requireNotNull(sharing.nextSupplementalRequest())
    val firstQuotes = first.getValue("quotes")
    assertEquals(15, firstQuotes.size)
    assertEquals("COHR", firstQuotes.first())
    assertFalse("CSCO" in firstQuotes)

    val afterQuotes = primary.copy(quotes = (primary.quotes + firstQuotes).distinct())
    assertEquals(primary, sharing.forPrimary(afterQuotes))

    // Remaining headroom = 30 - (22 + 1) = 7 slots filled with primary-quoted trades first, then remaining trades.
    val second = requireNotNull(sharing.nextSupplementalRequest())
    val secondTrades = second.getValue("trades")
    assertEquals(7, secondTrades.size)
    assertTrue(secondTrades.take(6) == listOf("AAPL", "AMZN", "GOOGL", "META", "MSFT", "QQQ"))
  }

  @Test
  fun barsOnlyPlanWithoutRelayDoesNotRequestQuotesOrTrades() {
    val barsOnlyPlan = mapOf("bars" to bars)
    val sharing = IexSharing(barsOnlyPlan, bars, includeRelay = false)
    val primary = AlpacaSubscription(bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    assertNull(sharing.afterPrimaryAck())
    assertNull(sharing.nextSupplementalRequest())
    assertNull(sharing.nextRetryDelayMs())
  }

  @Test
  fun shardedStaticIexWithoutRelayScopesSupplementalSharingToShardOwnedSymbols() {
    val universe = listOf("AAPL", "AMD", "AMZN", "COHR", "GOOGL", "META", "MSFT", "NVDA", "QQQ", "SPY")
    val ownedByShard =
      (0 until 2).associateWith { shardIndex ->
        universe.filter { shardOwnsSymbol(it, shardCount = 2, shardIndex = shardIndex) }
      }
    assertTrue(ownedByShard.getValue(0).isNotEmpty())
    assertTrue(ownedByShard.getValue(1).isNotEmpty())
    assertTrue((ownedByShard.getValue(0).toSet() intersect ownedByShard.getValue(1).toSet()).isEmpty())

    for (shardIndex in 0 until 2) {
      val owned = ownedByShard.getValue(shardIndex)
      val foreign = ownedByShard.getValue(1 - shardIndex).toSet()
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "SYMBOLS" to universe.joinToString(","),
            "SHARD_COUNT" to "2",
            "SHARD_INDEX" to shardIndex.toString(),
          ),
        )
      val feedConfig = config.marketDataFeedConfigs().single { it.core }
      val sharing =
        requireNotNull(
          createIexSharingForSession(
            config = config,
            feedConfig = feedConfig,
            primarySymbols = owned,
            relay = null,
            nowMs = { 1_000_000L },
          ),
        )
      // Once this shard receives its own primary ACK, it must never request symbols owned by the other shard.
      val primaryAck = AlpacaSubscription(trades = owned, quotes = owned, bars1m = owned)
      assertEquals(primaryAck, sharing.forPrimary(primaryAck))
      assertNull(sharing.afterPrimaryAck())
      assertNull(sharing.nextSupplementalRequest())

      // With channel overrides narrower than the shard's owned symbols, supplemental requests stay strictly within owned symbols.
      val partialQuote = owned.first()
      val overrideConfig =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to partialQuote,
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to partialQuote,
            "ALPACA_MARKET_DATA_BARS_SYMBOLS" to universe.joinToString(","),
            "SYMBOLS" to universe.joinToString(","),
            "SHARD_COUNT" to "2",
            "SHARD_INDEX" to shardIndex.toString(),
          ),
        )
      val overrideFeed = overrideConfig.marketDataFeedConfigs().single { it.core }
      val partialSharing =
        requireNotNull(
          createIexSharingForSession(
            config = overrideConfig,
            feedConfig = overrideFeed,
            primarySymbols = owned,
            relay = null,
            nowMs = { 1_000_000L },
          ),
        )
      var ack = AlpacaSubscription(trades = listOf(partialQuote), quotes = listOf(partialQuote), bars1m = owned)
      partialSharing.forPrimary(ack)
      while (true) {
        val next = partialSharing.nextSupplementalRequest() ?: break
        val channel = next.keys.single()
        val requested = next.getValue(channel)
        assertTrue(requested.none { it in foreign }, "shard $shardIndex requested foreign symbols: $requested")
        assertTrue(requested.all { it in owned }, "shard $shardIndex requested non-owned symbols: $requested")
        ack =
          when (channel) {
            "quotes" -> ack.copy(quotes = (ack.quotes + requested).distinct())
            "trades" -> ack.copy(trades = (ack.trades + requested).distinct())
            else -> error("unexpected channel $channel")
          }
        partialSharing.forPrimary(ack)
      }
      assertEquals(owned.toSet(), ack.quotes.toSet())
      assertEquals(owned.toSet(), ack.trades.toSet())
    }
  }

  @Test
  fun supplementalQuotesRespectThirtyUniqueSymbolBudget() {
    val extraUniverse = bars + listOf("EXTRA1", "EXTRA2", "EXTRA3", "EXTRA4", "EXTRA5")
    val sharing = IexSharing(plan, extraUniverse)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    sharing.forPrimary(primary)
    sharing.afterPrimaryAck()
    var ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    sharing.forPrimary(ack)

    // Keep accepting requests until null and verify unique count across all channels never exceeds 30.
    while (true) {
      val next = sharing.nextSupplementalRequest() ?: break
      val channel = next.keys.single()
      val syms = next.getValue(channel)
      ack =
        when (channel) {
          "quotes" -> ack.copy(quotes = (ack.quotes + syms).distinct())
          "trades" -> ack.copy(trades = (ack.trades + syms).distinct())
          else -> error("unexpected channel $channel")
        }
      val uniqueCount = (ack.bars1m + ack.quotes + ack.trades + ack.statuses).toSet().size
      assertTrue(uniqueCount <= 30, "unique symbols exceeded 30: $uniqueCount")
      sharing.forPrimary(ack)
    }
    assertEquals(30, (ack.bars1m + ack.quotes + ack.trades + ack.statuses).toSet().size)
  }

  @Test
  fun supplementalWsFreshnessTracksExchangeEventTimeAndBoundsRthResubscribes() {
    val tracker =
      SupplementalWsFreshnessTracker(
        staleAfterMs = 60_000L,
        resubscribeCooldownBaseMs = 60_000L,
        resubscribeCooldownMaxMs = 300_000L,
        maxResubscribeAttempts = 2,
      )
    val rthStart = Instant.parse("2026-12-30T15:00:00Z")
    val holidays = emptySet<LocalDate>()

    tracker.updateAdmitted(mapOf("quotes" to setOf("COHR", "CRDO"), "trades" to setOf("AMD")), rthStart.toEpochMilli())
    val deliveryMap = tracker.currentDeliveryMap()

    // Record an exchange event timestamp older than wall-clock receipt time.
    val exchangeEventAt = rthStart.minusSeconds(20)
    tracker.recordDelivered(deliveryMap, "quotes", "COHR", exchangeEventAt.toEpochMilli(), rthStart.toEpochMilli())
    assertEquals(
      mapOf("quotes" to mapOf("COHR" to exchangeEventAt.toEpochMilli()), "trades" to emptyMap()),
      tracker.liveWebsocketEventAtMsByChannel(),
    )

    // Within warmup (30s after admission), no resubscribe triggers.
    assertNull(tracker.staleResubscribeRequest(rthStart.plusSeconds(30), holidays))

    // Outside RTH (premarket), stale supplemental channels never trigger resubscribe.
    val premarket = Instant.parse("2026-12-30T13:30:00Z")
    assertNull(tracker.staleResubscribeRequest(premarket, holidays))

    // At +60s RTH, both quotes (exchangeEventAt is 80s old) and trades (no deliveries) trigger attempt #1.
    val first = assertNotNull(tracker.staleResubscribeRequest(rthStart.plusSeconds(60), holidays))
    assertEquals(mapOf("quotes" to listOf("COHR", "CRDO"), "trades" to listOf("AMD")), first)

    // Within cooldown, no duplicate resubscribe triggers.
    assertNull(tracker.staleResubscribeRequest(rthStart.plusSeconds(90), holidays))

    // At +120s RTH, attempt #2 triggers.
    val second = assertNotNull(tracker.staleResubscribeRequest(rthStart.plusSeconds(120), holidays))
    assertEquals(mapOf("quotes" to listOf("COHR", "CRDO"), "trades" to listOf("AMD")), second)

    // After maxResubscribeAttempts (2), further stale ticks stay bounded (no resubscribe storm).
    assertNull(tracker.staleResubscribeRequest(rthStart.plusSeconds(400), holidays))

    // Fresh exchange delivery on quotes resets attempt budget for quotes while keeping trades bounded.
    val recoveredAt = rthStart.plusSeconds(410)
    tracker.recordDelivered(deliveryMap, "quotes", "COHR", recoveredAt.toEpochMilli(), recoveredAt.toEpochMilli())
    val afterRecoveryStale = assertNotNull(tracker.staleResubscribeRequest(recoveredAt.plusSeconds(60), holidays))
    assertEquals(mapOf("quotes" to listOf("COHR", "CRDO")), afterRecoveryStale)
  }

  @Test
  fun shardOwnedSupplementalUniverseExcludesOtherShardsWithAndWithoutRelay() {
    val shard0Owned = listOf("AAPL", "COHR", "INTC", "NVDA")
    val shard1Owned = listOf("AMD", "CRDO", "GOOGL", "META")
    val shard0Plan = mapOf("bars" to shard0Owned, "quotes" to listOf("NVDA"), "trades" to listOf("NVDA"))
    val shard0Primary = AlpacaSubscription(bars1m = shard0Owned, quotes = listOf("NVDA"), trades = listOf("NVDA"))

    // Without relay: supplemental probing only requests and admits remaining shard-0 symbols.
    val withoutRelay = IexSharing(shard0Plan, shard0Owned, includeRelay = false)
    assertEquals(shard0Primary, withoutRelay.forPrimary(shard0Primary))
    assertNull(withoutRelay.afterPrimaryAck())
    var noRelayAck = shard0Primary
    while (true) {
      val next = withoutRelay.nextSupplementalRequest() ?: break
      val channel = next.keys.single()
      val requested = next.getValue(channel)
      assertTrue(shard0Owned.containsAll(requested), "unexpected cross-shard $channel request: $requested")
      noRelayAck =
        when (channel) {
          "quotes" -> noRelayAck.copy(quotes = (noRelayAck.quotes + requested).distinct())
          "trades" -> noRelayAck.copy(trades = (noRelayAck.trades + requested).distinct())
          else -> error("unexpected channel $channel")
        }
      assertEquals(shard0Primary, withoutRelay.forPrimary(noRelayAck))
    }
    assertEquals(setOf("AAPL", "COHR", "INTC"), withoutRelay.admittedSupplementalByChannel().getValue("quotes"))
    assertEquals(setOf("AAPL", "COHR", "INTC"), withoutRelay.admittedSupplementalByChannel().getValue("trades"))
    for (other in shard1Owned) {
      assertFalse(withoutRelay.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"$other"}""")))
      assertFalse(withoutRelay.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"$other"}""")))
    }

    // With relay: even when IexRelay ACKs shard-1 symbols and non-universe relay symbols,
    // admitted supplemental coverage and forSupplemental stay strictly within shard-0 ownership.
    val withRelay = IexSharing(shard0Plan, shard0Owned, includeRelay = true)
    assertEquals(shard0Primary, withRelay.forPrimary(shard0Primary))
    assertNotNull(withRelay.afterPrimaryAck())
    val relayAck =
      shard0Primary.copy(
        trades = (shard0Primary.trades + IexRelay.symbols).distinct(),
        quotes = (shard0Primary.quotes + IexRelay.symbols).distinct(),
        statuses = IexRelay.symbols.toList(),
      )
    assertEquals(shard0Primary, withRelay.forPrimary(relayAck))
    assertEquals(setOf("AAPL", "INTC"), withRelay.admittedSupplementalByChannel().getValue("quotes"))
    assertEquals(setOf("AAPL", "INTC"), withRelay.admittedSupplementalByChannel().getValue("trades"))
    assertTrue(withRelay.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"AAPL"}""")))
    assertTrue(withRelay.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"INTC"}""")))
    for (excluded in shard1Owned + listOf("CSCO", "JPM", "BAC", "CVX")) {
      assertFalse(withRelay.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"$excluded"}""")))
      assertFalse(withRelay.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"$excluded"}""")))
    }
  }

  @Test
  fun shardedCrossShardChannelOverridesAlignSubscriptionReadinessWithoutResubscribeLoops() =
    runBlocking {
      val universe = listOf("AAPL", "AMD", "AMZN", "COHR", "GOOGL", "META", "MSFT", "NVDA", "QQQ", "SPY")
      val shard0Owned = universe.filter { shardOwnsSymbol(it, shardCount = 2, shardIndex = 0) }
      val shard1Owned = universe.filter { shardOwnsSymbol(it, shardCount = 2, shardIndex = 1) }
      assertTrue(shard0Owned.size >= 2 && shard1Owned.size >= 2)

      // Overrides intentionally span both shards (one symbol from shard 0 + one from shard 1).
      val crossShardOverrides = listOf(shard0Owned.first(), shard1Owned.first())
      val subscribeRequests = ConcurrentLinkedQueue<JsonObject>()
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
              for (frame in incoming) {
                val req = Json.parseToJsonElement((frame as Frame.Text).readText()).jsonObject
                if (req["action"] != JsonPrimitive("subscribe")) continue
                subscribeRequests += req
                for (channel in listOf("bars", "quotes", "trades")) {
                  (req[channel] as? JsonArray)?.forEach { admitted.getValue(channel) += (it as JsonPrimitive).content }
                }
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
              }
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        val record = firstArg<ProducerRecord<String, String>>()
        val metadata = RecordMetadata(TopicPartition(record.topic(), 0), 1L, 0, 0L, 0, 0)
        secondArg<Callback>().onCompletion(metadata, null)
        CompletableFuture.completedFuture(metadata)
      }

      val config0 =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_FEED" to "iex",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "ALPACA_BASE_URL" to "http://127.0.0.1:$port",
            "ALPACA_MARKET_DATA_CHANNELS" to "trades,quotes,bars",
            "ALPACA_MARKET_DATA_QUOTES_SYMBOLS" to crossShardOverrides.joinToString(","),
            "ALPACA_MARKET_DATA_TRADES_SYMBOLS" to crossShardOverrides.joinToString(","),
            "ALPACA_MARKET_DATA_BARS_SYMBOLS" to universe.joinToString(","),
            "SYMBOLS" to universe.joinToString(","),
            "SYMBOLS_ALLOWLIST" to universe.joinToString(","),
            "ARANZAL_IEX_RELAY" to "false",
            "SHARD_COUNT" to "2",
            "SHARD_INDEX" to "0",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
          ),
        )
      val feed0 = config0.marketDataFeedConfigs().single { it.core }
      val expectedPlan0 = shardScopedDesiredSymbolsByChannel(config0, feed0, shard0Owned)
      assertEquals(listOf(shard0Owned.first()), expectedPlan0["quotes"])
      assertEquals(listOf(shard0Owned.first()), expectedPlan0["trades"])
      assertEquals(shard0Owned, expectedPlan0["bars"])

      val app = ForwarderApp(config = config0, producerFactory = { producer })
      val job = app.start()
      try {
        withTimeout(10_000) {
          while (!app.readinessInfo().alpacaMarketDataWs.subscriptionOk) {
            delay(25)
          }
        }
        // Let any supplemental subscribes settle and ensure no missing-symbol resubscribe storm occurs.
        delay(300)
        val status = app.readinessInfo().alpacaMarketDataWs
        assertTrue(status.subscriptionOk, "expected subscriptionOk=true on shard 0, got $status")
        assertEquals(emptyMap(), status.missingSubscriptionSymbolsByChannel)
        assertEquals(
          mapOf(
            "bars" to shard0Owned.sorted(),
            "quotes" to listOf(shard0Owned.first()),
            "trades" to listOf(shard0Owned.first()),
          ),
          status.subscribedSymbolsByChannel,
        )
        // Every subscribe frame sent by shard 0 must contain only shard-0-owned symbols and settle cleanly (no loop).
        assertTrue(subscribeRequests.size in 1..4, "unexpected resubscribe loop count=${subscribeRequests.size}")
        for (req in subscribeRequests) {
          for (channel in listOf("bars", "quotes", "trades")) {
            val symbols = (req[channel] as? JsonArray)?.map { (it as JsonPrimitive).content }.orEmpty()
            assertTrue(symbols.none { it in shard1Owned }, "shard 0 subscribed foreign $channel symbols: $symbols")
          }
        }
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }
}
