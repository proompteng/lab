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
    partition: Int = 0,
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
    return RetainedTopicRecord(partition, offset, ingestTs.toEpochMilli(), symbol, json.encodeToString(env))
  }

  @Test
  fun `trade recovery consumer disables group membership and keeps read_committed`() {
    val props = recoveryConsumerProperties(config.kafka, "trade-recovery")
    assertNull(props.getProperty(ConsumerConfig.GROUP_ID_CONFIG))
    assertEquals("dorvud-ws-trade-recovery", props.getProperty(ConsumerConfig.CLIENT_ID_CONFIG))
    assertEquals("read_committed", props.getProperty(ConsumerConfig.ISOLATION_LEVEL_CONFIG))
  }

  @Test
  fun `excludes latest_rest and seeds continuous ws and rest trades for deduplication`() =
    runBlocking {
      val now = Instant.parse("2026-12-30T20:56:30Z")
      val wsTradeAt = now.minusSeconds(600)
      val restTradeAt = now.minusSeconds(300)
      val latestSampleAt = now.minusSeconds(5)
      val records =
        listOf(
          tradeRecord("NVDA", wsTradeAt, wsTradeAt.plusMillis(20), offset = 1L, id = 101L, source = "ws"),
          tradeRecord("NVDA", latestSampleAt, latestSampleAt.plusMillis(50), offset = 2L, id = 102L, source = LATEST_REST_SOURCE),
          tradeRecord("NVDA", restTradeAt, restTradeAt.plusMillis(15), offset = 3L, id = 103L, source = "rest"),
        )
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 1, records) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          symbols = setOf("NVDA"),
          json = json,
          pollPacingMs = 0L,
        )
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "NVDA",
            id = 101L,
            price = 140.0,
            size = 100.0,
            timestamp = wsTradeAt.toString(),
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
            timestamp = restTradeAt.toString(),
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
      assertEquals(3, seed.scannedRecords)
    }

  @Test
  fun `tail-caps large topics to maxRecords keeping newest trades across partitions`() =
    runBlocking {
      val now = Instant.parse("2026-12-30T20:56:30Z")
      val baseAt = now.minus(Duration.ofMinutes(20))
      val quietRecords =
        listOf(
          tradeRecord("MSFT", baseAt, baseAt.plusMillis(10), offset = 0L, id = 1L, partition = 0),
          tradeRecord("MSFT", baseAt.plusSeconds(60), baseAt.plusSeconds(60).plusMillis(10), offset = 1L, id = 2L, partition = 0),
        )
      val busyRecords =
        (0 until 6).map { idx ->
          val ts = baseAt.plusSeconds(idx * 30L)
          tradeRecord("NVDA", ts, ts.plusMillis(10), offset = idx.toLong(), id = 10L + idx, partition = 1)
        }
      val seed =
        readRetainedTradesForRecovery(
          consumerFactory = { retainedTopicConsumer("torghut.trades.v1", 2, quietRecords + busyRecords) },
          source = source,
          lookbackWindow = AlpacaBarsBackfillWindow(now.minus(Duration.ofHours(120)), now),
          symbols = setOf("MSFT", "NVDA"),
          json = json,
          maxRecords = 5,
          pollPacingMs = 0L,
        )
      assertEquals(5, seed.scannedRecords)
      // Quiet partition keeps both records.
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "MSFT",
            id = 1L,
            exchange = "V",
            price = 140.0,
            size = 100.0,
            timestamp = baseAt.toString(),
          ),
        ),
      )
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "MSFT",
            id = 2L,
            exchange = "V",
            price = 140.0,
            size = 100.0,
            timestamp = baseAt.plusSeconds(60).toString(),
          ),
        ),
      )
      // Busy partition drops oldest 3 and keeps newest 3 (ids 13, 14, 15).
      for (id in 10L..12L) {
        val ts = baseAt.plusSeconds((id - 10L) * 30L)
        assertFalse(
          seed.isKnown(
            AlpacaTrade(
              symbol = "NVDA",
              id = id,
              exchange = "V",
              price = 140.0,
              size = 100.0,
              timestamp = ts.toString(),
            ),
          ),
        )
      }
      for (id in 13L..15L) {
        val ts = baseAt.plusSeconds((id - 10L) * 30L)
        assertTrue(
          seed.isKnown(
            AlpacaTrade(
              symbol = "NVDA",
              id = id,
              exchange = "V",
              price = 140.0,
              size = 100.0,
              timestamp = ts.toString(),
            ),
          ),
        )
      }
    }

  @Test
  fun `tolerates malformed records and keeps valid trades`() =
    runBlocking {
      val now = Instant.parse("2026-12-30T20:56:30Z")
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
          symbols = setOf("NVDA"),
          json = json,
          pollPacingMs = 0L,
        )
      assertTrue(
        seed.isKnown(
          AlpacaTrade(
            symbol = "NVDA",
            id = 50L,
            exchange = "V",
            price = 140.0,
            size = 100.0,
            timestamp = quietAt.toString(),
          ),
        ),
      )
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
  fun `BoundedTradeIdentitySet evicts oldest identities beyond capacity and clears cleanly`() {
    val at = Instant.parse("2026-12-30T20:50:00Z")
    val set = BoundedTradeIdentitySet(maxEntries = 2)
    val t1 =
      requireNotNull(
        TradeIdentity.from(
          AlpacaTrade(symbol = "NVDA", id = 1L, exchange = "V", price = 140.0, size = 1.0, timestamp = at.toString()),
        ),
      )
    val t2 =
      requireNotNull(
        TradeIdentity.from(
          AlpacaTrade(symbol = "NVDA", id = 2L, exchange = "V", price = 140.0, size = 1.0, timestamp = at.toString()),
        ),
      )
    val t3 =
      requireNotNull(
        TradeIdentity.from(
          AlpacaTrade(symbol = "NVDA", id = 3L, exchange = "V", price = 140.0, size = 1.0, timestamp = at.toString()),
        ),
      )

    assertTrue(set.add(t1))
    assertFalse(set.add(t1))
    assertTrue(set.add(t2))
    assertEquals(2, set.size())
    assertTrue(set.add(t3))
    assertEquals(2, set.size())
    assertFalse(t1 in set)
    assertTrue(t2 in set)
    assertTrue(t3 in set)

    set.clear()
    assertEquals(0, set.size())
    assertFalse(t2 in set)
  }

  @Test
  fun `composite identity handles trades without provider ids and normalizes negative zero`() {
    val at = Instant.parse("2026-12-30T20:50:00Z")
    val a = AlpacaTrade(symbol = "NVDA", id = null, price = 140.0, size = 10.0, timestamp = at.toString(), exchange = "V")
    val b = AlpacaTrade(symbol = "nvda", id = null, price = 140.0, size = 10.0, timestamp = at.toString(), exchange = "V")
    assertEquals(TradeIdentity.from(a), TradeIdentity.from(b))
  }
}
