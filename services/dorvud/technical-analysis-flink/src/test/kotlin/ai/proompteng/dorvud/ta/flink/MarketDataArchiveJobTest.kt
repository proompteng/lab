package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.ta.stream.AlpacaBarPayload
import ai.proompteng.dorvud.ta.stream.QuotePayload
import ai.proompteng.dorvud.ta.stream.TradePayload
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment
import org.apache.flink.streaming.api.graph.StreamGraphHasherV2
import org.apache.flink.streaming.runtime.partitioner.KeyGroupStreamPartitioner
import org.apache.kafka.clients.consumer.OffsetResetStrategy
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.util.HexFormat
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue

private const val SIP_SHADOW_ID = "torghut-core-equity-sip-v1"
private const val SIP_SHADOW_HASH = "89de937a84155ab0cffdfbc5687edf0ace82f68dcd07ffcdc724c58efb28960b"
private const val SIP_SHADOW_BARS = "bayn.market-data.sip.bars.1m.v1"
private const val SIP_SHADOW_QUOTES = "bayn.market-data.sip.quotes.v1"
private const val SIP_SHADOW_TRADES = "bayn.market-data.sip.trades.v1"

class MarketDataArchiveJobTest {
  private val observationSymbols = setOf("DBC", "EFA", "IEF", "SPY", "VNQ")
  private val observationUniverse =
    ArchiveUniverse("cross-asset-taa-v1", symbolHash(observationSymbols), observationSymbols)
  private val coreSymbols = setOf("AMD", "AVGO", "COHR", "CRDO", "LITE", "MRVL", "MU", "NVDA", "SNDK", "WDC")
  private val coreUniverse = ArchiveUniverse("torghut-core-equity-v1", symbolHash(coreSymbols), coreSymbols)
  private val routes =
    mapOf(
      "torghut.bars.1m.v1" to ArchiveRoute("sip", coreUniverse),
      "torghut.quotes.v1" to ArchiveRoute("sip", coreUniverse, ArchiveRecordKind.Quote),
      "torghut.trades.v1" to ArchiveRoute("sip", coreUniverse, ArchiveRecordKind.Trade),
      "bayn.market-data.delayed-sip.bars.1m.v1" to ArchiveRoute("delayed_sip", observationUniverse),
      "bayn.market-data.delayed-sip.quotes.v1" to
        ArchiveRoute("delayed_sip", observationUniverse, ArchiveRecordKind.Quote),
      "bayn.market-data.delayed-sip.trades.v1" to
        ArchiveRoute("delayed_sip", observationUniverse, ArchiveRecordKind.Trade),
      "bayn.market-data.overnight.bars.1m.v1" to ArchiveRoute("overnight", observationUniverse),
    )

  // The same 46 equities and 27 ETFs as the Wave 4H audit and the Wave 7B forwarder.
  private val sipSymbols =
    (
      "AAPL,ALAB,AMAT,AMD,AMZN,ANET,APP,ARM,ASML,AVGO,CEG,COHR,COIN,CRDO,CRWD,GEV,GOOGL,HOOD,INTC,KLAC,LITE,LRCX," +
        "META,MRVL,MSFT,MSTR,MU,NET,NFLX,NOW,NVDA,ORCL,PANW,PLTR,SHOP,SMCI,SNDK,SNOW,SOFI,SPOT,TSLA,TSM,UBER,VRT,VST,WDC," +
        "DBC,EEM,EFA,GLD,HYG,IEF,IWM,LQD,QQQ,SHY,SLV,SMH,SPY,TLT,USO,VNQ,XLB,XLC,XLE,XLF,XLI,XLK,XLP,XLRE,XLU,XLV,XLY"
    ).split(",").sorted()
  private val sipShadowEnv =
    mapOf(
      "ARCHIVE_SIP_SHADOW_UNIVERSE_ID" to SIP_SHADOW_ID,
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOLS" to sipSymbols.joinToString(","),
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOL_HASH" to SIP_SHADOW_HASH,
      "ARCHIVE_SIP_SHADOW_BARS_TOPIC" to SIP_SHADOW_BARS,
      "ARCHIVE_SIP_SHADOW_QUOTES_TOPIC" to SIP_SHADOW_QUOTES,
      "ARCHIVE_SIP_SHADOW_TRADES_TOPIC" to SIP_SHADOW_TRADES,
    )

