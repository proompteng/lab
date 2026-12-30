package ai.proompteng.dorvud.ws

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MarketDataChannelFreshnessTrackerTest {
  @Test
  fun `core IEX reconnects when control frames continue without provider market data`() {
    val subscribedAt = Instant.parse("2026-09-22T17:35:25Z")
    val lastMarketDataAt = Instant.parse("2026-09-22T17:39:10Z")
    val timeoutMs = 180_000L

    fun idleAt(
      at: String,
      lastProviderAt: Instant? = lastMarketDataAt,
      feed: EquityFeed = EquityFeed.Iex,
      shared: Boolean = false,
    ) = providerMarketDataIdleRequiresReconnect(
      subscribedAt = subscribedAt,
      lastProviderMarketDataAt = lastProviderAt,
      now = Instant.parse(at),
      marketType = AlpacaMarketType.EQUITY,
      marketHolidays = emptySet(),
      equityFeed = feed,
      idleTimeoutMs = timeoutMs,
      sharedIex = shared,
    )

    assertFalse(idleAt("2026-09-22T17:42:09Z"))
    assertTrue(idleAt("2026-09-22T17:42:10Z"))
    assertFalse(idleAt("2026-09-22T17:42:10Z", Instant.parse("2026-09-22T17:42:00Z")))
    assertTrue(idleAt("2026-09-22T17:38:25Z", null))
    assertFalse(idleAt("2026-09-22T17:42:10Z", feed = EquityFeed.DelayedSip))
    assertFalse(idleAt("2026-09-23T08:00:00Z"))

    // A shared IEX connection may receive SPY for the observer before any primary quote.
    assertTrue(idleAt("2026-12-28T13:00:00Z", null))
    assertFalse(idleAt("2026-12-28T13:00:00Z", null, shared = true))
    assertFalse(idleAt("2026-12-28T13:02:59.999Z", shared = true))
    assertTrue(idleAt("2026-12-28T13:03:00Z", shared = true))
    assertFalse(idleAt("2026-09-23T12:02:59.999Z", shared = true))
    assertTrue(idleAt("2026-09-23T12:03:00Z", shared = true))
    assertTrue(idleAt("2026-09-22T17:42:10Z", shared = true))
  }

  @Test
  fun `read idle reconnects only while the feed session is active`() {
    val regularSession = Instant.parse("2026-07-07T14:00:00Z")
    val overnightSession = Instant.parse("2026-07-08T01:00:00Z")

    assertTrue(
      marketDataIdleRequiresReconnect(true, regularSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Iex),
    )
    assertFalse(
      marketDataIdleRequiresReconnect(true, overnightSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Iex),
    )
    assertTrue(
      marketDataIdleRequiresReconnect(true, regularSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.DelayedSip),
    )
    assertFalse(
      marketDataIdleRequiresReconnect(true, overnightSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.DelayedSip),
    )
    assertFalse(
      marketDataIdleRequiresReconnect(true, regularSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Overnight),
    )
    assertTrue(
      marketDataIdleRequiresReconnect(true, overnightSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Overnight),
    )
    assertTrue(
      marketDataIdleRequiresReconnect(false, overnightSession, AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Iex),
    )
  }

  @Test
  fun `observation freshness gates follow the feed active session`() {
    val delayedSipPre =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("quotes"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { Instant.parse("2026-07-07T12:00:00Z").toEpochMilli() },
        marketType = AlpacaMarketType.EQUITY,
        equityFeed = EquityFeed.DelayedSip,
      )
    delayedSipPre.recordSubscription(listOf("NVDA"))
    assertTrue(delayedSipPre.snapshot().single().gateActive)

    val overnightRegular =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("quotes"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { Instant.parse("2026-07-07T14:00:00Z").toEpochMilli() },
        marketType = AlpacaMarketType.EQUITY,
        equityFeed = EquityFeed.Overnight,
      )
    overnightRegular.recordSubscription(listOf("NVDA"))
    assertFalse(overnightRegular.snapshot().single().gateActive)

    val overnightActive =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("quotes"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { Instant.parse("2026-07-08T01:00:00Z").toEpochMilli() },
        marketType = AlpacaMarketType.EQUITY,
        equityFeed = EquityFeed.Overnight,
      )
    overnightActive.recordSubscription(listOf("NVDA"))
    assertTrue(overnightActive.snapshot().single().gateActive)
    assertEquals("overnight", overnightActive.snapshot().single().marketSessionState)
  }

  @Test
  fun `overnight session follows the Sunday evening through Friday evening market week`() {
    val cases =
      mapOf(
        "2026-07-19T23:59:59Z" to "weekend",
        "2026-07-20T00:00:00Z" to "overnight",
        "2026-07-25T00:00:00Z" to "closed",
        "2026-07-25T03:59:59Z" to "closed",
        "2026-07-25T04:00:00Z" to "weekend",
      )

    cases.forEach { (timestamp, expected) ->
      assertEquals(expected, marketSessionState(Instant.parse(timestamp), AlpacaMarketType.EQUITY), timestamp)
    }
  }

  @Test
  fun `conditional updated bars do not block readiness when no late-trade corrections arrive`() {
    val nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades", "quotes", "bars", "updatedBars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(
      mapOf(
        "trades" to listOf("NVDA", "AMD"),
        "quotes" to listOf("NVDA", "AMD"),
        "bars" to listOf("NVDA", "AMD"),
        "updatedBars" to listOf("NVDA", "AMD"),
      ),
    )
    listOf("trades", "quotes", "bars").forEach { channel ->
      listOf("NVDA", "AMD").forEach { symbol ->
        tracker.recordProviderEvent(channel, symbol)
        tracker.recordSerializedEvent(channel, symbol)
        tracker.recordKafkaSuccess(channel, symbol)
      }
    }

    val byChannel = tracker.snapshot().associateBy { it.channel }
    val updatedBars = byChannel.getValue("updatedBars")

    assertTrue(tracker.ready())
    assertTrue(updatedBars.ready)
    assertFalse(updatedBars.freshnessRequired)
    assertFalse(updatedBars.symbolCoverageRequired)
    assertEquals("conditional", updatedBars.readinessMode)
    assertEquals("market_data_channel_conditional_no_events", updatedBars.reason)
    assertEquals(emptyList(), updatedBars.missingSymbols)
  }

  @Test
  fun `conditional updated bars fail only when observed corrections do not reach kafka`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("updatedBars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("updatedBars" to listOf("NVDA", "AMD")))
    tracker.recordProviderEvent("updatedBars", "NVDA")
    tracker.recordSerializedEvent("updatedBars", "NVDA")

    assertTrue(tracker.ready())
    assertEquals(
      "market_data_channel_conditional_pending_kafka_success",
      tracker.snapshot().single().reason,
    )

    nowMs += 61_000

    val missingKafka = tracker.snapshot().single()
    assertFalse(tracker.ready())
    assertEquals("market_data_channel_conditional_missing_kafka_success", missingKafka.reason)
    assertEquals(emptyList(), missingKafka.missingSymbols)

    tracker.recordKafkaSuccess("updatedBars", "NVDA")

    assertTrue(tracker.ready())

    nowMs += 61_000

    val staleButValid = tracker.snapshot().single()
    assertTrue(tracker.ready())
    assertEquals("market_data_channel_conditional_observed", staleButValid.reason)
    assertEquals(listOf("NVDA"), staleButValid.observedSymbols)
    assertEquals(emptyList(), staleButValid.staleSymbols)
  }

  @Test
  fun `required equity channels are not ready when only bars are producing`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades", "quotes", "bars", "updatedBars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscription(listOf("NVDA", "AMD"))
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")

    val byChannel = tracker.snapshot().associateBy { it.channel }

    assertFalse(tracker.ready())
    assertTrue(byChannel.getValue("bars").ready)
    assertFalse(byChannel.getValue("bars").symbolCoverageRequired)
    assertEquals(2, byChannel.getValue("bars").subscribedSymbolCount)
    assertEquals(listOf("AMD", "NVDA"), byChannel.getValue("bars").subscribedSymbols)
    assertEquals(nowMs, byChannel.getValue("bars").latestSubscriptionAckAtMs)
    assertEquals(0, byChannel.getValue("bars").subscriptionAckLagMs)
    assertEquals(1, byChannel.getValue("bars").observedSymbolCount)
    assertEquals(listOf("NVDA"), byChannel.getValue("bars").observedSymbols)
    assertEquals(listOf("AMD"), byChannel.getValue("bars").missingSymbols)
    assertFalse(byChannel.getValue("trades").ready)
    assertEquals(
      "market_data_channel_missing_kafka_success",
      byChannel.getValue("trades").reason,
    )

    listOf("trades", "quotes", "updatedBars").forEach { channel ->
      tracker.recordProviderEvent(channel, "NVDA")
      tracker.recordSerializedEvent(channel, "NVDA")
      tracker.recordKafkaSuccess(channel, "NVDA")
    }

    assertFalse(tracker.ready())
    assertEquals(
      "market_data_channel_missing_symbol_coverage",
      tracker.snapshot().first { it.channel == "trades" }.reason,
    )

    listOf("trades", "quotes", "bars", "updatedBars").forEach { channel ->
      tracker.recordProviderEvent(channel, "AMD")
      tracker.recordSerializedEvent(channel, "AMD")
      tracker.recordKafkaSuccess(channel, "AMD")
    }

    assertTrue(tracker.ready())

    nowMs += 61_000

    assertFalse(tracker.ready())
    assertEquals(
      "market_data_channel_stale_symbol_coverage",
      tracker.snapshot().first { it.channel == "trades" }.reason,
    )
  }

  @Test
  fun `subscription coverage is tracked per market data channel`() {
    val nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades", "quotes", "bars", "updatedBars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(
      mapOf(
        "trades" to emptyList(),
        "quotes" to emptyList(),
        "bars" to listOf("NVDA", "AMD"),
        "updatedBars" to emptyList(),
      ),
    )
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")

    val byChannel = tracker.snapshot().associateBy { it.channel }

    assertFalse(tracker.ready())
    assertTrue(byChannel.getValue("bars").ready)
    assertFalse(byChannel.getValue("bars").symbolCoverageRequired)
    assertEquals(2, byChannel.getValue("bars").subscribedSymbolCount)
    assertEquals(listOf("AMD", "NVDA"), byChannel.getValue("bars").subscribedSymbols)
    assertEquals(nowMs, byChannel.getValue("bars").latestSubscriptionAckAtMs)
    assertEquals(listOf("AMD"), byChannel.getValue("bars").missingSymbols)
    assertFalse(byChannel.getValue("trades").ready)
    assertEquals(0, byChannel.getValue("trades").subscribedSymbolCount)
    assertEquals(
      "market_data_channel_not_subscribed",
      byChannel.getValue("trades").reason,
    )
  }

  @Test
  fun `regular-session readiness requires fresh coverage for every subscribed symbol`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("trades" to listOf("NVDA", "AMD")))
    tracker.recordProviderEvent("trades", "NVDA")
    tracker.recordSerializedEvent("trades", "NVDA")
    tracker.recordKafkaSuccess("trades", "NVDA")

    val missingCoverage = tracker.snapshot().single()
    assertFalse(tracker.ready())
    assertTrue(missingCoverage.gateActive)
    assertEquals("regular", missingCoverage.marketSessionState)
    assertEquals("market_data_channel_missing_symbol_coverage", missingCoverage.reason)
    assertEquals(listOf("AMD"), missingCoverage.missingSymbols)
    assertEquals(listOf("NVDA"), missingCoverage.freshSymbols)

    nowMs += 10_000
    tracker.recordProviderEvent("trades", "AMD")
    tracker.recordSerializedEvent("trades", "AMD")
    tracker.recordKafkaSuccess("trades", "AMD")

    assertTrue(tracker.ready())

    nowMs += 55_000
    val staleCoverage = tracker.snapshot().single()
    assertFalse(tracker.ready())
    assertEquals("market_data_channel_stale_symbol_coverage", staleCoverage.reason)
    assertEquals(listOf("NVDA"), staleCoverage.staleSymbols)
    assertEquals(listOf("AMD"), staleCoverage.freshSymbols)
  }

  @Test
  fun `quiet equity bar symbols remain diagnostic without restarting a fresh channel`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("bars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA", "CRDO")))
    listOf("NVDA", "CRDO").forEach { symbol ->
      tracker.recordProviderEvent("bars", symbol)
      tracker.recordSerializedEvent("bars", symbol)
      tracker.recordKafkaSuccess("bars", symbol)
    }

    nowMs += 61_000
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")

    val readiness = tracker.snapshot().single()

    assertTrue(tracker.ready())
    assertTrue(readiness.ready)
    assertFalse(readiness.symbolCoverageRequired)
    assertEquals("market_data_channel_fresh", readiness.reason)
    assertEquals(listOf("CRDO"), readiness.staleSymbols)
    assertEquals(listOf("NVDA"), readiness.freshSymbols)
  }

  @Test
  fun `observed equity bars still require per-symbol kafka delivery`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("bars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA", "CRDO")))
    tracker.recordProviderEvent("bars", "CRDO")
    val firstCrdoSequence = requireNotNull(tracker.recordSerializedEvent("bars", "CRDO"))

    nowMs += 30_000
    tracker.recordProviderEvent("bars", "CRDO")
    tracker.recordSerializedEvent("bars", "CRDO")
    tracker.recordKafkaSuccess("bars", "CRDO", firstCrdoSequence)

    nowMs += 31_000
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")

    val readiness = tracker.snapshot().single()

    assertFalse(tracker.ready())
    assertFalse(readiness.ready)
    assertFalse(readiness.symbolCoverageRequired)
    assertEquals("market_data_channel_observed_symbol_missing_kafka_success", readiness.reason)
    assertEquals(emptyList(), readiness.missingSymbols)
    assertEquals(listOf("CRDO", "NVDA"), readiness.freshSymbols)
  }

  @Test
  fun `provider bars rejected before serialization still require kafka delivery`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("bars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA", "CRDO")))
    tracker.recordProviderEvent("bars", "CRDO")
    tracker.recordDeliveryFailure("bars", "CRDO")

    nowMs += 61_000
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")

    val readiness = tracker.snapshot().single()

    assertFalse(tracker.ready())
    assertEquals("market_data_channel_observed_symbol_missing_kafka_success", readiness.reason)
    assertEquals(listOf("CRDO"), readiness.missingSymbols)
  }

  @Test
  fun `subscription updates discard removed symbol delivery failures`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("bars"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA", "CRDO")))
    tracker.recordProviderEvent("bars", "CRDO")
    tracker.recordDeliveryFailure("bars", "CRDO")
    nowMs += 61_000

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA")))
    tracker.recordProviderEvent("bars", "NVDA")
    tracker.recordSerializedEvent("bars", "NVDA")
    tracker.recordKafkaSuccess("bars", "NVDA")
    assertTrue(tracker.ready())

    tracker.recordSubscriptionByChannel(mapOf("bars" to listOf("NVDA", "CRDO")))
    val readiness = tracker.snapshot().single()

    assertTrue(tracker.ready())
    assertEquals(listOf("CRDO"), readiness.missingSymbols)
    assertEquals("market_data_channel_fresh", readiness.reason)
  }

  @Test
  fun `post-session readiness exposes inactive gate and stale channel diagnostics`() {
    val nowMs = Instant.parse("2026-07-07T22:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.EQUITY,
      )

    tracker.recordSubscriptionByChannel(mapOf("trades" to listOf("NVDA", "AMD")))

    val readiness = tracker.snapshot().single()

    assertTrue(tracker.ready())
    assertTrue(readiness.ready)
    assertFalse(readiness.gateActive)
    assertEquals("post", readiness.marketSessionState)
    assertEquals("market_data_channel_gate_inactive", readiness.reason)
    assertEquals(listOf("AMD", "NVDA"), readiness.subscribedSymbols)
  }

  @Test
  fun `options readiness does not require full symbol coverage for quote liveness`() {
    val nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("quotes"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.OPTIONS,
      )

    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("NVDA260717C00160000", "NVDA260717P00160000")))
    tracker.recordProviderEvent("quotes", "NVDA260717C00160000")
    tracker.recordSerializedEvent("quotes", "NVDA260717C00160000")
    tracker.recordKafkaSuccess("quotes", "NVDA260717C00160000")

    val readiness = tracker.snapshot().single()

    assertTrue(tracker.ready())
    assertTrue(readiness.ready)
    assertTrue(readiness.freshnessRequired)
    assertFalse(readiness.symbolCoverageRequired)
    assertEquals("continuous", readiness.readinessMode)
    assertEquals("market_data_channel_fresh", readiness.reason)
    assertEquals(2, readiness.subscribedSymbolCount)
    assertEquals(1, readiness.observedSymbolCount)
    assertEquals(listOf("NVDA260717C00160000"), readiness.freshSymbols)
    assertEquals(listOf("NVDA260717P00160000"), readiness.missingSymbols)
    assertEquals(emptyList(), readiness.staleSymbols)
  }

  @Test
  fun `options trades are conditional but fail when observed provider events do not reach kafka`() {
    var nowMs = Instant.parse("2026-07-07T14:00:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        requiredChannels = listOf("trades"),
        maxLagMs = 60_000,
        warmupMs = 0,
        nowMs = { nowMs },
        marketType = AlpacaMarketType.OPTIONS,
      )

    tracker.recordSubscriptionByChannel(mapOf("trades" to listOf("NVDA260717C00160000", "NVDA260717P00160000")))

    val quietTrades = tracker.snapshot().single()
    assertTrue(tracker.ready())
    assertEquals("conditional", quietTrades.readinessMode)
    assertFalse(quietTrades.freshnessRequired)
    assertFalse(quietTrades.symbolCoverageRequired)
    assertEquals("market_data_channel_conditional_no_events", quietTrades.reason)

    tracker.recordProviderEvent("trades", "NVDA260717C00160000")
    tracker.recordSerializedEvent("trades", "NVDA260717C00160000")

    nowMs += 61_000

    val missingKafka = tracker.snapshot().single()
    assertFalse(tracker.ready())
    assertEquals("market_data_channel_conditional_missing_kafka_success", missingKafka.reason)

    tracker.recordKafkaSuccess("trades", "NVDA260717C00160000")

    val deliveredTrade = tracker.snapshot().single()
    assertTrue(tracker.ready())
    assertEquals("market_data_channel_conditional_observed", deliveredTrade.reason)
    assertEquals(listOf("NVDA260717C00160000"), deliveredTrade.observedSymbols)
    assertEquals(listOf("NVDA260717P00160000"), deliveredTrade.missingSymbols)
  }

  @Test fun `IEX freshness and idle recovery cover exactly Basic eight to seventeen hours`() {
    for ((at, required) in listOf(
      "2026-10-16T11:59:59Z" to false,
      "2026-10-16T12:00:00Z" to true,
      "2026-10-16T20:59:59Z" to true,
      "2026-10-16T21:00:00Z" to false,
      "2026-11-02T12:59:59Z" to false,
      "2026-11-02T13:00:00Z" to true,
      "2026-11-02T22:00:00Z" to false,
    )) {
      assertEquals(
        required,
        marketDataIdleRequiresReconnect(true, Instant.parse(at), AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Iex),
        at,
      )
    }
    assertFalse(
      marketDataIdleRequiresReconnect(true, Instant.parse("2026-10-17T14:00:00Z"), AlpacaMarketType.EQUITY, emptySet(), EquityFeed.Iex),
    )
  }

  @Test fun `sparse extended prints are conditional while delivered quotes stay required`() {
    var now = Instant.parse("2026-10-16T12:01:00Z").toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(listOf("bars", "quotes", "trades"), 60_000, 0, {
        now
      }, AlpacaMarketType.EQUITY, equityFeed = EquityFeed.Iex)
    tracker.recordSubscription(listOf("AAPL", "NVDA"))
    now += 1000
    val initial = tracker.snapshot().associateBy { it.channel }
    assertTrue(initial.getValue("bars").ready)
    assertTrue(initial.getValue("trades").ready)
    assertFalse(initial.getValue("quotes").ready)
    tracker.recordProviderEvent("quotes", "AAPL")
    val sequence = tracker.recordSerializedEvent("quotes", "AAPL")
    tracker.recordKafkaSuccess("quotes", "AAPL", sequence)
    val quote = tracker.snapshot().single { it.channel == "quotes" }
    assertTrue(quote.ready)
    assertEquals(listOf("NVDA"), quote.missingSymbols)
    now += 60_001
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
  }

  @Test
  fun `IEX quote evidence stops at the open and needs completed current deliveries`() {
    val open = Instant.parse("2026-12-28T14:30:00Z").toEpochMilli()
    val quote = Instant.ofEpochMilli(open - 200_000)
    var now = quote.toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        listOf("quotes", "bars"),
        180_000,
        0,
        { now },
        AlpacaMarketType.EQUITY,
        equityFeed = EquityFeed.Iex,
      )
    tracker.recordSubscription(listOf("AAPL"))
    tracker.recordProviderEvent("quotes", "AAPL")
    val sequence = tracker.recordSerializedEvent("quotes", "AAPL")
    tracker.recordKafkaSuccess("quotes", "AAPL", sequence, quote)
    assertTrue(tracker.iexQuoteCheckSymbols(10_000).isEmpty())
    now = open - 1
    tracker.recordProviderEvent("bars", "AAPL")
    tracker.recordKafkaSuccess("bars", "AAPL", tracker.recordSerializedEvent("bars", "AAPL"))
    val proof = IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to quote))
    tracker.recordQuoteCheck(proof)
    assertTrue(tracker.ready())
    now = open
    assertTrue(tracker.iexQuoteCheckSymbols(10_000).isEmpty())
    assertFalse(tracker.ready())
    now = Instant.parse("2026-12-28T21:01:00Z").toEpochMilli()
    tracker.recordProviderEvent("bars", "AAPL")
    tracker.recordKafkaSuccess("bars", "AAPL", tracker.recordSerializedEvent("bars", "AAPL"))
    tracker.recordQuoteCheck(proof.copy(checkedAtMs = now, expiresAtMs = now + 10_000))
    assertTrue(tracker.ready())
    tracker.recordDeliveryFailure("quotes", "AAPL")
    assertFalse(tracker.ready())
    tracker.clearSubscription()
    tracker.recordSubscription(listOf("AAPL"))
    tracker.recordKafkaSuccess("quotes", "AAPL", sequence, quote)
    now += 181_000
    assertTrue(tracker.iexQuoteCheckSymbols(10_000).isEmpty())
  }

  @Test
  fun `premarket quiet IEX quotes allow pre-start unacknowledged symbols with exact bounds`() {
    val subscribedAt = Instant.parse("2026-12-30T13:15:36Z")
    val nvdaQuoteAt = Instant.parse("2026-12-30T13:51:00Z")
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

    assertEquals(symbols.toSet(), tracker.iexQuoteCheckSymbols(10_000))
    val preStart = subscribedAt.minusNanos(1)
    val baseTimes = unacked.associateWith { preStart } + ("NVDA" to nvdaQuoteAt)
    tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, baseTimes))
    val quiet = tracker.snapshot().single { it.channel == "quotes" }
    assertTrue(quiet.ready, quiet.toString())
    assertEquals("market_data_channel_provider_quiet", quiet.reason)
    assertEquals(749_571L, quiet.lagMs)
    assertEquals(1, quiet.observedSymbolCount)
    assertEquals(0, quiet.freshSymbolCount)
    assertEquals(unacked, quiet.missingSymbols)

    for (badTime in listOf(subscribedAt, subscribedAt.plusNanos(1))) {
      tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, baseTimes + ("AAPL" to badTime)))
      assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready, "unacked time=$badTime")
    }
    for (badAcked in listOf(nvdaQuoteAt.minusNanos(1), nvdaQuoteAt.plusNanos(1))) {
      tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, baseTimes + ("NVDA" to badAcked)))
      assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready, "acked time=$badAcked")
    }

    now = Instant.parse("2026-12-30T14:30:00Z").toEpochMilli()
    tracker.recordProviderEvent("bars", "SPY")
    tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
    tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, baseTimes))
    assertTrue(tracker.iexQuoteCheckSymbols(10_000).isEmpty())
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
  }

  @Test
  fun `zero of seven cold start admits premarket quiet proof after warmup and fails closed without it`() {
    val subscribedAt = Instant.parse("2026-12-30T13:15:36Z")
    val symbols = listOf("AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA", "QQQ")
    val warmupMs = 120_000L
    val prefetchMs = 10_000L
    var now = subscribedAt.toEpochMilli()
    val tracker =
      MarketDataChannelFreshnessTracker(
        listOf("quotes", "bars"),
        180_000,
        warmupMs,
        { now },
        AlpacaMarketType.EQUITY,
        equityFeed = EquityFeed.Iex,
      )
    tracker.recordSubscriptionByChannel(mapOf("quotes" to symbols, "bars" to listOf("SPY")))

    now = subscribedAt.toEpochMilli() + warmupMs - prefetchMs - 1
    assertTrue(tracker.iexQuoteCheckSymbols(prefetchMs).isEmpty())
    assertEquals("market_data_channel_gate_inactive", tracker.snapshot().single { it.channel == "quotes" }.reason)

    now = subscribedAt.toEpochMilli() + warmupMs - prefetchMs
    assertEquals(symbols.toSet(), tracker.iexQuoteCheckSymbols(prefetchMs))

    now = subscribedAt.toEpochMilli() + warmupMs
    val missingProof = tracker.snapshot().single { it.channel == "quotes" }
    assertFalse(missingProof.ready)
    assertEquals("market_data_channel_missing_kafka_success", missingProof.reason)

    val preStartTimes = symbols.associateWith { subscribedAt.minusNanos(1) }
    tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, preStartTimes))
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
    assertEquals("market_data_channel_missing_kafka_success", tracker.snapshot().single { it.channel == "quotes" }.reason)

    tracker.recordProviderEvent("bars", "SPY")
    tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
    val quiet = tracker.snapshot().single { it.channel == "quotes" }
    assertTrue(quiet.ready, quiet.toString())
    assertEquals("market_data_channel_provider_quiet", quiet.reason)
    assertEquals(null, quiet.latestKafkaSuccessAtMs)
    assertEquals(null, quiet.lagMs)
    assertEquals(0, quiet.observedSymbolCount)
    assertEquals(0, quiet.freshSymbolCount)
    assertEquals(symbols, quiet.missingSymbols)

    now += 10_001L
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
    assertEquals("market_data_channel_missing_kafka_success", tracker.snapshot().single { it.channel == "quotes" }.reason)
  }

  @Test
  fun `in-flight delivery and delivery failures reject premarket quiet proof`() {
    val subscribedAt = Instant.parse("2026-12-30T13:15:36Z")
    val ackedAt = Instant.parse("2026-12-30T13:20:00Z")
    val preStart = subscribedAt.minusNanos(1)

    fun newTracker(nowMs: () -> Long): MarketDataChannelFreshnessTracker {
      val tracker =
        MarketDataChannelFreshnessTracker(
          listOf("quotes", "bars"),
          180_000,
          0,
          nowMs,
          AlpacaMarketType.EQUITY,
          equityFeed = EquityFeed.Iex,
        )
      tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "NVDA"), "bars" to listOf("SPY")))
      return tracker
    }

    val actions: List<(MarketDataChannelFreshnessTracker, String) -> Unit> =
      listOf(
        { t, sym -> t.recordProviderEvent("quotes", sym) },
        { t, sym -> t.recordSerializedEvent("quotes", sym) },
        { t, sym -> t.recordDeliveryFailure("quotes", sym) },
      )
    for (target in listOf("AAPL", "NVDA")) {
      for ((idx, action) in actions.withIndex()) {
        var now = subscribedAt.toEpochMilli()
        val tracker = newTracker { now }
        now = ackedAt.toEpochMilli()
        tracker.recordProviderEvent("quotes", "NVDA")
        tracker.recordKafkaSuccess("quotes", "NVDA", tracker.recordSerializedEvent("quotes", "NVDA"), ackedAt)
        now = ackedAt.toEpochMilli() + 200_000
        tracker.recordProviderEvent("bars", "SPY")
        tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
        tracker.recordQuoteCheck(IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to preStart, "NVDA" to ackedAt)))
        assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready, "target=$target action=$idx setup")

        action(tracker, target)
        assertTrue(tracker.iexQuoteCheckSymbols(10_000).isEmpty(), "target=$target action=$idx check")
        assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready, "target=$target action=$idx ready")
      }
    }
  }

  @Test
  fun `duplicate ack partial resubscribe clear and prior-session bars respect subscription epochs`() {
    val t0 = Instant.parse("2026-12-30T13:15:36Z")
    val t1 = Instant.parse("2026-12-30T13:20:00Z")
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
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "QQQ"), "bars" to listOf("SPY")))
    now = t0.toEpochMilli() + 5_000
    // Duplicate ack preserves original subscription timestamp for both symbols.
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "QQQ"), "bars" to listOf("SPY")))
    now = t0.toEpochMilli() + 200_000
    tracker.recordProviderEvent("bars", "SPY")
    tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0.minusNanos(1), "QQQ" to t0.minusNanos(1))),
    )
    assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

    // Duplicate ack must preserve the earlier t0 bound so a quote at t0+1s is still rejected.
    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0.plusSeconds(1), "QQQ" to t0.minusNanos(1))),
    )
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)

    // Re-applying identical symbols preserves the valid proof.
    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0.minusNanos(1), "QQQ" to t0.minusNanos(1))),
    )
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "QQQ"), "bars" to listOf("SPY")))
    assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

    // Partial unsubscribe clears the stale proof, then re-subscribe advances only QQQ.
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL"), "bars" to listOf("SPY")))
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
    now = t1.toEpochMilli()
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "QQQ"), "bars" to listOf("SPY")))
    now = t1.toEpochMilli() + 1_000
    tracker.recordProviderEvent("bars", "SPY")
    tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0.minusNanos(1), "QQQ" to t1.minusNanos(1))),
    )
    assertTrue(tracker.snapshot().single { it.channel == "quotes" }.ready)

    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0, "QQQ" to t1.minusNanos(1))),
    )
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)

    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to t0.minusNanos(1), "QQQ" to t1)),
    )
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)

    // Prior-session bars scalar timestamps must not satisfy quiet proof after reconnect.
    now = t1.toEpochMilli() + 5_000
    tracker.recordProviderEvent("bars", "SPY")
    tracker.recordKafkaSuccess("bars", "SPY", tracker.recordSerializedEvent("bars", "SPY"))
    now += 1_000
    tracker.clearSubscription()
    now += 1_000
    val reconnectAt = Instant.ofEpochMilli(now)
    tracker.recordSubscriptionByChannel(mapOf("quotes" to listOf("AAPL", "QQQ"), "bars" to listOf("SPY")))
    tracker.recordQuoteCheck(
      IexQuoteComparison(now, now + 10_000, mapOf("AAPL" to reconnectAt.minusNanos(1), "QQQ" to reconnectAt.minusNanos(1))),
    )
    assertFalse(tracker.snapshot().single { it.channel == "quotes" }.ready)
  }
}
