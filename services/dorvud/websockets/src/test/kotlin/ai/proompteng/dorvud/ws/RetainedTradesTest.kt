package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.apache.kafka.clients.consumer.ConsumerConfig
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RetainedTradesTest {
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
        "SYMBOLS" to "NVDA",
        "ENABLE_TRADES_BACKFILL" to "true",
        "TOPIC_TRADES" to "torghut.trades.v1",
      ),
    )

  private val source =
    TradeRecoverySourceIdentity(
      topic = "torghut.trades.v1",
      feed = "iex",
      equityFeed = EquityFeed.Iex,
      sipUniverse = null,
    )

  private fun tradeRecord(
    symbol: String,
    eventTs: Instant,
    ingestTs: Instant,
    offset: Long,
    id: Long? = offset + 100L,
    price: Double = 140.0,
    size: Double = 100.0,
    source: String = "ws",
  ): RetainedTopicRecord {
    val trade = AlpacaTrade(symbol = symbol, id = id, price = price, size = size, timestamp = eventTs.toString(), exchange = "V")
    val env =
      Envelope(
        ingestTs = ingestTs,
        eventTs = eventTs,
        feed = "iex",
        channel = "trades",
        symbol = symbol,
        seq = offset + 1L,
        payload = trade,
        provider = "alpaca",
        marketSession = classifyMarketSession(eventTs).id,
        delayClass = marketDataDelayClass(EquityFeed.Iex, "trades").id,
        isFinal = true,
        source = source,
        version = 2,
      )
    return RetainedTopicRecord(0, offset, ingestTs.toEpochMilli(), symbol, json.encodeToString(env))
  }

  @Test
  fun `trade recovery consumer disables group membership and keeps read_committed`() {
    val props = recoveryConsumerProperties(config.kafka, "trade-recovery")
    assertNull(props.getProperty(ConsumerConfig.GROUP_ID_CONFIG))
    assertEquals("dorvud-ws-trade-recovery", props.getProperty(ConsumerConfig.CLIENT_ID_CONFIG))
    assertEquals("read_committed", props.getProperty(ConsumerConfig.ISOLATION_LEVEL_CONFIG))
  }

  @Test
  fun `excludes latest_rest and prevents post-startup live trades from masking restart gap`() =
    runBlocking {
      val processStartedAt = Instant.parse("2026-12-30T20:56:20Z")
      val now = processStartedAt.plusSeconds(10)
      val priorTradeAt = processStartedAt.minusSeconds(600)
      val liveAfterStartAt = processStartedAt.plusSeconds(4)
      val latestSampleAt = processStartedAt.minusSeconds(5)
      val records =
        listOf(
          tradeRecord("NVDA", priorTradeAt, priorTradeAt.plusMillis(20), offset = 1L, id = 101L, source = "ws"),
          tradeRecord("NVDA", latestSampleAt, latestSampleAt.plusMillis(50), offset = 2L, id = 102L, source = LATEST_REST_SOURCE),
          tradeRecord("NVDA", liveAfterStartAt, liveAfterStartAt.plusMillis(15), offset = 3L, id = 103L, source = "ws"),
        )
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 1, records) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          processStartedAt = processStartedAt,
          symbols = setOf("NVDA"),
          json = json,
          pollPacingMs = 0L,
        )
      // Prior watermark stays at T-10m even though latest_rest (T-5s) and live post-start WS (T+4s) exist.
      assertEquals(priorTradeAt, seed.latestPriorEventBySymbol["NVDA"])
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "NVDA",
            id = 101L,
            price = 140.0,
            size = 100.0,
            timestamp = priorTradeAt.toString(),
            exchange = "V",
          ),
        ),
      )
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "NVDA",
            id = 103L,
            price = 140.0,
            size = 100.0,
            timestamp = liveAfterStartAt.toString(),
            exchange = "V",
          ),
        ),
      )
      // latest_rest trade is excluded so continuous recovery still backfills the real trade.
      assertFalse(
        seed.isKnown(
          AlpacaTrade(
            symbol = "NVDA",
            id = 102L,
            price = 140.0,
            size = 100.0,
            timestamp = latestSampleAt.toString(),
            exchange = "V",
          ),
        ),
      )
    }

  @Test
  fun `tail-first probing skips older history once all symbols have prior-run watermarks`() =
    runBlocking {
      val processStartedAt = Instant.parse("2026-12-30T20:56:20Z")
      val now = processStartedAt.plusSeconds(10)
      val oldAt = now.minus(Duration.ofHours(10))
      val recentAt = processStartedAt.minusSeconds(20)
      val records =
        listOf(
          tradeRecord("NVDA", oldAt, oldAt.plusMillis(10), offset = 1L, id = 1L),
          tradeRecord("NVDA", recentAt, recentAt.plusMillis(10), offset = 2L, id = 2L),
        )
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 1, records) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          processStartedAt = processStartedAt,
          symbols = setOf("NVDA"),
          json = json,
          pollPacingMs = 0L,
        )
      assertEquals(recentAt, seed.latestPriorEventBySymbol["NVDA"])
      // Only the 15-minute probe was scanned, not the 10-hour-old record.
      assertEquals(1, seed.scannedRecords)
    }

  @Test
  fun `widens probe for quiet symbols and tolerates malformed records`() =
    runBlocking {
      val processStartedAt = Instant.parse("2026-12-30T20:56:20Z")
      val now = processStartedAt.plusSeconds(10)
      val quietAt = now.minus(Duration.ofHours(1))
      val records =
        listOf(
          RetainedTopicRecord(0, 0L, quietAt.toEpochMilli(), "NVDA", "{not-json"),
          tradeRecord("NVDA", quietAt, quietAt.plusMillis(10), offset = 1L, id = 50L, source = "rest"),
        )
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 1, records) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          processStartedAt = processStartedAt,
          symbols = setOf("NVDA"),
          json = json,
          pollPacingMs = 0L,
        )
      assertEquals(quietAt, seed.latestPriorEventBySymbol["NVDA"])
      assertEquals(2, seed.scannedRecords)
    }

  @Test
  fun `provider trade identity includes trading date and exchange`() {
    val dayOne = Instant.parse("2026-12-29T18:00:00Z")
    val dayTwo = Instant.parse("2026-12-30T18:00:00Z")
    val base = AlpacaTrade(symbol = "NVDA", id = 42L, price = 140.0, size = 10.0, timestamp = dayOne.toString(), exchange = "V")
    val same =
      AlpacaTrade(
        symbol = "nvda",
        id = 42L,
        price = 140.0,
        size = 10.0,
        timestamp = dayOne.plusSeconds(1).toString(),
        exchange = "v",
      )
    val otherDay = base.copy(timestamp = dayTwo.toString())
    val otherExchange = base.copy(exchange = "Q")
    assertEquals(TradeIdentity.from(base), TradeIdentity.from(same))
    assertNotEquals(TradeIdentity.from(base), TradeIdentity.from(otherDay))
    assertNotEquals(TradeIdentity.from(base), TradeIdentity.from(otherExchange))
  }

  @Test
  fun `widening probe resumes paused partition to locate quiet symbols`() =
    runBlocking {
      val processStartedAt = Instant.parse("2026-12-30T20:56:20Z")
      val now = processStartedAt.plusSeconds(10)
      val quietAt = now.minus(Duration.ofHours(1))
      val recentAt = processStartedAt.minusSeconds(20)
      val records =
        listOf(
          tradeRecord("MSFT", quietAt, quietAt.plusMillis(10), offset = 0L, id = 1L),
          tradeRecord("NVDA", recentAt, recentAt.plusMillis(10), offset = 1L, id = 2L),
        )
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 1, records) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          processStartedAt = processStartedAt,
          symbols = setOf("NVDA", "MSFT"),
          json = json,
          pollPacingMs = 0L,
        )
      assertEquals(recentAt, seed.latestPriorEventBySymbol["NVDA"])
      assertEquals(quietAt, seed.latestPriorEventBySymbol["MSFT"])
      assertEquals(2, seed.scannedRecords)
    }

  @Test
  fun `composite identity handles trades without provider ids and normalizes negative zero`() {
    val at = Instant.parse("2026-12-30T20:50:00Z")
    val a = AlpacaTrade(symbol = "NVDA", id = null, price = 140.0, size = 10.0, timestamp = at.toString(), exchange = "V")
    val b = AlpacaTrade(symbol = "nvda", id = null, price = 140.0, size = 10.0, timestamp = at.toString(), exchange = "V")
    assertEquals(TradeIdentity.from(a), TradeIdentity.from(b))
  }
}