  @Test
  fun `adding features retains raw source and sink savepoint identities`() {
    fun hashes(
      features: Boolean,
      technical: Boolean = false,
    ): Map<String, String> {
      val environment = StreamExecutionEnvironment.getExecutionEnvironment()
      val variables = validEnvironment() + if (features) mapOf("ARCHIVE_FEATURES_TOPIC" to "torghut.market-features.v1") else emptyMap()
      configureMarketDataArchiveJob(
        environment,
        MarketDataArchiveConfig.fromEnv(variables).copy(
          technicalFeaturesTopic = if (technical) "torghut.technical-features.v1" else null,
        ),
      )
      val graph = environment.streamGraph
      val hashes = StreamGraphHasherV2().traverseStreamGraphAndGenerateHashes(graph)
      return graph.streamNodes
        .filter { it.operatorName == "Source: market-data-bars-source" || it.operatorName.endsWith(": Writer") }
        .associate { it.operatorName to hashes.getValue(it.id).contentToString() }
    }
    val existing = hashes(false)
    val extended = hashes(true)
    val technical = hashes(true, true)
    extended.forEach { (name, hash) -> assertEquals(hash, technical[name], "technical archive preserves: $name") }
    assertEquals(4, existing.size)
    assertTrue(extended.size > existing.size)
    existing.forEach { (name, hash) -> assertEquals(hash, extended[name], "savepoint operator: $name") }
  }

  @Test
  fun `raw archive operators retain the deployed savepoint identities`() {
    val expected =
      mapOf(
        "Source: market-data-bars-source" to "d618a97df21bbd4bb61c79cdeca965b4",
        "signal-intraday-bars-archive: Writer" to "b44d1e67369ec08bf6e68aa027449b4b",
        "signal-intraday-quotes-archive: Writer" to "e9779db5592ff21254bf256adf667700",
        "signal-intraday-trades-archive: Writer" to "e8d2cf76684903e35fd2637619d8c5be",
      )
    for (variables in listOf(validEnvironment(), iexEnvironment(), iexEnvironment() + sipShadowEnv)) {
      val environment = StreamExecutionEnvironment.getExecutionEnvironment()
      configureMarketDataArchiveJob(environment, MarketDataArchiveConfig.fromEnv(variables))
      val graph = environment.streamGraph
      val hashes = StreamGraphHasherV2().traverseStreamGraphAndGenerateHashes(graph)
      expected.forEach { (name, hash) ->
        val node = graph.streamNodes.single { it.operatorName == name }
        assertEquals(hash, HexFormat.of().formatHex(hashes.getValue(node.id)), "deployed savepoint operator: $name")
      }
    }
  }

  @Test
  fun `decodes enriched bars with source-offset lineage and cross-feed separation`() {
    val sip =
      decodeArchiveBar(
        record("torghut.bars.1m.v1", envelope("sip", "real_time_consolidated", symbol = "NVDA")),
        routes,
      )
    val delayed =
      decodeArchiveBar(
        record(
          "bayn.market-data.delayed-sip.bars.1m.v1",
          envelope("delayed_sip", "delayed_15m_consolidated"),
          partition = 2,
          offset = 42,
        ),
        routes,
      )
    val overnight =
      decodeArchiveBar(
        record("bayn.market-data.overnight.bars.1m.v1", envelope("overnight", "derived", session = "overnight")),
        routes,
      )

    assertEquals("sip", sip.feed)
    assertEquals("torghut-core-equity-v1", sip.universeId)
    assertEquals(coreUniverse.symbolHash, sip.universeSymbolHash)
    assertEquals("bars", sip.channel)
    assertEquals("delayed_sip", delayed.feed)
    assertEquals("cross-asset-taa-v1", delayed.universeId)
    assertEquals(observationUniverse.symbolHash, delayed.universeSymbolHash)
    assertEquals(2, delayed.sourcePartition)
    assertEquals(42, delayed.sourceOffset)
    assertEquals("overnight", overnight.feed)
    assertEquals("overnight", overnight.marketSession)
    assertEquals(3, setOf(sip.feed, delayed.feed, overnight.feed).size)
  }

