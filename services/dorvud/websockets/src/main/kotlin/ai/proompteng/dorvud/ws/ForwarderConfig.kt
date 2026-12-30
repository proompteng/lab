package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.KafkaAuth
import ai.proompteng.dorvud.platform.KafkaProducerSettings
import ai.proompteng.dorvud.platform.KafkaTls
import io.github.cdimascio.dotenv.dotenv
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.LocalDate
import java.util.Properties

data class TopicConfig(
  val trades: String,
  val quotes: String,
  val bars1m: String?,
  val status: String,
  val tradeUpdates: String?,
  val tradeUpdatesV2: String?,
)

data class MarketDataUniverseContract(
  val id: String,
  val symbolHash: String,
  val symbols: List<String>,
)

internal fun canonicalSymbolHash(symbols: Collection<String>): String =
  MessageDigest
    .getInstance("SHA-256")
    .digest(symbols.joinToString(",").toByteArray(StandardCharsets.UTF_8))
    .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

enum class AlpacaMarketType {
  EQUITY,
  CRYPTO,
  OPTIONS,
}

internal fun defaultAlpacaMarketDataChannels(marketType: AlpacaMarketType): List<String> =
  when (marketType) {
    AlpacaMarketType.EQUITY -> listOf("trades", "quotes", "bars", "updatedBars")
    AlpacaMarketType.CRYPTO -> listOf("trades", "quotes", "bars", "updatedBars", "orderbooks")
    AlpacaMarketType.OPTIONS -> listOf("trades", "quotes")
  }