  @Test
  fun `rejects topic-feed mismatch metadata drift and invalid prices`() {
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record("torghut.bars.1m.v1", envelope("overnight", "derived", symbol = "NVDA")),
        routes,
      )
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record("bayn.market-data.overnight.bars.1m.v1", envelope("overnight", "indicative_real_time")),
        routes,
      )
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record("torghut.bars.1m.v1", envelope("sip", "real_time_consolidated", high = 99.0, symbol = "NVDA")),
        routes,
      )
    }
  }

  @Test
  fun `rejects bars outside the configured universe and invalid Kafka lineage`() {
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record("torghut.bars.1m.v1", envelope("sip", "real_time_consolidated", symbol = "SPY")),
        routes,
      )
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record(
          "bayn.market-data.delayed-sip.bars.1m.v1",
          envelope("delayed_sip", "delayed_15m_consolidated", symbol = "NVDA"),
        ),
        routes,
      )
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveBar(
        record(
          "torghut.bars.1m.v1",
          envelope("sip", "real_time_consolidated", symbol = "NVDA"),
          offset = -1,
        ),
        routes,
      )
    }
  }

  @Test
  fun `same Kafka record decodes deterministically for at-least-once replay`() {
    val record =
      record(
        "bayn.market-data.delayed-sip.bars.1m.v1",
        envelope("delayed_sip", "delayed_15m_consolidated"),
        partition = 1,
        offset = 99,
      )

    assertEquals(decodeArchiveBar(record, routes), decodeArchiveBar(record, routes))
  }

  @Test
  fun `decodes quote and trade lineage without inventing an NBBO feed`() {
    val quote =
      decodeArchiveQuote(
        quoteRecord(
          "torghut.quotes.v1",
          quoteEnvelope("sip", "real_time_consolidated", symbol = "NVDA"),
          partition = 1,
          offset = 20,
        ),
        routes,
      )
    val trade =
      decodeArchiveTrade(
        tradeRecord(
          "bayn.market-data.delayed-sip.trades.v1",
          tradeEnvelope("delayed_sip", "delayed_15m_consolidated"),
          partition = 2,
          offset = 21,
        ),
        routes,
      )

    assertEquals("sip", quote.feed)
    assertEquals("real_time_consolidated", quote.delayClass)
    assertEquals(100.0, quote.bidPrice)
    assertEquals(100.1, quote.askPrice)
    assertEquals(1, quote.sourcePartition)
    assertEquals(20, quote.sourceOffset)
    assertEquals("delayed_sip", trade.feed)
    assertEquals("delayed_15m_consolidated", trade.delayClass)
    assertEquals(100.05, trade.price)
    assertEquals(2, trade.sourcePartition)
    assertEquals(21, trade.sourceOffset)
  }

  @Test
  fun `retains withdrawn quote sides with their original source lineage`() {
    listOf(279.67 to 0.0, 0.0 to 279.67, 0.0 to 0.0).forEach { (bid, ask) ->
      val quote =
        decodeArchiveQuote(
          quoteRecord(
            "torghut.quotes.v1",
            quoteEnvelope(
              "sip",
              "real_time_consolidated",
              bidPrice = bid,
              askPrice = ask,
              bidSize = if (bid == 0.0) 0.0 else 480.0,
              askSize = if (ask == 0.0) 0.0 else 480.0,
              symbol = "NVDA",
            ),
            partition = 4,
            offset = 87886365,
          ),
          routes,
        )
      assertEquals(bid, quote.bidPrice)
      assertEquals(ask, quote.askPrice)
      assertEquals("torghut.quotes.v1", quote.sourceTopic)
      assertEquals(4, quote.sourcePartition)
      assertEquals(87886365, quote.sourceOffset)
    }
  }

  @Test
  fun `rejects negative or crossed quote prices invalid trades and channel-topic mismatches`() {
    listOf(-1.0 to 100.0, 100.0 to -1.0, 101.0 to 100.0, 0.0 to 100.0, 100.0 to 0.0).forEach { (bid, ask) ->
      assertFailsWith<IllegalArgumentException> {
        decodeArchiveQuote(
          quoteRecord(
            "torghut.quotes.v1",
            quoteEnvelope("sip", "real_time_consolidated", bidPrice = bid, askPrice = ask, symbol = "NVDA"),
          ),
          routes,
        )
      }
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveTrade(
        tradeRecord(
          "bayn.market-data.delayed-sip.trades.v1",
          tradeEnvelope("delayed_sip", "delayed_15m_consolidated", size = 0.0),
        ),
        routes,
      )
    }
    assertFailsWith<IllegalArgumentException> {
      decodeArchiveQuote(
        quoteRecord(
          "torghut.quotes.v1",
          quoteEnvelope("sip", "real_time_consolidated", channel = "trades", symbol = "NVDA"),
        ),
        routes,
      )
    }
  }

  @Test
  fun `quote recovery requires complete original records and binds the existing route`() {
    val range = QuoteArchiveRecoveryRange("torghut.quotes.v1", 4, 87886364, 87886366)
    val record =
      quoteRecord(
        range.topic,
        quoteEnvelope("sip", "real_time_consolidated", bidPrice = 279.67, askPrice = 0.0, askSize = 0.0, symbol = "NVDA"),
        partition = range.partition,
        offset = range.firstOffset,
      )
    val records = listOf(record, record.copy(offset = range.firstOffset + 1))
    val (manifest, quotes) = quoteArchiveRecoveryPlan(range, routes, records)
    assertEquals(listOf(87886364L, 87886365L), manifest.records.map { it.offset })
    assertEquals(records.map { it.offset }, quotes.map { it.sourceOffset })
    assertEquals(listOf(0.0, 0.0), quotes.map { it.askPrice })
    assertEquals(listOf(0.0, 0.0), quotes.map { it.askSize })
    assertEquals("sip", manifest.feed)
    assertEquals(coreUniverse.symbolHash, manifest.universeSymbolHash)
    val hash = quoteArchiveRecoveryHash(manifest)
    assertEquals(hash, quoteArchiveRecoveryHash(quoteArchiveRecoveryPlan(range, routes, records).first))
    assertTrue(hash != quoteArchiveRecoveryHash(manifest.copy(universeId = "other-universe")))
    assertTrue(hash != quoteArchiveRecoveryHash(manifest.copy(records = manifest.records.reversed())))
    listOf(
      records.dropLast(1),
      records.reversed(),
      listOf(record, record),
      records.map { it.copy(partition = 5) },
      records.map { it.copy(value = "{}") },
    ).forEach { changed ->
      assertFailsWith<IllegalArgumentException> { quoteArchiveRecoveryPlan(range, routes, changed) }
    }
    val changed = records.map { it.copy(value = it.value.replace("279.67", "279.68")) }
    assertTrue(hash != quoteArchiveRecoveryHash(quoteArchiveRecoveryPlan(range, routes, changed).first))
    assertFailsWith<IllegalArgumentException> { quoteArchiveRecoveryPlan(range, emptyMap(), records) }
    assertFailsWith<IllegalArgumentException> { QuoteArchiveRecoveryRange(range.topic, -1, 0, 1) }
    assertFailsWith<IllegalArgumentException> { QuoteArchiveRecoveryRange(range.topic, 4, -1, 1) }
    assertFailsWith<IllegalArgumentException> { QuoteArchiveRecoveryRange(range.topic, 4, 1, 1) }
    assertFailsWith<IllegalArgumentException> { QuoteArchiveRecoveryRange(range.topic, 4, 0, 10001) }
  }

  @Test
  fun `archive configuration rejects duplicate topics and unbounded values`() {
    val valid = validEnvironment()
    val config = MarketDataArchiveConfig.fromEnv(valid + ("ARCHIVE_PARALLELISM" to "16"))
    assertEquals(7, config.routes.size)
    assertEquals(coreUniverse, config.routes.getValue("torghut.bars.1m.v1").universe)
    assertEquals(
      observationUniverse,
      config.routes.getValue("bayn.market-data.delayed-sip.bars.1m.v1").universe,
    )
    assertEquals(1_000, config.clickhouseBatchSize)
    assertEquals("signal_publisher", config.clickhouseUsername)
    assertEquals(OffsetResetStrategy.LATEST, config.offsetResetStrategy)
    assertEquals(16, config.parallelism)

    assertFailsWith<IllegalStateException> {
      MarketDataArchiveConfig.fromEnv(
        valid + ("ARCHIVE_DELAYED_SIP_QUOTES_TOPIC" to "torghut.bars.1m.v1"),
      )
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid - "ARCHIVE_DELAYED_SIP_TRADES_TOPIC")
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid + ("ARCHIVE_CLICKHOUSE_BATCH_SIZE" to "10001"))
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid + ("ARCHIVE_PARALLELISM" to "17"))
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid + ("ARCHIVE_OFFSET_RESET" to "middle"))
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid - "ARCHIVE_KAFKA_PASSWORD")
    }
    assertFailsWith<IllegalStateException> {
      MarketDataArchiveConfig.fromEnv(valid - "ARCHIVE_CLICKHOUSE_PASSWORD")
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid + ("UNIVERSE_SYMBOL_HASH" to "0".repeat(64)))
    }
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(valid + ("ARCHIVE_CORE_UNIVERSE_SYMBOL_HASH" to "0".repeat(64)))
    }
  }

  @Test
  fun `leaving shadow unset preserves both IEX route contracts`() {
    val enriched = MarketDataArchiveConfig.fromEnv(iexEnvironment())
    val expectedIexRoutes = routes.mapValues { (_, route) -> if (route.feed == "sip") route.copy(feed = "iex") else route }
    assertEquals(expectedIexRoutes, enriched.routes)

    val legacy =
      MarketDataArchiveConfig.fromEnv(
        iexEnvironment()
          .minus(
            listOf(
              "ARCHIVE_CORE_FEED",
              "ARCHIVE_CORE_BARS_TOPIC",
              "ARCHIVE_CORE_QUOTES_TOPIC",
              "ARCHIVE_CORE_TRADES_TOPIC",
              "ARCHIVE_DELAYED_SIP_QUOTES_TOPIC",
              "ARCHIVE_DELAYED_SIP_TRADES_TOPIC",
            ),
          ).plus("ARCHIVE_IEX_BARS_TOPIC" to "torghut.bars.1m.v1"),
      )
    assertEquals(enriched.copy(routes = expectedIexRoutes.filterValues { it.kind == ArchiveRecordKind.Bar }), legacy)
  }

  @Test
  fun `rejects missing or blank shadow configuration and invalid universe metadata`() {
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(iexEnvironment() + sipShadowEnv.mapValues { "" })
    }
    for (key in sipShadowEnv.keys) {
      for (shadow in listOf(sipShadowEnv - key, sipShadowEnv + (key to " "))) {
        val error = assertFailsWith<IllegalArgumentException> { MarketDataArchiveConfig.fromEnv(iexEnvironment() + shadow) }
        assertContains(error.message.orEmpty(), key)
      }
    }

    val configured = iexEnvironment() + sipShadowEnv
    for ((key, value) in listOf(
      "ARCHIVE_SIP_SHADOW_UNIVERSE_ID" to "Invalid-ID",
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOLS" to "AAPL,AAPL",
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOLS" to sipSymbols.reversed().joinToString(","),
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOLS" to sipSymbols.joinToString(",").lowercase(),
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOLS" to sipSymbols.joinToString(",") + ",",
      "ARCHIVE_SIP_SHADOW_UNIVERSE_SYMBOL_HASH" to "0".repeat(64),
    )) {
      val error = assertFailsWith<IllegalArgumentException> { MarketDataArchiveConfig.fromEnv(configured + (key to value)) }
      assertContains(error.message.orEmpty(), key)
    }
  }

  @Test
  fun `rejects shadow topic collisions and concurrent SIP core`() {
    val coreSip = assertFailsWith<IllegalArgumentException> { MarketDataArchiveConfig.fromEnv(validEnvironment() + sipShadowEnv) }
    assertContains(coreSip.message.orEmpty(), "ARCHIVE_CORE_FEED=sip")

    val optionalTopics =
      mapOf(
        "ARCHIVE_FEATURES_TOPIC" to "torghut.market-features.v1",
        "ARCHIVE_TECHNICAL_FEATURES_TOPIC" to "torghut.technical-features.v1",
        "ARCHIVE_CRYPTO_TOPIC" to "dorvud.crypto.v1",
        "ARCHIVE_CRYPTO_FEATURES_TOPIC" to "dorvud.crypto-features.v1",
        "ARCHIVE_WEBULL_TOPIC" to "dorvud.webull.raw.v1",
      )
    val configured = iexEnvironment() + sipShadowEnv + optionalTopics + ("ARCHIVE_CRYPTO_SYMBOLS" to "BTC/USD")
    val reservedTopics = routes.keys + optionalTopics.values + listOf(SIP_SHADOW_BARS, SIP_SHADOW_TRADES)
    for (topic in reservedTopics) {
      val error =
        assertFailsWith<IllegalArgumentException> {
          MarketDataArchiveConfig.fromEnv(configured + ("ARCHIVE_SIP_SHADOW_QUOTES_TOPIC" to topic))
        }
      assertContains(error.message.orEmpty(), topic)
    }
  }

  @Test
  fun `archives Wave 7B SIP wire records alongside live IEX routes`() {
    assertEquals(73, sipSymbols.size)
    assertEquals(SIP_SHADOW_HASH, canonicalSymbolHash(sipSymbols))
    val config = MarketDataArchiveConfig.fromEnv(iexEnvironment() + sipShadowEnv)
    val inputs = sipShadowRecords()
    val (barRecord, quoteRecord, tradeRecord) = inputs
    assertEquals(10, config.routes.size)
    assertEquals(
      MarketDataArchiveConfig.fromEnv(iexEnvironment()),
      config.copy(routes = config.routes - inputs.map { it.topic }),
    )
    val universe = ArchiveUniverse(SIP_SHADOW_ID, SIP_SHADOW_HASH, sipSymbols.toSet())
    for ((input, kind) in inputs.zip(listOf(ArchiveRecordKind.Bar, ArchiveRecordKind.Quote, ArchiveRecordKind.Trade))) {
      assertEquals(ArchiveRoute("sip", universe, kind, sipShadow = true), config.routes.getValue(input.topic))
    }

    val bar = decodeArchiveBar(barRecord, config.routes)
    val quote = decodeArchiveQuote(quoteRecord, config.routes)
    val trade = decodeArchiveTrade(tradeRecord, config.routes)
    assertEquals(listOf("sip", "sip", "sip"), listOf(bar.feed, quote.feed, trade.feed))
    assertEquals(listOf(SIP_SHADOW_ID, SIP_SHADOW_ID, SIP_SHADOW_ID), listOf(bar.universeId, quote.universeId, trade.universeId))
    assertEquals(
      listOf(SIP_SHADOW_HASH, SIP_SHADOW_HASH, SIP_SHADOW_HASH),
      listOf(bar.universeSymbolHash, quote.universeSymbolHash, trade.universeSymbolHash),
    )
    assertEquals(List(3) { "real_time_consolidated" }, listOf(bar.delayClass, quote.delayClass, trade.delayClass))
    assertEquals(List(3) { "AAPL" }, listOf(bar.symbol, quote.symbol, trade.symbol))
    assertEquals(
      listOf(SIP_SHADOW_BARS, SIP_SHADOW_QUOTES, SIP_SHADOW_TRADES),
      listOf(bar.sourceTopic, quote.sourceTopic, trade.sourceTopic),
    )

    val iex = decodeArchiveBar(record("torghut.bars.1m.v1", envelope("iex", "real_time_exchange_only", symbol = "NVDA")), config.routes)
    assertEquals("iex", iex.feed)
    assertEquals(coreUniverse.id, iex.universeId)
  }

  @Test
  fun `decodes rest updatedBars correction envelope into archive bar record`() {
    val iexRoutes = routes.mapValues { (_, route) -> if (route.feed == "sip") route.copy(feed = "iex") else route }
    val eventTime = Instant.parse("2026-12-30T14:35:00Z")
    val ingestTime = Instant.parse("2026-12-30T14:36:35Z")
    val wire =
      """
      {
        "ingestTs":"$ingestTime",
        "eventTs":"$eventTime",
        "feed":"iex",
        "channel":"updatedBars",
        "symbol":"SNDK",
        "seq":2,
        "payload":{"T":"u","S":"SNDK","o":86.89,"h":87.08,"l":86.34,"c":86.98,"v":24172.0,"vw":86.674842,"n":313,"t":"$eventTime"},
        "isFinal":true,
        "source":"rest",
        "version":2,
        "provider":"alpaca",
        "marketSession":"regular",
        "delayClass":"real_time_exchange_only"
      }
      """.trimIndent()
    val decoded = decodeArchiveBar(ArchiveKafkaRecord("torghut.bars.1m.v1", 0, 123, wire), iexRoutes)
    assertEquals("iex", decoded.feed)
    assertEquals("updatedBars", decoded.channel)
    assertEquals("SNDK", decoded.symbol)
    assertEquals(eventTime, decoded.eventTime)
    assertEquals(ingestTime, decoded.ingestionTime)
    assertTrue(decoded.final)
    assertEquals(86.98, decoded.close)
    assertEquals(24172.0, decoded.volume)
    assertEquals(313L, decoded.tradeCount)
  }

  @Test
  fun `rejects spoofed or missing SIP provenance across all record kinds`() {
    val shadowRoutes = MarketDataArchiveConfig.fromEnv(iexEnvironment() + sipShadowEnv).routes
    val invalidFields =
      listOf(
        Triple("feed", JsonPrimitive("iex"), "feed does not match"),
        Triple("delay_class", JsonPrimitive("real_time_exchange_only"), "delayClass does not match"),
        Triple("delay_class", null, "delay_class"),
        Triple("symbol", JsonPrimitive("ZZZZ"), "outside the configured universe"),
        Triple("universe_id", JsonPrimitive(coreUniverse.id), "universe_id"),
        Triple("universe_id", null, "universe_id"),
        Triple("universe_symbol_hash", JsonPrimitive(coreUniverse.symbolHash), "universe_symbol_hash"),
        Triple("universe_symbol_hash", null, "universe_symbol_hash"),
        Triple("delayClass", JsonPrimitive("real_time_consolidated"), "delayClass"),
      )
    for (record in sipShadowRecords()) {
      for ((field, value, message) in invalidFields) {
        val wire = Json.parseToJsonElement(record.value).jsonObject
        val input = record.copy(value = JsonObject(if (value == null) wire - field else wire + (field to value)).toString())
        val error =
          assertFailsWith<IllegalArgumentException>("${record.topic}: $field") {
            when (shadowRoutes.getValue(record.topic).kind) {
              ArchiveRecordKind.Bar -> decodeArchiveBar(input, shadowRoutes)
              ArchiveRecordKind.Quote -> decodeArchiveQuote(input, shadowRoutes)
              ArchiveRecordKind.Trade -> decodeArchiveTrade(input, shadowRoutes)
            }
          }
        assertContains(error.message.orEmpty(), message)
      }
    }
  }

  @Test
  fun `partitions every archive stream by Kafka lineage before synchronous ClickHouse writes`() {
    val environment = StreamExecutionEnvironment.getExecutionEnvironment()
    configureMarketDataArchiveJob(environment, MarketDataArchiveConfig.fromEnv(validEnvironment()))

    val graph = environment.streamGraph
    val archiveSinks = graph.streamNodes.filter { node -> node.operatorName.endsWith(": Writer") }

    assertEquals(3, archiveSinks.size)
    archiveSinks.forEach { sink ->
      assertIs<KeyGroupStreamPartitioner<*, *>>(sink.inEdges.single().partitioner)
    }
  }

  @Test
  fun `retained quote recovery admits bounded ten thousand row batches`() {
    val config =
      MarketDataArchiveConfig.fromEnv(validEnvironment() + ("ARCHIVE_CLICKHOUSE_BATCH_SIZE" to "10000"))
    assertEquals(10_000, config.clickhouseBatchSize)
    assertFailsWith<IllegalArgumentException> {
      MarketDataArchiveConfig.fromEnv(validEnvironment() + ("ARCHIVE_CLICKHOUSE_BATCH_SIZE" to "10001"))
    }
  }

  internal fun validEnvironment(): Map<String, String> =
    mapOf(
      "ARCHIVE_CORE_FEED" to "sip",
      "ARCHIVE_CORE_BARS_TOPIC" to "torghut.bars.1m.v1",
      "ARCHIVE_CORE_QUOTES_TOPIC" to "torghut.quotes.v1",
      "ARCHIVE_CORE_TRADES_TOPIC" to "torghut.trades.v1",
      "ARCHIVE_DELAYED_SIP_BARS_TOPIC" to "bayn.market-data.delayed-sip.bars.1m.v1",
      "ARCHIVE_DELAYED_SIP_QUOTES_TOPIC" to "bayn.market-data.delayed-sip.quotes.v1",
      "ARCHIVE_DELAYED_SIP_TRADES_TOPIC" to "bayn.market-data.delayed-sip.trades.v1",
      "ARCHIVE_OVERNIGHT_BARS_TOPIC" to "bayn.market-data.overnight.bars.1m.v1",
      "ARCHIVE_CLICKHOUSE_URL" to "jdbc:clickhouse://clickhouse:8123/signal",
      "ARCHIVE_CLICKHOUSE_PASSWORD" to "clickhouse-password",
      "ARCHIVE_KAFKA_PASSWORD" to "password",
      "ARCHIVE_OFFSET_RESET" to "latest",
      "ARCHIVE_CORE_UNIVERSE_ID" to coreUniverse.id,
      "ARCHIVE_CORE_UNIVERSE_SYMBOLS" to coreUniverse.symbols.sorted().joinToString(","),
      "ARCHIVE_CORE_UNIVERSE_SYMBOL_HASH" to coreUniverse.symbolHash,
      "UNIVERSE_ID" to observationUniverse.id,
      "UNIVERSE_SYMBOLS" to observationUniverse.symbols.sorted().joinToString(","),
      "UNIVERSE_SYMBOL_HASH" to observationUniverse.symbolHash,
    )

  private fun iexEnvironment(): Map<String, String> = validEnvironment() + ("ARCHIVE_CORE_FEED" to "iex")

  private fun sipShadowRecords(): List<ArchiveKafkaRecord> =
    listOf(
      record(SIP_SHADOW_BARS, envelope("sip", "real_time_consolidated", symbol = "AAPL")),
      quoteRecord(SIP_SHADOW_QUOTES, quoteEnvelope("sip", "real_time_consolidated", symbol = "AAPL")),
      tradeRecord(SIP_SHADOW_TRADES, tradeEnvelope("sip", "real_time_consolidated", symbol = "AAPL")),
    ).map { record ->
      val wire = Json.parseToJsonElement(record.value).jsonObject
      // Wave 7B replaces delayClass on the SIP wire and adds the two universe fields.
      record.copy(
        value =
          JsonObject(
            wire - "delayClass" +
              mapOf(
                "delay_class" to wire.getValue("delayClass"),
                "universe_id" to JsonPrimitive(SIP_SHADOW_ID),
                "universe_symbol_hash" to JsonPrimitive(SIP_SHADOW_HASH),
              ),
          ).toString(),
      )
    }

  private fun record(
    topic: String,
    envelope: Envelope<AlpacaBarPayload>,
    partition: Int = 0,
    offset: Long = 1,
  ): ArchiveKafkaRecord =
    ArchiveKafkaRecord(
      topic = topic,
      partition = partition,
      offset = offset,
      value = Json.encodeToString(envelope),
    )

  private fun quoteRecord(
    topic: String,
    envelope: Envelope<QuotePayload>,
    partition: Int = 0,
    offset: Long = 1,
  ): ArchiveKafkaRecord = ArchiveKafkaRecord(topic, partition, offset, Json.encodeToString(envelope))

  private fun tradeRecord(
    topic: String,
    envelope: Envelope<TradePayload>,
    partition: Int = 0,
    offset: Long = 1,
  ): ArchiveKafkaRecord = ArchiveKafkaRecord(topic, partition, offset, Json.encodeToString(envelope))

  private fun envelope(
    feed: String,
    delayClass: String,
    session: String = "regular",
    high: Double = 101.0,
    symbol: String = "SPY",
  ): Envelope<AlpacaBarPayload> {
    val eventTime = Instant.parse("2026-07-21T14:00:00Z")
    return Envelope(
      ingestTs = eventTime.plusSeconds(1),
      eventTs = eventTime,
      feed = feed,
      channel = "bars",
      symbol = symbol,
      seq = 1,
      payload =
        AlpacaBarPayload(
          open = 100.0,
          high = high,
          low = 99.0,
          close = 100.5,
          volume = 1000.0,
          vwap = 100.2,
          tradeCount = 10,
          timestamp = eventTime.toString(),
        ),
      provider = "alpaca",
      marketSession = session,
      delayClass = delayClass,
      version = 2,
    )
  }

  private fun quoteEnvelope(
    feed: String,
    delayClass: String,
    channel: String = "quotes",
    symbol: String = "SPY",
    bidPrice: Double = 100.0,
    askPrice: Double = 100.1,
    bidSize: Double = 20.0,
    askSize: Double = 30.0,
  ): Envelope<QuotePayload> {
    val eventTime = Instant.parse("2026-07-21T14:00:00Z")
    return Envelope(
      ingestTs = eventTime.plusSeconds(1),
      eventTs = eventTime,
      feed = feed,
      channel = channel,
      symbol = symbol,
      seq = 2,
      payload = QuotePayload(bp = bidPrice, bs = bidSize, ap = askPrice, `as` = askSize, t = eventTime),
      provider = "alpaca",
      marketSession = "regular",
      delayClass = delayClass,
      version = 2,
    )
  }

  private fun tradeEnvelope(
    feed: String,
    delayClass: String,
    symbol: String = "SPY",
    size: Double = 10.0,
  ): Envelope<TradePayload> {
    val eventTime = Instant.parse("2026-07-21T14:00:00Z")
    return Envelope(
      ingestTs = eventTime.plusSeconds(1),
      eventTs = eventTime,
      feed = feed,
      channel = "trades",
      symbol = symbol,
      seq = 3,
      payload = TradePayload(p = 100.05, s = size, t = eventTime),
      provider = "alpaca",
      marketSession = "regular",
      delayClass = delayClass,
      version = 2,
    )
  }

  private fun symbolHash(symbols: Collection<String>): String =
    MessageDigest
      .getInstance("SHA-256")
      .digest(symbols.sorted().joinToString(",").toByteArray(StandardCharsets.UTF_8))
      .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
}