data class ForwarderConfig(
  val alpacaKeyId: String,
  val alpacaSecretKey: String,
  val alpacaMarketType: AlpacaMarketType,
  val alpacaFeed: String,
  val alpacaStreamUrl: String,
  val alpacaBaseUrl: String,
  val marketDataProxyUrl: String? = null,
  val alpacaTradeStreamUrl: String?,
  val alpacaMarketDataChannels: List<String>,
  val alpacaMarketDataSymbolOverrides: Map<String, List<String>> = emptyMap(),
  val optionsMarketHolidays: Set<LocalDate> = emptySet(),
  val jangarSymbolsUrl: String?,
  val staticSymbols: List<String>,
  val symbolAllowlist: Set<String>,
  val observationSymbols: List<String> = emptyList(),
  val universeContract: MarketDataUniverseContract? = null,
  val symbolsPollIntervalMs: Long,
  val subscribeBatchSize: Int,
  val shardCount: Int,
  val shardIndex: Int,
  val enableTradeUpdates: Boolean,
  val torghutAccountLabel: String?,
  val enableBarsBackfill: Boolean,
  val barsBackfillLookbackHours: Long,
  val enableTradesBackfill: Boolean = false,
  val tradesBackfillLookbackHours: Long = 24,
  val tradesBackfillMaxRecords: Int = 50_000,
  val reconnectBaseMs: Long,
  val reconnectMaxMs: Long,
  val dedupTtlSeconds: Long,
  val dedupMaxEntries: Int,
  val kafka: KafkaProducerSettings,
  val topics: TopicConfig,
  val observationFeeds: List<ObservationFeedConfig> = emptyList(),
  val cryptoFeed: CryptoFeedConfig? = null,
  val healthPort: Int = 8080,
  val metricsPort: Int = 9090,
  val healthNotReadyKillAfterMs: Long = 180_000,
  val marketDataChannelFreshnessMaxMs: Long = 180_000,
  val marketDataChannelFreshnessWarmupMs: Long = 120_000,
  val marketDataReadIdleTimeoutMs: Long = 180_000,
  val latestMarketData: LatestMarketDataConfig? = null,
  val aranzalIexRelay: Boolean = false,
) {
  companion object {
    fun fromEnv(env: Map<String, String>? = null): ForwarderConfig {
      val mergedEnv = env ?: mergeEnv()

      val shardCount = mergedEnv["SHARD_COUNT"]?.toIntOrNull() ?: 1
      val shardIndex = mergedEnv["SHARD_INDEX"]?.toIntOrNull() ?: 0
      if (shardCount <= 0) error("SHARD_COUNT must be > 0")
      if (shardIndex < 0 || shardIndex >= shardCount) error("SHARD_INDEX must be within [0, SHARD_COUNT)")

      val symbolsPollIntervalMs = mergedEnv["SYMBOLS_POLL_INTERVAL_MS"]?.toLongOrNull() ?: 30_000
      val subscribeBatchSize = mergedEnv["SUBSCRIBE_BATCH_SIZE"]?.toIntOrNull() ?: 200
      if (symbolsPollIntervalMs <= 0) error("SYMBOLS_POLL_INTERVAL_MS must be > 0")
      if (subscribeBatchSize <= 0) error("SUBSCRIBE_BATCH_SIZE must be > 0")

      val configuredAllowlistSymbols =
        mergedEnv["SYMBOLS_ALLOWLIST"]
          ?.split(",")
          ?.map { it.trim().uppercase() }
          ?.filter { it.isNotEmpty() }
          ?: emptyList()
      val symbolAllowlist = configuredAllowlistSymbols.toSet()
      val configuredStaticSymbols =
        mergedEnv["SYMBOLS"]
          ?.split(",")
          ?.map { it.trim() }
          ?.filter { it.isNotEmpty() }
          ?: emptyList()
      val staticSymbols =
        if (symbolAllowlist.isEmpty()) {
          configuredStaticSymbols
        } else {
          configuredStaticSymbols.filter { it.trim().uppercase() in symbolAllowlist }
        }
      val configuredObservationSymbols =
        mergedEnv["ALPACA_OBSERVATION_SYMBOLS"]
          ?.split(",")
          ?.map { it.trim().uppercase() }
          ?.filter { it.isNotEmpty() }
      if (configuredObservationSymbols != null && configuredObservationSymbols.isEmpty()) {
        error("ALPACA_OBSERVATION_SYMBOLS must include at least one symbol")
      }
      val observationSymbols =
        configuredObservationSymbols
          ?: configuredStaticSymbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }
      val alpacaMarketType =
        when (mergedEnv["ALPACA_MARKET_TYPE"]?.trim()?.lowercase() ?: "equity") {
          "equity" -> AlpacaMarketType.EQUITY
          "crypto" -> AlpacaMarketType.CRYPTO
          "options" -> AlpacaMarketType.OPTIONS
          else -> error("ALPACA_MARKET_TYPE must be one of: equity, crypto, options")
        }
      val alpacaFeed =
        mergedEnv["ALPACA_FEED"]?.trim()?.lowercase()
          ?: if (alpacaMarketType == AlpacaMarketType.OPTIONS) "opra" else "iex"
      val consolidatedSip = alpacaMarketType == AlpacaMarketType.EQUITY && alpacaFeed == EquityFeed.Sip.id
      val maxSymbolChannels = marketDataSubscriptionLimit(mergedEnv, consolidatedSip)
      if (consolidatedSip) {
        val symbols = configuredStaticSymbols.map { it.uppercase() }
        require(symbols.isNotEmpty() && symbols.none { '*' in it } && symbols.distinct() == symbols) {
          "consolidated SIP SYMBOLS must contain unique, explicit symbols without wildcards"
        }
        require(shardCount == 1) { "consolidated SIP requires one WebSocket owner" }
        require(configuredObservationSymbols == null) { "consolidated SIP must bind the universe contract to SYMBOLS" }
        for (latestEnv in listOf("ALPACA_LATEST_SYMBOLS", "ALPACA_LATEST_QUOTE_SYMBOLS", "ALPACA_LATEST_TRADE_SYMBOLS")) {
          require(latestEnv !in mergedEnv) { "$latestEnv is IEX-only and cannot be used on consolidated SIP" }
        }
      }
      val allowedChannels =
        when (alpacaMarketType) {
          AlpacaMarketType.EQUITY -> listOf("trades", "quotes", "bars", "updatedBars")
          AlpacaMarketType.CRYPTO -> defaultAlpacaMarketDataChannels(AlpacaMarketType.CRYPTO)
          AlpacaMarketType.OPTIONS -> listOf("trades", "quotes")
        }
      val allowedByLower = allowedChannels.associateBy { it.lowercase() }
      val channelOverride =
        mergedEnv["ALPACA_MARKET_DATA_CHANNELS"]?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }
      val alpacaMarketDataChannels =
        when {
          channelOverride == null -> defaultAlpacaMarketDataChannels(alpacaMarketType)
          channelOverride.isEmpty() -> error("ALPACA_MARKET_DATA_CHANNELS must include at least one channel")
          else -> channelOverride.map { raw -> allowedByLower[raw.lowercase()] ?: raw }.distinct()
        }
      val unknownChannels = alpacaMarketDataChannels.filterNot { it in allowedChannels }
      if (unknownChannels.isNotEmpty()) {
        val allowed = allowedChannels.sorted().joinToString(",")
        error(
          "ALPACA_MARKET_DATA_CHANNELS contains unsupported channel(s): ${unknownChannels.joinToString(",")} " +
            "for market type ${alpacaMarketType.name.lowercase()} (allowed: $allowed)",
        )
      }
      val symbolOverrideEnvironmentByChannel =
        mapOf(
          "trades" to "ALPACA_MARKET_DATA_TRADES_SYMBOLS",
          "quotes" to "ALPACA_MARKET_DATA_QUOTES_SYMBOLS",
          "bars" to "ALPACA_MARKET_DATA_BARS_SYMBOLS",
          "updatedBars" to "ALPACA_MARKET_DATA_UPDATED_BARS_SYMBOLS",
        )
      val configuredSymbolOverrides =
        symbolOverrideEnvironmentByChannel
          .mapNotNull { (channel, environmentName) ->
            val raw = mergedEnv[environmentName] ?: return@mapNotNull null
            val symbols = raw.split(",").map { it.trim().uppercase() }.filter { it.isNotEmpty() }
            if (symbols.isEmpty()) error("$environmentName must include at least one symbol")
            if (symbols.distinct() != symbols) error("$environmentName must contain unique symbols")
            if (channel !in alpacaMarketDataChannels) {
              error("$environmentName requires $channel in ALPACA_MARKET_DATA_CHANNELS")
            }
            channel to symbols
          }.toMap()
      val staticSymbolSet = staticSymbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.toSet()
      configuredSymbolOverrides.forEach { (channel, symbols) ->
        val unknownSymbols = symbols.filterNot { it in staticSymbolSet }
        if (unknownSymbols.isNotEmpty()) {
          val environmentName = requireNotNull(symbolOverrideEnvironmentByChannel[channel])
          error("$environmentName contains symbols not present in SYMBOLS: ${unknownSymbols.joinToString(",")}")
        }
      }
      val alpacaMarketDataSymbolOverrides = configuredSymbolOverrides

      fun parseLatestSymbolList(environmentName: String): List<String>? =
        mergedEnv[environmentName]?.let { raw ->
          val symbols = raw.split(",").map { it.trim().uppercase() }
          require(symbols.isNotEmpty() && symbols.size <= 100 && symbols.distinct() == symbols && symbols.all { it in staticSymbolSet }) {
            "$environmentName must contain 1 to 100 unique symbols present in SYMBOLS"
          }
          symbols
        }

      val latestSymbols = parseLatestSymbolList("ALPACA_LATEST_SYMBOLS")
      val latestQuoteSymbols = parseLatestSymbolList("ALPACA_LATEST_QUOTE_SYMBOLS")
      val latestTradeSymbols = parseLatestSymbolList("ALPACA_LATEST_TRADE_SYMBOLS")
      require(latestSymbols == null || (latestQuoteSymbols == null && latestTradeSymbols == null)) {
        "ALPACA_LATEST_SYMBOLS cannot be combined with ALPACA_LATEST_QUOTE_SYMBOLS or ALPACA_LATEST_TRADE_SYMBOLS"
      }
      val latestMarketData =
        if (latestSymbols != null || latestQuoteSymbols != null || latestTradeSymbols != null) {
          require(
            alpacaMarketType == AlpacaMarketType.EQUITY && alpacaFeed == "iex" && shardCount == 1 &&
              mergedEnv["JANGAR_SYMBOLS_URL"].isNullOrBlank(),
          ) {
            val envNames =
              listOf("ALPACA_LATEST_SYMBOLS", "ALPACA_LATEST_QUOTE_SYMBOLS", "ALPACA_LATEST_TRADE_SYMBOLS")
                .filter { it in mergedEnv }
                .joinToString("/")
            "$envNames requires one static equity IEX shard"
          }
          val quoteSymbols = latestSymbols ?: latestQuoteSymbols.orEmpty()
          val tradeSymbols = latestSymbols ?: latestTradeSymbols.orEmpty()
          val unionSymbols = latestSymbols ?: (quoteSymbols + tradeSymbols).distinct().sorted()
          for ((channel, envName, symbols) in listOf(
            Triple("quotes", if (latestSymbols != null) "ALPACA_LATEST_SYMBOLS" else "ALPACA_LATEST_QUOTE_SYMBOLS", quoteSymbols),
            Triple("trades", if (latestSymbols != null) "ALPACA_LATEST_SYMBOLS" else "ALPACA_LATEST_TRADE_SYMBOLS", tradeSymbols),
          )) {
            if (symbols.isEmpty()) continue
            val streamed = if (channel in alpacaMarketDataChannels) configuredSymbolOverrides[channel] ?: staticSymbolSet else emptySet()
            require(symbols.none { it in streamed }) { "$envName must not overlap WebSocket $channel symbols" }
          }
          val interval =
            mergedEnv["ALPACA_LATEST_POLL_INTERVAL_MS"]?.let {
              requireNotNull(
                it.toLongOrNull(),
              ) { "invalid ALPACA_LATEST_POLL_INTERVAL_MS" }
            }
              ?: 2_000
          val maximumAge =
            mergedEnv["ALPACA_LATEST_MAX_AGE_MS"]?.let { requireNotNull(it.toLongOrNull()) { "invalid ALPACA_LATEST_MAX_AGE_MS" } }
              ?: 10_000
          require(interval in 1_000..60_000) { "ALPACA_LATEST_POLL_INTERVAL_MS must be within [1000, 60000]" }
          require(maximumAge in 1_000..10_000) { "ALPACA_LATEST_MAX_AGE_MS must be within [1000, 10000]" }
          val barSymbols = mergedEnv["ALPACA_LATEST_BAR_SYMBOLS"]?.split(",")?.map { it.trim().uppercase() } ?: emptyList()
          if ("ALPACA_LATEST_BAR_SYMBOLS" in mergedEnv) {
            require(
              barSymbols.isNotEmpty() &&
                barSymbols.size <= 100 &&
                barSymbols.distinct() == barSymbols &&
                barSymbols.all { it in unionSymbols },
            ) {
              "ALPACA_LATEST_BAR_SYMBOLS must contain unique latest-observation symbols"
            }
            val streamedBars = if ("bars" in alpacaMarketDataChannels) configuredSymbolOverrides["bars"] ?: staticSymbolSet else emptySet()
            require(barSymbols.none { it in streamedBars }) { "ALPACA_LATEST_BAR_SYMBOLS must not overlap WebSocket bars" }
            require(interval <= maximumAge) { "latest completed-bar polling must fit its end-of-minute freshness bound" }
          }
          LatestMarketDataConfig(
            symbols = unionSymbols,
            pollIntervalMs = interval,
            maximumAgeMs = maximumAge,
            barSymbols = barSymbols,
            quoteSymbols = quoteSymbols,
            tradeSymbols = tradeSymbols,
          )
        } else {
          null
        }
      require(
        latestMarketData != null ||
          listOf("ALPACA_LATEST_POLL_INTERVAL_MS", "ALPACA_LATEST_MAX_AGE_MS", "ALPACA_LATEST_BAR_SYMBOLS").none { it in mergedEnv },
      ) {
        "latest observation settings require ALPACA_LATEST_SYMBOLS, ALPACA_LATEST_QUOTE_SYMBOLS, or ALPACA_LATEST_TRADE_SYMBOLS"
      }
      val optionsMarketHolidays = parseIsoDateSet(mergedEnv["OPTIONS_MARKET_HOLIDAYS"])

      val jangarSymbolsUrl =
        mergedEnv["JANGAR_SYMBOLS_URL"]?.trim()?.takeIf { it.isNotEmpty() }
      if (jangarSymbolsUrl != null && alpacaMarketDataSymbolOverrides.isNotEmpty()) {
        error("per-channel market-data symbols cannot be combined with JANGAR_SYMBOLS_URL")
      }

      if (jangarSymbolsUrl == null && staticSymbols.isEmpty()) {
        error("JANGAR_SYMBOLS_URL or SYMBOLS must be set")
      }

      val universeId = mergedEnv["MARKET_DATA_UNIVERSE_ID"]?.trim()?.takeIf { it.isNotEmpty() }
      val universeSymbolHash =
        mergedEnv["MARKET_DATA_UNIVERSE_SYMBOL_HASH"]
          ?.trim()
          ?.takeIf { it.isNotEmpty() }
      if ((universeId == null) != (universeSymbolHash == null)) {
        error("MARKET_DATA_UNIVERSE_ID and MARKET_DATA_UNIVERSE_SYMBOL_HASH must be set together")
      }
      require(!consolidatedSip || universeId != null) { "consolidated SIP requires a versioned static market-data universe" }
      if (configuredObservationSymbols != null && universeId == null) {
        error("ALPACA_OBSERVATION_SYMBOLS requires a versioned market-data universe")
      }
      val universeContract =
        universeId?.let { id ->
          val expectedHash = requireNotNull(universeSymbolHash)
          if (!id.matches(Regex("^[a-z0-9]+(?:[.-][a-z0-9]+)*$"))) {
            error("MARKET_DATA_UNIVERSE_ID must be a versioned lowercase identifier")
          }
          if (!expectedHash.matches(Regex("^[0-9a-f]{64}$"))) {
            error("MARKET_DATA_UNIVERSE_SYMBOL_HASH must be a lowercase SHA-256 hash")
          }
          if (jangarSymbolsUrl != null) {
            error("a versioned market-data universe cannot use JANGAR_SYMBOLS_URL")
          }
          val configuredSymbols = observationSymbols
          val canonicalSymbols =
            configuredSymbols.distinct().sorted()
          val symbolSource = if (configuredObservationSymbols == null) "SYMBOLS" else "ALPACA_OBSERVATION_SYMBOLS"
          if (configuredSymbols != canonicalSymbols) {
            error("$symbolSource must be unique and canonically sorted for a versioned market-data universe")
          }
          if (configuredObservationSymbols == null && configuredAllowlistSymbols != canonicalSymbols) {
            error("SYMBOLS_ALLOWLIST must exactly match SYMBOLS for a versioned market-data universe")
          }
          val actualHash = canonicalSymbolHash(canonicalSymbols)
          if (expectedHash != actualHash) {
            error("MARKET_DATA_UNIVERSE_SYMBOL_HASH does not match canonical $symbolSource")
          }
          MarketDataUniverseContract(id = id, symbolHash = actualHash, symbols = canonicalSymbols)
        }

      val topics =
        TopicConfig(
          trades = mergedEnv["TOPIC_TRADES"] ?: "torghut.trades.v1",
          quotes = mergedEnv["TOPIC_QUOTES"] ?: "torghut.quotes.v1",
          bars1m =
            mergedEnv["TOPIC_BARS_1M"]?.trim()?.takeIf { it.isNotEmpty() }
              ?: if (alpacaMarketType == AlpacaMarketType.OPTIONS) null else "torghut.bars.1m.v1",
          status = mergedEnv["TOPIC_STATUS"] ?: "torghut.status.v1",
          tradeUpdates = mergedEnv["TOPIC_TRADE_UPDATES"],
          tradeUpdatesV2 = mergedEnv["TOPIC_TRADE_UPDATES_V2"],
        )
      if (consolidatedSip) validateSipTopics(topics)
      val observationFeeds =
        parseObservationFeeds(
          raw = mergedEnv["ALPACA_OBSERVATION_FEEDS"],
          marketType = alpacaMarketType,
          coreFeed = alpacaFeed,
          coreTopics = topics,
          mergedEnv = mergedEnv,
          observationSymbols = observationSymbols,
          hasVersionedUniverse = universeContract != null,
        )
      val aranzalIexRelay = mergedEnv["ARANZAL_IEX_RELAY"]?.toBooleanStrict() ?: false
      val coreSymbols =
        when {
          jangarSymbolsUrl != null && symbolAllowlist.isNotEmpty() -> symbolAllowlist
          jangarSymbolsUrl != null -> emptySet()
          else -> staticSymbolSet
        }
      val coreSubscriptionCount =
        if (jangarSymbolsUrl != null && symbolAllowlist.isNotEmpty()) symbolAllowlist.size else staticSymbols.size
      if (alpacaMarketType == AlpacaMarketType.EQUITY && alpacaFeed == EquityFeed.Iex.id) {
        requireIexSubscriptionBudget(
          symbolsByChannel =
            alpacaMarketDataChannels.associateWith { channel ->
              alpacaMarketDataSymbolOverrides[channel] ?: coreSymbols
            },
          maximum = maxSymbolChannels,
          sharedObserverSymbols = if (aranzalIexRelay && jangarSymbolsUrl == null) IexRelay.symbols else emptyList(),
        )
      } else if (alpacaMarketType != AlpacaMarketType.CRYPTO) {
        requireMarketDataSubscriptionBudget(
          alpacaFeed,
          alpacaMarketDataChannels.associateWith { channel ->
            alpacaMarketDataSymbolOverrides[channel]?.size ?: coreSubscriptionCount
          },
          maxSymbolChannels,
        )
      }
      observationFeeds.forEach { observation ->
        requireMarketDataSubscriptionBudget(
          observation.feed.id,
          defaultAlpacaMarketDataChannels(AlpacaMarketType.EQUITY).associateWith { observationSymbols.size },
        )
      }
      val enableBarsBackfill = mergedEnv["ENABLE_BARS_BACKFILL"]?.toBooleanStrictOrNull() ?: false
      if (alpacaMarketType == AlpacaMarketType.OPTIONS && enableBarsBackfill) {
        error("ENABLE_BARS_BACKFILL is not supported when ALPACA_MARKET_TYPE=options")
      }
      if (enableBarsBackfill && topics.bars1m == null) {
        error("TOPIC_BARS_1M must be set when ENABLE_BARS_BACKFILL=true")
      }
      val barsBackfillLookbackHours =
        mergedEnv["BARS_BACKFILL_LOOKBACK_HOURS"]?.toLongOrNull() ?: 12L
      if (barsBackfillLookbackHours <= 0) {
        error("BARS_BACKFILL_LOOKBACK_HOURS must be > 0")
      }
      val enableTradesBackfill = mergedEnv["ENABLE_TRADES_BACKFILL"]?.toBooleanStrictOrNull() ?: false
      if (enableTradesBackfill && alpacaMarketType != AlpacaMarketType.EQUITY) {
        error("ENABLE_TRADES_BACKFILL is only supported when ALPACA_MARKET_TYPE=equity")
      }
      val tradesBackfillLookbackHours =
        mergedEnv["TRADES_BACKFILL_LOOKBACK_HOURS"]?.toLongOrNull() ?: 24L
      if (tradesBackfillLookbackHours <= 0) {
        error("TRADES_BACKFILL_LOOKBACK_HOURS must be > 0")
      }
      val tradesBackfillMaxRecords =
        mergedEnv["TRADES_BACKFILL_MAX_RECORDS"]?.toIntOrNull() ?: 50_000
      if (tradesBackfillMaxRecords <= 0) {
        error("TRADES_BACKFILL_MAX_RECORDS must be > 0")
      }

      val kafka =
        KafkaProducerSettings(
          bootstrapServers = mergedEnv["KAFKA_BOOTSTRAP"] ?: "localhost:9093",
          clientId = mergedEnv["KAFKA_CLIENT_ID"] ?: "dorvud-ws",
          lingerMs = mergedEnv["KAFKA_LINGER_MS"]?.toIntOrNull() ?: 30,
          batchSize = mergedEnv["KAFKA_BATCH_SIZE"]?.toIntOrNull() ?: 32768,
          bufferMemoryBytes = mergedEnv["KAFKA_BUFFER_MEMORY_BYTES"]?.toLongOrNull() ?: (16L * 1024 * 1024),
          maxRequestSizeBytes = mergedEnv["KAFKA_MAX_REQUEST_SIZE_BYTES"]?.toIntOrNull() ?: (512 * 1024),
          deliveryTimeoutMs = mergedEnv["KAFKA_DELIVERY_TIMEOUT_MS"]?.toIntOrNull() ?: 60_000,
          requestTimeoutMs = mergedEnv["KAFKA_REQUEST_TIMEOUT_MS"]?.toIntOrNull() ?: 15_000,
          maxBlockMs = mergedEnv["KAFKA_MAX_BLOCK_MS"]?.toLongOrNull() ?: 10_000,
          acks = mergedEnv["KAFKA_ACKS"] ?: "all",
          compressionType = mergedEnv["KAFKA_COMPRESSION"] ?: "lz4",
          securityProtocol = mergedEnv["KAFKA_SECURITY_PROTOCOL"] ?: "SASL_SSL",
          auth =
            KafkaAuth(
              username = mergedEnv["KAFKA_SASL_USER"] ?: "dorvud-ws",
              password = mergedEnv["KAFKA_SASL_PASSWORD"] ?: "changeme",
              mechanism = mergedEnv["KAFKA_SASL_MECH"] ?: "SCRAM-SHA-512",
            ),
          tls =
            KafkaTls(
              truststorePath = mergedEnv["KAFKA_TRUSTSTORE_PATH"],
              truststorePassword = mergedEnv["KAFKA_TRUSTSTORE_PASSWORD"],
              endpointIdentification = mergedEnv["KAFKA_SSL_ENDPOINT_IDENTIFICATION"] ?: "HTTPS",
            ),
        )
      if (kafka.bufferMemoryBytes <= 0) error("KAFKA_BUFFER_MEMORY_BYTES must be > 0")
      if (kafka.maxRequestSizeBytes <= 0) error("KAFKA_MAX_REQUEST_SIZE_BYTES must be > 0")
      if (kafka.deliveryTimeoutMs <= 0) error("KAFKA_DELIVERY_TIMEOUT_MS must be > 0")
      if (kafka.requestTimeoutMs <= 0) error("KAFKA_REQUEST_TIMEOUT_MS must be > 0")
      if (kafka.maxBlockMs <= 0) error("KAFKA_MAX_BLOCK_MS must be > 0")

      val healthNotReadyKillAfterMs = mergedEnv["HEALTH_NOT_READY_KILL_AFTER_MS"]?.toLongOrNull() ?: 180_000
      if (healthNotReadyKillAfterMs <= 0) error("HEALTH_NOT_READY_KILL_AFTER_MS must be > 0")
      val marketDataChannelFreshnessMaxMs =
        mergedEnv["MARKET_DATA_CHANNEL_FRESHNESS_MAX_MS"]?.toLongOrNull() ?: 180_000
      if (marketDataChannelFreshnessMaxMs <= 0) error("MARKET_DATA_CHANNEL_FRESHNESS_MAX_MS must be > 0")
      val marketDataChannelFreshnessWarmupMs =
        mergedEnv["MARKET_DATA_CHANNEL_FRESHNESS_WARMUP_MS"]?.toLongOrNull() ?: 120_000
      if (marketDataChannelFreshnessWarmupMs < 0) error("MARKET_DATA_CHANNEL_FRESHNESS_WARMUP_MS must be >= 0")
      val marketDataReadIdleTimeoutMs =
        mergedEnv["ALPACA_MARKET_DATA_READ_IDLE_TIMEOUT_MS"]?.toLongOrNull()
          ?: marketDataChannelFreshnessMaxMs
      if (marketDataReadIdleTimeoutMs <= 0) error("ALPACA_MARKET_DATA_READ_IDLE_TIMEOUT_MS must be > 0")

      val cryptoFeed = CryptoFeedConfig.fromEnv(mergedEnv, alpacaMarketType, staticSymbols)
      cryptoFeed?.let { crypto ->
        val otherTopics =
          (listOf(topics) + observationFeeds.map { it.topics }).flatMap {
            listOfNotNull(it.trades, it.quotes, it.bars1m, it.status, it.tradeUpdates, it.tradeUpdatesV2)
          }
        require(crypto.topic !in otherTopics) { "crypto market data requires its own topic" }
        require(shardCount == 1) { "crypto ingestion requires one websocket owner" }
      }
      if (alpacaMarketType == AlpacaMarketType.CRYPTO) {
        require(jangarSymbolsUrl == null && !enableBarsBackfill) { "native crypto ingestion requires static pairs and websocket events" }
      }
      return ForwarderConfig(
        marketDataProxyUrl = mergedEnv["ALPACA_MARKET_DATA_PROXY_URL"],
        alpacaKeyId = mergedEnv.getValue("ALPACA_KEY_ID"),
        alpacaSecretKey = mergedEnv.getValue("ALPACA_SECRET_KEY"),
        alpacaMarketType = alpacaMarketType,
        alpacaFeed = alpacaFeed,
        alpacaStreamUrl = mergedEnv["ALPACA_STREAM_URL"] ?: "wss://stream.data.alpaca.markets",
        alpacaBaseUrl = mergedEnv["ALPACA_BASE_URL"] ?: "https://data.alpaca.markets",
        alpacaTradeStreamUrl = mergedEnv["ALPACA_TRADE_STREAM_URL"]?.trim()?.takeIf { it.isNotEmpty() },
        alpacaMarketDataChannels = alpacaMarketDataChannels,
        alpacaMarketDataSymbolOverrides = alpacaMarketDataSymbolOverrides,
        optionsMarketHolidays = optionsMarketHolidays,
        jangarSymbolsUrl = jangarSymbolsUrl,
        staticSymbols = staticSymbols,
        symbolAllowlist = symbolAllowlist,
        observationSymbols = observationSymbols,
        universeContract = universeContract,
        symbolsPollIntervalMs = symbolsPollIntervalMs,
        subscribeBatchSize = subscribeBatchSize,
        shardCount = shardCount,
        shardIndex = shardIndex,
        enableTradeUpdates = mergedEnv["ENABLE_TRADE_UPDATES"]?.toBooleanStrictOrNull() ?: false,
        torghutAccountLabel = mergedEnv["TORGHUT_ACCOUNT_LABEL"]?.trim()?.takeIf { it.isNotEmpty() },
        enableBarsBackfill = enableBarsBackfill,
        barsBackfillLookbackHours = barsBackfillLookbackHours,
        enableTradesBackfill = enableTradesBackfill,
        tradesBackfillLookbackHours = tradesBackfillLookbackHours,
        tradesBackfillMaxRecords = tradesBackfillMaxRecords.coerceAtMost(250_000),
        reconnectBaseMs = mergedEnv["RECONNECT_BASE_MS"]?.toLongOrNull() ?: 500,
        reconnectMaxMs = mergedEnv["RECONNECT_MAX_MS"]?.toLongOrNull() ?: 30_000,
        dedupTtlSeconds = mergedEnv["DEDUP_TTL_SEC"]?.toLongOrNull() ?: 5,
        dedupMaxEntries = mergedEnv["DEDUP_MAX_ENTRIES"]?.toIntOrNull() ?: 10_000,
        kafka = kafka,
        topics = topics,
        observationFeeds = observationFeeds,
        cryptoFeed = cryptoFeed,
        healthPort = mergedEnv["HEALTH_PORT"]?.toIntOrNull() ?: 8080,
        metricsPort = mergedEnv["METRICS_PORT"]?.toIntOrNull() ?: 9090,
        healthNotReadyKillAfterMs = healthNotReadyKillAfterMs,
        aranzalIexRelay = aranzalIexRelay,
        marketDataChannelFreshnessMaxMs = marketDataChannelFreshnessMaxMs,
        marketDataChannelFreshnessWarmupMs = marketDataChannelFreshnessWarmupMs,
        marketDataReadIdleTimeoutMs = marketDataReadIdleTimeoutMs.coerceAtLeast(30_000),
        latestMarketData = latestMarketData,
      )
    }

    private fun mergeEnv(): Map<String, String> {
      val dotEnvEntries = loadDotEnv()
      val merged = dotEnvEntries.toMutableMap()
      merged.putAll(System.getenv())
      return merged
    }

    private fun parseIsoDateSet(raw: String?): Set<LocalDate> {
      val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return emptySet()
      if (trimmed == "[]") return emptySet()
      return trimmed
        .trim('[', ']')
        .split(",", "\n", ";", " ")
        .map { it.trim().trim('"', '\'') }
        .filter { it.isNotEmpty() }
        .map { token ->
          runCatching { LocalDate.parse(token) }
            .getOrElse {
              error("OPTIONS_MARKET_HOLIDAYS must contain ISO-8601 dates (yyyy-MM-dd): $token")
            }
        }.toSet()
    }

    private fun parseObservationFeeds(
      raw: String?,
      marketType: AlpacaMarketType,
      coreFeed: String,
      coreTopics: TopicConfig,
      mergedEnv: Map<String, String>,
      observationSymbols: List<String>,
      hasVersionedUniverse: Boolean,
    ): List<ObservationFeedConfig> {
      val requested =
        raw
          ?.split(",")
          ?.map { it.trim().lowercase() }
          ?.filter { it.isNotEmpty() }
          .orEmpty()
      if (requested.isEmpty()) return emptyList()
      if (marketType != AlpacaMarketType.EQUITY) {
        error("ALPACA_OBSERVATION_FEEDS is only supported when ALPACA_MARKET_TYPE=equity")
      }
      val parsedCoreFeed = EquityFeed.parse(coreFeed)
      if (requested.distinct().size != requested.size) {
        error("ALPACA_OBSERVATION_FEEDS must not contain duplicates")
      }
      if (!hasVersionedUniverse || observationSymbols.isEmpty()) {
        error("ALPACA_OBSERVATION_FEEDS requires a versioned static market-data universe")
      }

      val feeds =
        requested.map { value ->
          val feed = EquityFeed.parse(value)
          if (feed == parsedCoreFeed) {
            error("ALPACA_OBSERVATION_FEEDS cannot duplicate the core ${feed.id} feed")
          }
          require(feed != EquityFeed.Sip) { "consolidated SIP requires a separate forwarder with ALPACA_FEED=sip" }
          val envPrefix = feed.id.uppercase()

          fun topic(channel: String): String =
            mergedEnv["TOPIC_${envPrefix}_$channel"]?.trim()?.takeIf { it.isNotEmpty() }
              ?: error("TOPIC_${envPrefix}_$channel must be set when ${feed.id} is enabled")

          ObservationFeedConfig(
            feed = feed,
            topics =
              TopicConfig(
                trades = topic("TRADES"),
                quotes = topic("QUOTES"),
                bars1m = topic("BARS_1M"),
                status =
                  mergedEnv["TOPIC_OBSERVATION_STATUS"]?.trim()?.takeIf { it.isNotEmpty() }
                    ?: error("TOPIC_OBSERVATION_STATUS must be set when observation feeds are enabled"),
                tradeUpdates = null,
                tradeUpdatesV2 = null,
              ),
          )
        }
      val marketDataTopics =
        listOf(coreTopics.trades, coreTopics.quotes, coreTopics.status) +
          listOfNotNull(coreTopics.bars1m, coreTopics.tradeUpdates, coreTopics.tradeUpdatesV2) +
          feeds.flatMap { feed -> listOf(feed.topics.trades, feed.topics.quotes, requireNotNull(feed.topics.bars1m)) } +
          feeds.map { it.topics.status }.distinct()
      val duplicateTopics =
        marketDataTopics
          .groupingBy { it }
          .eachCount()
          .filterValues { it > 1 }
          .keys
      if (duplicateTopics.isNotEmpty()) {
        error("market-data feed topics must be unique: ${duplicateTopics.sorted().joinToString(",")}")
      }
      return feeds
    }

    private fun requireIexSubscriptionBudget(
      symbolsByChannel: Map<String, Collection<String>>,
      maximum: Int = BASIC_SYMBOL_CHANNEL_LIMIT,
      sharedObserverSymbols: Collection<String> = emptyList(),
    ) {
      val primaryUsage = iexSubscriptionBudgetUsage(symbolsByChannel)
      if (primaryUsage.distinctSymbolCount > maximum) {
        error(
          "market-data feed iex requires ${primaryUsage.distinctSymbolCount} distinct symbols; maximum is $maximum",
        )
      }
      if (primaryUsage.countedChannelSubscriptions > maximum) {
        val detail =
          primaryUsage.symbolCountsByChannel.entries
            .sortedBy { it.key }
            .joinToString(",") { (channel, count) -> "$channel=$count" }
        error(
          "market-data feed iex requires ${primaryUsage.countedChannelSubscriptions} non-bar symbol-channel subscriptions " +
            "($detail); maximum is $maximum",
        )
      }
      if (sharedObserverSymbols.isNotEmpty()) {
        val sharedUsage = iexSubscriptionBudgetUsage(symbolsByChannel, sharedObserverSymbols)
        if (sharedUsage.distinctSymbolCount > maximum) {
          error(
            "shared IEX feed with Aranzal relay requires ${sharedUsage.distinctSymbolCount} distinct symbols; maximum is $maximum",
          )
        }
        if (sharedUsage.countedChannelSubscriptions > maximum) {
          val detail =
            sharedUsage.symbolCountsByChannel.entries
              .sortedBy { it.key }
              .joinToString(",") { (channel, count) -> "$channel=$count" }
          error(
            "shared IEX feed with Aranzal relay requires ${sharedUsage.countedChannelSubscriptions} " +
              "non-bar symbol-channel subscriptions ($detail); maximum is $maximum",
          )
        }
      }
    }

    private fun requireMarketDataSubscriptionBudget(
      feed: String,
      symbolCountsByChannel: Map<String, Int>,
      maximum: Int = BASIC_SYMBOL_CHANNEL_LIMIT,
    ) {
      val subscriptionCount = symbolCountsByChannel.values.sumOf(Int::toLong)
      if (subscriptionCount > maximum) {
        val detail =
          symbolCountsByChannel.entries.sortedBy { it.key }.joinToString(",") { (channel, count) -> "$channel=$count" }
        error(
          "market-data feed $feed requires $subscriptionCount symbol-channel subscriptions " +
            "($detail); maximum is $maximum",
        )
      }
    }

    private fun validateSipTopics(topics: TopicConfig) {
      val sipTopics = listOf(topics.trades, topics.quotes, requireNotNull(topics.bars1m), topics.status)
      require(
        sipTopics.all {
          it.matches(Regex("[A-Za-z0-9._-]{1,249}")) && it != "." && it != ".." &&
            !it.startsWith("torghut.") && (!it.startsWith("bayn.market-data.") || it.startsWith("bayn.market-data.sip."))
        },
      ) { "consolidated SIP requires isolated TOPIC_TRADES, TOPIC_QUOTES, TOPIC_BARS_1M and TOPIC_STATUS" }
      require(sipTopics.distinct() == sipTopics && sipTopics.none { it == topics.tradeUpdates || it == topics.tradeUpdatesV2 }) {
        "consolidated SIP topics must be distinct from each other and from trade updates"
      }
    }

    private fun loadDotEnv(): Map<String, String> {
      val customPath = System.getProperty("dotenv.path") ?: System.getenv("DOTENV_PATH")
      val mergeTarget = mutableMapOf<String, String>()

      fun mergeFrom(file: File) {
        if (!file.exists()) return
        val loaded = loadWithDotenv(file.parent ?: ".", file.name)
        if (loaded.isNotEmpty()) {
          mergeTarget.putAll(loaded)
        } else {
          mergeTarget.putAll(parsePlainEnvFile(file))
        }
      }

      // 1) Explicit path wins
      if (customPath != null) {
        mergeFrom(File(customPath))
        return mergeTarget
      }

      // 2) Standard locations (support running from repo root or module dir)
      val userDir = System.getProperty("user.dir") ?: "."
      val candidateDirs =
        listOf(
          File(userDir),
          File(userDir, "services/dorvud"),
          File(userDir, "services/dorvud/websockets"),
          File(userDir, "websockets"),
        ).distinct().filter { it.exists() }

      candidateDirs.forEach { dir ->
        mergeFrom(File(dir, ".env"))
        mergeFrom(File(dir, ".env.local")) // .env.local overrides within that dir
      }

      return mergeTarget
    }

    private fun loadWithDotenv(
      directory: String,
      filename: String,
    ): Map<String, String> {
      val entries =
        dotenv {
          ignoreIfMissing = true
          ignoreIfMalformed = true
          this.directory = directory
          this.filename = filename
        }.entries().associate { it.key to it.value }
      return entries
    }

    private fun parsePlainEnvFile(file: File): Map<String, String> {
      if (!file.exists()) return emptyMap()
      return file
        .readLines()
        .map { it.trim() }
        .filter { it.isNotEmpty() && !it.startsWith("#") }
        .mapNotNull { line ->
          val idx = line.indexOf('=')
          if (idx <= 0) return@mapNotNull null
          val key = line.substring(0, idx).trim()
          val value = line.substring(idx + 1).trim()
          key to value
        }.toMap()
    }
  }
}
