package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.DedupCache
import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.Metrics
import ai.proompteng.dorvud.platform.SeqTracker
import ai.proompteng.dorvud.platform.buildProducer
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.POJONode
import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.engine.ProxyBuilder
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.request.url
import io.ktor.http.Url
import io.ktor.serialization.kotlinx.json.json
import io.ktor.websocket.Frame
import io.ktor.websocket.readBytes
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mu.KotlinLogging
import org.apache.kafka.clients.consumer.Consumer
import org.apache.kafka.clients.producer.KafkaProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import org.msgpack.jackson.dataformat.MessagePackExtensionType
import org.msgpack.jackson.dataformat.MessagePackFactory
import org.msgpack.jackson.dataformat.TimestampExtensionModule
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.CRC32
import kotlin.system.exitProcess

private val logger = KotlinLogging.logger {}
private val marketSessionZoneId: ZoneId = ZoneId.of("America/New_York")
private const val DEFAULT_ALPACA_BARS_BACKFILL_LOOKBACK_HOURS = 12L
private const val ALPACA_BARS_BACKFILL_LIMIT = 10_000
private const val ALPACA_TRADES_BACKFILL_LIMIT = 10_000
private const val TRADE_BACKFILL_BATCH_SIZE = 64
private const val MAX_STARTUP_TRADE_IDENTITIES = 100_000
private const val TRADE_BACKFILL_RETRY_MAX_MS = 300_000L
private const val BAR_FULL_RECOVERY_TIMEOUT_MS = 180_000L
private const val BAR_INCREMENTAL_RECOVERY_TIMEOUT_MS = 60_000L
private const val BACKFILL_BUFFER_MEMORY_CAP_BYTES = 8L * 1024 * 1024
private const val WEBSOCKET_PING_INTERVAL_MS = 20_000L
private const val MESSAGE_PACK_TIMESTAMP_32_UNSIGNED_MASK = 0xffffffffL
private const val MESSAGE_PACK_TIMESTAMP_64_NANO_SHIFT = 34
private const val MESSAGE_PACK_TIMESTAMP_64_SECONDS_MASK = 0x00000003ffffffffL

private class SipAdmissionRejected(
  val code: Int,
  val phase: String,
  val errorClass: ReadinessErrorClass,
) : RuntimeException()

internal data class KafkaDeliveryObservation(
  val channel: String?,
  val symbol: String,
  val eventAt: Instant,
)

internal fun kafkaDeliveryObservation(
  env: Envelope<*>,
  marketDataChannel: String?,
): KafkaDeliveryObservation =
  KafkaDeliveryObservation(
    channel = marketDataFreshnessChannelFor(env, marketDataChannel),
    symbol = env.symbol,
    eventAt = env.eventTs,
  )

internal fun alpacaMarketDataStreamUrl(config: ForwarderConfig): String =
  alpacaMarketDataStreamUrl(config, config.marketDataFeedConfigs().first())

internal fun alpacaMarketDataStreamUrl(
  config: ForwarderConfig,
  feed: FeedRuntimeConfig,
): String =
  when (feed.marketType) {
    AlpacaMarketType.EQUITY -> {
      val equityFeed = requireNotNull(feed.equityFeed) { "equity runtime requires a typed equity feed" }
      "${config.alpacaStreamUrl.trimEnd('/')}/${equityFeed.apiVersion}/${equityFeed.id}"
    }
    AlpacaMarketType.CRYPTO ->
      "${config.alpacaStreamUrl.trimEnd('/')}/v1beta3/crypto/${feed.feed}"
    AlpacaMarketType.OPTIONS -> "${config.alpacaStreamUrl.trimEnd('/')}/v1beta1/${feed.feed}"
  }

internal fun marketDataIdleRequiresReconnect(
  sessionReady: Boolean,
  now: Instant,
  marketType: AlpacaMarketType,
  marketHolidays: Set<LocalDate>,
  equityFeed: EquityFeed?,
): Boolean =
  !sessionReady ||
    marketDataFreshnessGateActive(
      marketSessionState(now, marketType, marketHolidays),
      equityFeed,
      now,
    )

internal fun providerMarketDataIdleRequiresReconnect(
  subscribedAt: Instant?,
  lastProviderMarketDataAt: Instant?,
  now: Instant,
  marketType: AlpacaMarketType,
  marketHolidays: Set<LocalDate>,
  equityFeed: EquityFeed?,
  idleTimeoutMs: Long,
  sharedIex: Boolean = false,
): Boolean {
  if (subscribedAt == null || (marketType != AlpacaMarketType.CRYPTO && equityFeed != EquityFeed.Iex)) return false
  if (!marketDataFreshnessGateActive(marketSessionState(now, marketType, marketHolidays), equityFeed, now)) return false
  val lastProviderOrSubscriptionAt = maxOf(subscribedAt, lastProviderMarketDataAt ?: subscribedAt)
  if (now.toEpochMilli() - lastProviderOrSubscriptionAt.toEpochMilli() < idleTimeoutMs) return false
  if (!sharedIex || equityFeed != EquityFeed.Iex) return true
  // An observer-only frame may precede the first primary event. Do not count closed hours as idle.
  val since = now.minusMillis(idleTimeoutMs)
  return marketDataFreshnessGateActive(marketSessionState(since, marketType, marketHolidays), equityFeed, since)
}

internal fun alpacaBarsBackfillUrl(config: ForwarderConfig): String =
  when (config.alpacaMarketType) {
    AlpacaMarketType.EQUITY -> "${config.alpacaBaseUrl.trimEnd('/')}/v2/stocks/bars"
    AlpacaMarketType.CRYPTO -> error("native crypto ingestion uses websocket events")
    AlpacaMarketType.OPTIONS -> error("options bars backfill is not supported on the websocket lane")
  }

internal fun alpacaTradesBackfillUrl(config: ForwarderConfig): String =
  when (config.alpacaMarketType) {
    AlpacaMarketType.EQUITY -> "${config.alpacaBaseUrl.trimEnd('/')}/v2/stocks/trades"
    AlpacaMarketType.CRYPTO -> error("crypto trades backfill is not supported on the websocket lane")
    AlpacaMarketType.OPTIONS -> error("options trades backfill is not supported on the websocket lane")
  }

internal fun alpacaBarsBackfillNeedsFeed(config: ForwarderConfig): Boolean = config.alpacaMarketType != AlpacaMarketType.CRYPTO

internal fun alpacaBarsBackfillFeed(config: ForwarderConfig): String? =
  when {
    !alpacaBarsBackfillNeedsFeed(config) -> null
    config.alpacaFeed.equals("overnight", ignoreCase = true) -> "boats"
    else -> config.alpacaFeed
  }

internal data class AlpacaBarsBackfillWindow(
  val start: Instant,
  val end: Instant,
)

internal fun alpacaBarsBackfillWindow(
  now: Instant,
  lookbackHours: Long = DEFAULT_ALPACA_BARS_BACKFILL_LOOKBACK_HOURS,
): AlpacaBarsBackfillWindow =
  AlpacaBarsBackfillWindow(
    start = now.minus(Duration.ofHours(lookbackHours)),
    end = now,
  )

internal data class AlpacaBarsBackfillQuery(
  val symbols: String,
  val timeframe: String,
  val start: String,
  val end: String,
  val limit: String,
  val sort: String,
  val feed: String?,
  val pageToken: String?,
)

internal fun alpacaBarsBackfillQuery(
  config: ForwarderConfig,
  symbols: List<String>,
  window: AlpacaBarsBackfillWindow,
  pageToken: String? = null,
): AlpacaBarsBackfillQuery =
  AlpacaBarsBackfillQuery(
    symbols = symbols.joinToString(","),
    timeframe = "1Min",
    start = window.start.toString(),
    end = window.end.toString(),
    limit = ALPACA_BARS_BACKFILL_LIMIT.toString(),
    sort = "asc",
    feed = alpacaBarsBackfillFeed(config),
    pageToken = pageToken,
  )

internal data class AlpacaTradesBackfillQuery(
  val symbols: String,
  val start: String,
  val end: String,
  val limit: String,
  val sort: String,
  val feed: String?,
  val pageToken: String?,
)

internal fun alpacaTradesBackfillQuery(
  config: ForwarderConfig,
  symbols: List<String>,
  now: Instant,
  pageToken: String? = null,
  start: Instant = now.minus(Duration.ofHours(config.tradesBackfillLookbackHours)),
  limit: Int = ALPACA_TRADES_BACKFILL_LIMIT,
): AlpacaTradesBackfillQuery =
  AlpacaTradesBackfillQuery(
    symbols = symbols.joinToString(","),
    start = start.toString(),
    end = now.toString(),
    limit = limit.coerceIn(1, ALPACA_TRADES_BACKFILL_LIMIT).toString(),
    sort = "desc",
    feed = config.alpacaFeed,
    pageToken = pageToken,
  )

internal fun shardOwnsSymbol(
  symbol: String,
  shardCount: Int,
  shardIndex: Int,
): Boolean {
  if (shardCount <= 1) return true
  val crc = CRC32()
  crc.update(symbol.toByteArray(StandardCharsets.UTF_8))
  val bucket = (crc.value % shardCount.toLong()).toInt()
  return bucket == shardIndex
}

internal fun shardScopedDesiredSymbolsByChannel(
  config: ForwarderConfig,
  feedConfig: FeedRuntimeConfig,
  symbols: Collection<String>,
): Map<String, List<String>> =
  feedConfig.desiredSymbolsByChannel(symbols).mapValues { (_, channelSymbols) ->
    channelSymbols
      .map { it.trim().uppercase() }
      .filter { it.isNotEmpty() }
      .filter { feedConfig.symbolAllowlist.isEmpty() || it in feedConfig.symbolAllowlist }
      .filter { shardOwnsSymbol(it, config.shardCount, config.shardIndex) }
      .distinct()
  }

internal fun createIexSharingForSession(
  config: ForwarderConfig,
  feedConfig: FeedRuntimeConfig,
  primarySymbols: Collection<String>,
  relay: IexRelay?,
  nowMs: () -> Long,
): IexSharing? {
  if (!feedConfig.core || feedConfig.equityFeed != EquityFeed.Iex || config.jangarSymbolsUrl != null) return null
  val primaryPlan = shardScopedDesiredSymbolsByChannel(config, feedConfig, primarySymbols)
  val primaryUniverse =
    feedConfig.symbols
      .map { it.trim().uppercase() }
      .filter { it.isNotEmpty() }
      .filter { feedConfig.symbolAllowlist.isEmpty() || it in feedConfig.symbolAllowlist }
      .filter { shardOwnsSymbol(it, config.shardCount, config.shardIndex) }
      .distinct()
  return IexSharing(
    primary = primaryPlan,
    primaryUniverse = primaryUniverse,
    includeRelay = relay != null,
    nowMs = nowMs,
  )
}

internal fun tradeBackfillSymbols(
  desiredSymbolsByChannel: Map<String, List<String>>,
  latestMarketData: LatestMarketDataConfig?,
  symbolAllowlist: Set<String>,
  ownsSymbol: (String) -> Boolean = { true },
): List<String> =
  (desiredSymbolsByChannel["trades"].orEmpty() + latestMarketData?.tradeSymbols.orEmpty())
    .map { it.trim().uppercase() }
    .filter { it.isNotEmpty() }
    .filter { symbolAllowlist.isEmpty() || it in symbolAllowlist }
    .filter(ownsSymbol)
    .distinct()

internal fun alpacaMarketDataChannels(config: ForwarderConfig): List<String> = config.alpacaMarketDataChannels

internal fun barDedupKey(
  message: AlpacaMessage,
  feed: String? = null,
): String? =
  when (message) {
    is AlpacaBar ->
      listOfNotNull(feed, "bars", "${message.timestamp}-${message.symbol}", BarMarketPayload.from(message).canonicalKey()).joinToString(":")
    is AlpacaUpdatedBar ->
      listOfNotNull(
        feed,
        "updatedBars",
        "${message.timestamp}-${message.symbol}",
        BarMarketPayload.from(message).canonicalKey(),
      ).joinToString(":")
    else -> null
  }

internal fun quoteDedupKey(
  message: AlpacaQuote,
  feed: String,
): String =
  "$feed:quotes:${message.symbol}:${message.timestamp}:${message.bidPrice}:${message.bidSize}:" +
    "${message.askPrice}:${message.askSize}"

@Serializable
internal data class AlpacaBarsResponse(
  val bars: JsonElement? = null,
  val symbol: String? = null,
  @SerialName("next_page_token")
  val nextPageToken: String? = null,
)

@Serializable
internal data class AlpacaTradesResponse(
  val trades: JsonElement? = null,
  val symbol: String? = null,
  @SerialName("next_page_token")
  val nextPageToken: String? = null,
)

internal fun decodeAlpacaBarsResponse(
  payload: String,
  json: Json,
): AlpacaBarsResponse = json.decodeFromString(payload)

internal fun decodeAlpacaTradesResponse(
  payload: String,
  json: Json,
): AlpacaTradesResponse = json.decodeFromString(payload)

internal class MarketDataFeedRuntimeState(
  val config: FeedRuntimeConfig,
  appConfig: ForwarderConfig,
  nowMs: () -> Long,
) {
  val sequence = SeqTracker()
  val tradesDedup = DedupCache<String>(Duration.ofSeconds(appConfig.dedupTtlSeconds), appConfig.dedupMaxEntries)
  val quotesDedup = DedupCache<String>(Duration.ofSeconds(appConfig.dedupTtlSeconds), appConfig.dedupMaxEntries)
  val barsDedup = DedupCache<String>(Duration.ofSeconds(appConfig.dedupTtlSeconds), appConfig.dedupMaxEntries)
  val websocketReady = AtomicBoolean(false)
  val kafkaReady = AtomicBoolean(false)
  val websocketStatus = AtomicReference(AlpacaMarketDataWebsocketStatus())
  val errorClass = AtomicReference<ReadinessErrorClass?>(null)
  val kafkaFailureCount = AtomicInteger(0)
  val envelopeDropLogged = AtomicBoolean(false)
  val tradesBackfillDone = AtomicBoolean(false)
  val reconnectBackoff = ReconnectBackoff(appConfig.reconnectBaseMs, appConfig.reconnectMaxMs)
  val channelFreshness =
    MarketDataChannelFreshnessTracker(
      requiredChannels = config.channels,
      maxLagMs = appConfig.marketDataChannelFreshnessMaxMs,
      warmupMs = appConfig.marketDataChannelFreshnessWarmupMs,
      nowMs = nowMs,
      marketType = config.marketType,
      marketHolidays = appConfig.optionsMarketHolidays,
      equityFeed = config.equityFeed,
    )

  fun readiness(): MarketDataFeedReadiness {
    val channels = channelFreshness.snapshot()
    val websocket = websocketStatus.get()
    val ready =
      websocket.authOk && websocket.subscriptionOk && websocketReady.get() && kafkaReady.get() && channels.all { it.ready }
    return MarketDataFeedReadiness(
      feed = config.feed,
      core = config.core,
      ready = ready,
      authOk = websocket.authOk,
      subscriptionOk = websocket.subscriptionOk,
      kafkaReady = kafkaReady.get(),
      errorClass = errorClass.get()?.id ?: websocket.errorClass,
      channels = channels,
    )
  }
}

internal fun backfillProducerConfig(config: ForwarderConfig): ForwarderConfig =
  config.copy(
    kafka =
      config.kafka.copy(
        clientId = "${config.kafka.clientId}-backfill",
        bufferMemoryBytes = minOf(config.kafka.bufferMemoryBytes, BACKFILL_BUFFER_MEMORY_CAP_BYTES),
      ),
  )

class ForwarderApp(
  private val config: ForwarderConfig,
  private val producerFactory: (ForwarderConfig) -> KafkaProducer<String, String> = { cfg -> buildProducer(cfg.kafka) },
  private val nowMs: () -> Long = { System.currentTimeMillis() },
  private val json: Json =
    Json {
      encodeDefaults = true
      ignoreUnknownKeys = true
    },
  httpClient: HttpClient? = null,
  private val recoveryConsumerFactory: (ForwarderConfig, String) -> Consumer<String, String> = { cfg, suffix ->
    buildRecoveryConsumer(cfg, suffix)
  },
  private val startupBackfillGraceMs: Long = 2_000L,
  private val backfillBatchPacingMs: Long = 25L,
  private val retainedReadPacingMs: Long = 5L,
  private val tradeBackfillRetryBaseMs: Long = 30_000L,
  private val supplementalWsStaleAfterMs: Long = DEFAULT_SUPPLEMENTAL_WS_STALE_MS,
  private val supplementalWsResubscribeCooldownBaseMs: Long = DEFAULT_SUPPLEMENTAL_WS_RESUBSCRIBE_COOLDOWN_MS,
) {
  private val jsonObjectMapper = ObjectMapper()
  private val msgPackMapper = ObjectMapper(MessagePackFactory())
  private val scope = CoroutineScope(Dispatchers.Default)
  private val backfillDispatcher = Dispatchers.IO.limitedParallelism(1)
  private val backfillMutex = Mutex()
  private val coreStartupSettled = CompletableDeferred<Unit>()
  private val startupLiveTrades = BoundedTradeIdentitySet(MAX_STARTUP_TRADE_IDENTITIES)
  private val deliveredBackfillTrades = BoundedTradeIdentitySet(MAX_STARTUP_TRADE_IDENTITIES)
  private val optionsWsLastSuccessTs = AtomicReference<Instant?>(null)
  private val ready = AtomicBoolean(false)
  private val wsReady = AtomicBoolean(false)
  private val tradeUpdatesReady = AtomicBoolean(false)
  private val kafkaReady = AtomicBoolean(false)
  private val readinessErrorClass = AtomicReference<ReadinessErrorClass?>(null)
  private val alpacaErrorClass = AtomicReference<ReadinessErrorClass?>(null)
  private val tradeUpdatesErrorClass = AtomicReference<ReadinessErrorClass?>(null)
  private val kafkaErrorClass = AtomicReference<ReadinessErrorClass?>(null)
  private val reportedNotReadyClass = AtomicReference<ReadinessErrorClass?>(null)
  private val notReadyLivenessGate = NotReadyLivenessGate(config.healthNotReadyKillAfterMs, nowMs)
  private val notReadyLivenessLogged = AtomicBoolean(false)
  private val tradeUpdatesEnabled =
    config.enableTradeUpdates && !config.alpacaTradeStreamUrl.isNullOrBlank() && config.topics.tradeUpdates != null
  private val httpClient =
    httpClient ?: HttpClient(CIO) {
      config.marketDataProxyUrl?.let { url -> engine { proxy = ProxyBuilder.http(Url(url)) } }
      install(HttpTimeout) {
        connectTimeoutMillis = 5_000
        requestTimeoutMillis = 10_000
      }
      install(WebSockets) { pingInterval = WEBSOCKET_PING_INTERVAL_MS }
      install(ContentNegotiation) { json(this@ForwarderApp.json) }
    }
  private val metrics = ForwarderMetrics(Metrics.registry)
  private val marketDataFeeds = config.marketDataFeedConfigs().map { MarketDataFeedRuntimeState(it, config, nowMs) }
  private val coreMarketDataFeed = marketDataFeeds.single { it.config.core }
  private var iexRelay: IexRelay? = null
  private val supplementalWsFreshness =
    SupplementalWsFreshnessTracker(
      staleAfterMs = supplementalWsStaleAfterMs,
      resubscribeCooldownBaseMs = supplementalWsResubscribeCooldownBaseMs,
    )
  private val barRecovery =
    BarRecovery(
      lookback = Duration.ofHours(config.barsBackfillLookbackHours),
      batchPacingMs = backfillBatchPacingMs,
    )
  private val rest = AlpacaRestClient(config, this.httpClient)
  private val latestMarketData =
    config.latestMarketData?.let {
      LatestMarketDataPoller(
        config = it,
        baseUrl = config.alpacaBaseUrl,
        rest = rest,
        nowMs = nowMs,
        liveWebsocketEventAtMsByChannel = { supplementalWsFreshness.liveWebsocketEventAtMsByChannel() },
        onSampleDropped = { channel, _, reason ->
          metrics.recordMarketDataDrop(
            coreMarketDataFeed.config.marketType,
            coreMarketDataFeed.config.feed,
            channel,
            "latest_rest_$reason",
          )
        },
      )
    }
  private val tradeUpdatesReconnectBackoff = ReconnectBackoff(config.reconnectBaseMs, config.reconnectMaxMs)

  fun start(): Job {
    val job =
      scope.launch {
        logger.info {
          "dorvud-ws starting shard=${config.shardIndex}/${config.shardCount} " +
            "jangarSymbolsUrl=${config.jangarSymbolsUrl} feeds=${marketDataFeeds.map { it.config.feed }} " +
            "universeId=${config.universeContract?.id} universeSymbolHash=${config.universeContract?.symbolHash}"
        }
        val producer = producerFactory(config)
        val backfillProducer =
          if (config.enableBarsBackfill || config.enableTradesBackfill) {
            producerFactory(backfillProducerConfig(config))
          } else {
            null
          }
        val recoveryProducer = backfillProducer ?: producer
        if (config.aranzalIexRelay) {
          val primary = coreMarketDataFeed.config
          if (primary.equityFeed == EquityFeed.Iex && config.jangarSymbolsUrl == null &&
            alpacaMarketDataStreamUrl(config, primary) == "wss://stream.data.alpaca.markets/v2/iex"
          ) {
            try {
              iexRelay = IexRelay().also { it.start() }
            } catch (e: Exception) {
              if (e is CancellationException) throw e
              logger.error { "IEX relay unavailable, keeping primary plan only (${e.javaClass.simpleName})" }
            }
          } else {
            logger.error { "IEX relay requires a fixed primary IEX feed" }
          }
        }
        val tradeUpdatesSequence = SeqTracker()
        val tradeUpdatesDedup =
          if (tradeUpdatesEnabled) {
            DedupCache<String>(Duration.ofSeconds(config.dedupTtlSeconds), config.dedupMaxEntries)
          } else {
            null
          }

        val jobs =
          marketDataFeeds
            .map { feed ->
              launch {
                val symbolsTracker =
                  SymbolsTracker(
                    normalizeSymbols(feed.config.symbols, feed.config.symbolAllowlist),
                    config.jangarSymbolsUrl?.takeIf { feed.config.core }?.let { url ->
                      suspend {
                        runCatching { fetchDesiredSymbols(url) }
                          .getOrElse { err ->
                            if (err is CancellationException) throw err
                            throw RuntimeException("jangar desired symbols fetch failed url=$url", err)
                          }.let { symbols -> normalizeSymbols(symbols, feed.config.symbolAllowlist) }
                      }
                    },
                  )
                val barBackfill =
                  if (feed.config.core && config.enableBarsBackfill) {
                    launch {
                      if (startupBackfillGraceMs > 0) {
                        withTimeoutOrNull(startupBackfillGraceMs) {
                          coreStartupSettled.await()
                        }
                      }
                      while (isActive) {
                        try {
                          backfillMutex.withLock {
                            val symbols =
                              shardScopedDesiredSymbolsByChannel(
                                config,
                                feed.config,
                                symbolsTracker.refresh().symbols,
                              )["bars"].orEmpty()
                            val timeoutMs =
                              if (barRecovery.isFullScanDue(Instant.ofEpochMilli(nowMs()), symbols.toSet())) {
                                BAR_FULL_RECOVERY_TIMEOUT_MS
                              } else {
                                BAR_INCREMENTAL_RECOVERY_TIMEOUT_MS
                              }
                            val completed =
                              withTimeoutOrNull(timeoutMs) {
                                reconcileBars(recoveryProducer, feed.sequence, symbols)
                                true
                              }
                            if (completed == null) logger.warn { "bar recovery timed out; unacknowledged bars remain pending" }
                          }
                        } catch (error: CancellationException) {
                          throw error
                        } catch (error: Exception) {
                          logger.warn(error) { "bar recovery failed; unacknowledged bars remain pending" }
                        }
                        delay(60_000)
                      }
                    }
                  } else {
                    null
                  }
                try {
                  streamMarketDataLoop(producer, recoveryProducer, feed, symbolsTracker)
                } finally {
                  barBackfill?.cancel()
                }
              }
            }.toMutableList()

        config.latestMarketData?.let { latest ->
          val poller = latestMarketData
          if (poller != null) {
            val configured = poller.configuredChannels()
            val staggerMs =
              if (configured.size > 1) {
                minOf(latest.pollIntervalMs / configured.size, 500L)
              } else {
                0L
              }
            configured.forEachIndexed { index, channel ->
              jobs +=
                launch {
                  if (staggerMs > 0L && index > 0) {
                    delay(staggerMs * index)
                  }
                  while (isActive) {
                    val startedAtMs = nowMs()
                    pollLatestMarketDataChannel(producer, channel)
                    val remainingMs = latestPollDelayMs(latest.pollIntervalMs, startedAtMs, nowMs())
                    if (remainingMs > 0) delay(remainingMs) else yield()
                  }
                }
            }
          }
        }

        if (tradeUpdatesEnabled) {
          val tradeStreamUrl = config.alpacaTradeStreamUrl
          val tradeTopic = config.topics.tradeUpdates
          if (tradeStreamUrl.isNullOrBlank() || tradeTopic == null) {
            logger.warn {
              "trade_updates enabled but ALPACA_TRADE_STREAM_URL or TOPIC_TRADE_UPDATES missing; skipping"
            }
          } else {
            jobs +=
              launch {
                streamTradeUpdatesLoop(
                  producer,
                  tradeUpdatesSequence,
                  tradeUpdatesDedup
                    ?: DedupCache(Duration.ofSeconds(config.dedupTtlSeconds), config.dedupMaxEntries),
                  tradeStreamUrl,
                  tradeTopic,
                  config.topics.tradeUpdatesV2,
                )
              }
          }
        } else if (config.enableTradeUpdates) {
          logger.warn {
            "trade_updates enabled but missing ALPACA_TRADE_STREAM_URL or TOPIC_TRADE_UPDATES; " +
              "readiness will ignore trade updates"
          }
        }

        try {
          jobs.joinAll()
        } finally {
          markReady(false)
          wsReady.set(false)
          marketDataFeeds.forEach { feed ->
            feed.websocketReady.set(false)
            feed.kafkaReady.set(false)
          }
          tradeUpdatesReady.set(false)
          kafkaReady.set(false)
          iexRelay?.stop()
          if (backfillProducer != null && backfillProducer !== producer) {
            runCatching { backfillProducer.flush() }
            runCatching { backfillProducer.close() }
          }
          runCatching { producer.flush() }
          runCatching { producer.close() }
          runCatching { httpClient.close() }
        }
      }
    return job
  }

  fun stop() {
    markReady(false)
    scope.cancel()
  }

  fun isReady(): Boolean {
    refreshReadinessFromMarketDataChannels()
    return ready.get()
  }

  fun readinessInfo(): ReadinessInfo {
    refreshReadinessFromMarketDataChannels()
    val readyNow = ready.get()
    val gates = currentReadinessGates()
    val errorClassId = currentReadinessErrorClass(readyNow, gates)?.id
    val channelSnapshot = marketDataChannelSnapshot()
    val feedSnapshot = marketDataFeeds.map { it.readiness() }
    feedSnapshot.forEach { feed -> metrics.setMarketDataChannelReadiness(feed.feed, feed.channels) }
    return ReadinessInfo(
      status = if (readyNow) "ready" else "not_ready",
      ready = readyNow,
      errorClass = errorClassId,
      gates = gates,
      alpacaMarketDataWs = coreMarketDataFeed.websocketStatus.get(),
      marketDataChannels = channelSnapshot,
      marketDataFeeds = feedSnapshot,
      latestRestObservations = latestMarketData?.coverage(),
      marketDataUniverse =
        config.universeContract?.let { contract ->
          MarketDataUniverseInfo(
            id = contract.id,
            symbolHash = contract.symbolHash,
            symbols = contract.symbols,
          )
        },
    )
  }

  fun isAlive(): Boolean {
    if (!scope.coroutineContext.isActive) return false
    val staleNotReady = notReadyLivenessGate.shouldFailLiveness()
    if (staleNotReady && notReadyLivenessLogged.compareAndSet(false, true)) {
      val gates = currentReadinessGates()
      val errorClass = currentReadinessErrorClass(ready.get(), gates)?.id ?: ReadinessErrorClass.Unknown.id
      logger.error {
        "liveness failing after readiness remained false for >=${config.healthNotReadyKillAfterMs}ms " +
          "error_class=$errorClass gates=alpaca_ws:${gates.alpacaWs} kafka:${gates.kafka} " +
          "trade_updates:${gates.tradeUpdates} market_data_channels:${gates.marketDataChannels}"
      }
    }
    return !staleNotReady
  }

  private suspend fun streamMarketDataLoop(
    producer: KafkaProducer<String, String>,
    recoveryProducer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    symbolsTracker: SymbolsTracker,
  ) {
    var attempt = 0
    while (scope.isActive) {
      var proxyTunnelRetry = false
      try {
        ensureKafkaReady(producer, feed)
        streamMarketDataSession(producer, recoveryProducer, feed, symbolsTracker) {
          attempt = 0
        }
      } catch (e: SipAdmissionRejected) {
        recordMarketDataWsDisconnected(feed, e.errorClass)
        metrics.recordWsConnectError(e.errorClass)
        metrics.recordMarketDataWsConnectError(feed.config.feed, e.errorClass)
        recordFeedError(feed, e.errorClass)
        val requested =
          shardScopedDesiredSymbolsByChannel(config, feed.config, symbolsTracker.current())
            .values
            .sumOf { it.size }
        logger.error {
          "alpaca ws admission rejected feed=${feed.config.feed} code=${e.code} phase=${e.phase} " +
            "error_class=${e.errorClass.id} requested_symbol_channels=$requested reconnect=false"
        }
        return
      } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        ReadinessClassifier.classifyAlpacaHandshakeFailure(e)?.let { errorClass ->
          metrics.recordWsConnectError(errorClass)
          metrics.recordMarketDataWsConnectError(feed.config.feed, errorClass)
          recordFeedError(feed, errorClass)
          proxyTunnelRetry = errorClass == ReadinessErrorClass.AlpacaProxyTunnel
        }
        logger.warn(e) { "alpaca ws session ended feed=${feed.config.feed}" }
      } finally {
        setFeedWsReady(feed, false)
      }

      if (!scope.isActive) break
      if (proxyTunnelRetry && feed.config.core) {
        notReadyLivenessGate.recordMarketDataTunnelRetry(currentReadinessGates())
      }
      attempt += 1
      metrics.reconnects.increment()
      metrics.recordMarketDataReconnect(feed.config.feed)
      val delayMs = feed.reconnectBackoff.nextDelay(attempt)
      logger.warn { "alpaca ws reconnecting feed=${feed.config.feed} in ${delayMs}ms (attempt=$attempt)" }
      delay(delayMs)
    }
  }

  private suspend fun streamTradeUpdatesLoop(
    producer: KafkaProducer<String, String>,
    seq: SeqTracker,
    tradeUpdatesDedup: DedupCache<String>,
    streamUrl: String,
    topicV1: String,
    topicV2: String?,
  ) {
    var attempt = 0
    while (scope.isActive) {
      try {
        ensureKafkaReady(producer, coreMarketDataFeed)
        httpClient.streamAlpacaTradeUpdates(
          streamUrl = streamUrl,
          keyId = config.alpacaKeyId,
          secretKey = config.alpacaSecretKey,
          onReady = {
            setTradeUpdatesReady(true)
            attempt = 0
          },
          onUpdate = { update -> handleTradeUpdate(update.data, producer, seq, tradeUpdatesDedup, topicV1, topicV2) },
        )
      } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        ReadinessClassifier.classifyAlpacaHandshakeFailure(e)?.let { errorClass ->
          metrics.recordWsConnectError(errorClass)
          recordTradeUpdatesError(errorClass)
        }
        if (e is BrokerStreamAuthenticationException) {
          metrics.recordWsConnectError(ReadinessErrorClass.AlpacaAuth)
          recordTradeUpdatesError(ReadinessErrorClass.AlpacaAuth)
        }
        logger.warn { "alpaca trade_updates session ended failure_class=${e.javaClass.simpleName}" }
      } finally {
        setTradeUpdatesReady(false)
      }

      if (!scope.isActive) break
      attempt += 1
      metrics.reconnects.increment()
      val delayMs = tradeUpdatesReconnectBackoff.nextDelay(attempt)
      logger.warn { "alpaca trade_updates reconnecting in ${delayMs}ms (attempt=$attempt)" }
      delay(delayMs)
    }
  }

  private suspend fun streamMarketDataSession(
    producer: KafkaProducer<String, String>,
    recoveryProducer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    symbolsTracker: SymbolsTracker,
    onReady: () -> Unit,
  ): Unit =
    coroutineScope {
      val established = CompletableDeferred<Unit>()
      val streaming =
        async {
          val relay = iexRelay?.takeIf { feed === coreMarketDataFeed }
          try {
            receiveMarketDataSession(producer, recoveryProducer, feed, symbolsTracker, { established.complete(Unit) }, onReady, relay)
          } finally {
            relay?.disconnected()
          }
          check(established.isCompleted) { "alpaca market-data session closed before subscription feed=${feed.config.feed}" }
        }
      val acknowledged =
        withTimeoutOrNull(10_000) {
          established.await()
          true
        }
      check(acknowledged == true) { "alpaca market-data establishment timed out feed=${feed.config.feed} after 10000ms" }
      streaming.await()
    }

  private suspend fun receiveMarketDataSession(
    producer: KafkaProducer<String, String>,
    recoveryProducer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    symbolsTracker: SymbolsTracker,
    onEstablished: () -> Unit,
    onReady: () -> Unit,
    relay: IexRelay?,
  ) {
    val url = alpacaMarketDataStreamUrl(config, feed.config)
    val share =
      createIexSharingForSession(
        config = config,
        feedConfig = feed.config,
        primarySymbols = symbolsTracker.current(),
        relay = relay,
        nowMs = nowMs,
      )
    httpClient.webSocketWithBoundedCleanup({
      url(url)
      if (feed.config.marketType == AlpacaMarketType.OPTIONS) {
        header("Content-Type", "application/msgpack")
      }
    }) {
      val consolidatedSip = feed.config.sipUniverse != null
      var authOk = false
      var subscribedOk = false
      var admittedSymbolsByChannel = emptyMap<String, Set<String>>()
      val subscribedSince = AtomicReference<Instant?>(null)
      var lastProviderMarketDataAt: Instant? = null
      val lastOptionsMarketDataEventAt = AtomicReference<Instant?>(null)
      val starvationStatusPublished = AtomicBoolean(false)
      var readyNotified = false

      fun updateWsReady() {
        if (authOk && subscribedOk) onEstablished()
        val now = Instant.ofEpochMilli(nowMs())
        val eventStarved =
          optionsEventStarved(
            now = now,
            lastEventAt = lastOptionsMarketDataEventAt.get(),
            subscribedSince = subscribedSince.get(),
            subscribedCount = if (subscribedOk) 1 else 0,
            marketType = feed.config.marketType,
            marketHolidays = config.optionsMarketHolidays,
          )
        if (feed.config.marketType == AlpacaMarketType.OPTIONS) {
          metrics.setOptionsEventStarvation(eventStarved)
          if (eventStarved) {
            recordFeedError(feed, ReadinessErrorClass.OptionsEventStarvation)
          }
        }
        val nowReady = marketDataSessionReady(authOk, subscribedOk, eventStarved)
        setFeedWsReady(feed, nowReady)
        if (nowReady && !readyNotified) {
          onReady()
          readyNotified = true
        }
      }

      fun nextSupplementalMaintenanceDelayMs(): Long? {
        if (share == null || !authOk || !subscribedOk || share.pending) return null
        val retryDelay = share.nextRetryDelayMs()
        val staleDelay =
          supplementalWsFreshness.nextMaintenanceDelayMs(
            now = Instant.ofEpochMilli(nowMs()),
            marketHolidays = config.optionsMarketHolidays,
          )
        return listOfNotNull(retryDelay, staleDelay).minOrNull()?.coerceAtLeast(100L)
      }

      suspend fun decodeNextMessages(onMaintenanceTick: suspend () -> Unit = {}): List<AlpacaMessage> {
        val idleTimeoutMs = config.marketDataReadIdleTimeoutMs.coerceAtLeast(1L)
        var idleStartedNanos = System.nanoTime()
        while (true) {
          val elapsedIdleMs = (System.nanoTime() - idleStartedNanos) / 1_000_000L
          val remainingIdleMs = (idleTimeoutMs - elapsedIdleMs).coerceAtLeast(1L)
          val maintenanceDelayMs = nextSupplementalMaintenanceDelayMs()
          val waitMs = if (maintenanceDelayMs != null) minOf(remainingIdleMs, maintenanceDelayMs) else remainingIdleMs
          val frame =
            withTimeoutOrNull(waitMs) {
              incoming.receive()
            }
          if (frame == null) {
            val waitedElapsedMs = (System.nanoTime() - idleStartedNanos) / 1_000_000L
            if (maintenanceDelayMs != null && waitedElapsedMs < idleTimeoutMs) {
              onMaintenanceTick()
              continue
            }
            idleStartedNanos = System.nanoTime()
            updateWsReady()
            val reconnect =
              marketDataIdleRequiresReconnect(
                sessionReady = feed.websocketReady.get(),
                now = Instant.ofEpochMilli(nowMs()),
                marketType = feed.config.marketType,
                marketHolidays = config.optionsMarketHolidays,
                equityFeed = feed.config.equityFeed,
              )
            if (reconnect) {
              error("alpaca market-data websocket idle for ${config.marketDataReadIdleTimeoutMs}ms; reconnecting")
            }
            onMaintenanceTick()
            continue
          }

          val elements = decodeMarketDataFrame(frame)
          if (elements == null) {
            relay?.disconnected()
            return emptyList()
          }
          if (authOk) relay?.offer(frame, elements, share?.pending == true)
          val messages: List<JsonElement> =
            if (elements is JsonArray) elements.toList() else listOf(elements)
          val decoded =
            messages.mapNotNull { el ->
              if (share != null && !share.forPrimary(el) && !share.forSupplemental(el)) return@mapNotNull null
              try {
                if (feed.config.marketType == AlpacaMarketType.CRYPTO && el is JsonObject &&
                  (el["T"] as? JsonPrimitive)?.content in setOf("t", "q", "b", "u", "o")
                ) {
                  decodeAlpacaCryptoMessage(el)
                } else {
                  json.decodeFromJsonElement(AlpacaMessageSerializer, el)
                }
              } catch (e: SerializationException) {
                logger.warn(e) { "failed to decode alpaca message; dropping" }
                null
              }
            }
          if (consolidatedSip) {
            // Check admission errors before processing any market events in the same frame.
            for (message in decoded) {
              val code = (message as? AlpacaError)?.code ?: continue
              val rejection =
                when (code) {
                  405 -> ReadinessErrorClass.Alpaca405SymbolLimit
                  406 -> ReadinessErrorClass.Alpaca406SecondConnection
                  409 -> ReadinessErrorClass.Alpaca409InsufficientSubscription
                  else -> continue
                }
              val phase =
                if (!authOk) {
                  "auth"
                } else if (!subscribedOk) {
                  "subscribe"
                } else {
                  "stream"
                }
              throw SipAdmissionRejected(code, phase, rejection)
            }
          }
          return decoded
        }
      }

      val auth =
        buildJsonObject {
          put("action", "auth")
          put("key", config.alpacaKeyId)
          put("secret", config.alpacaSecretKey)
        }
      sendSerialized(auth)
      recordMarketDataWsDisconnected(feed)
      publishObservationStatus(producer, feed, "connecting")

      val subscribedSymbols = mutableSetOf<String>()
      val subscribedLock = Mutex()

      suspend fun awaitAuthOrThrow() {
        // Alpaca rejects subscribe requests before a successful auth handshake; if we get an error,
        // restart the session so the outer loop can apply backoff.
        while (isActive && !authOk) {
          decodeNextMessages().forEach { msg ->
            when (msg) {
              is AlpacaSuccess -> {
                if (msg.msg.contains("auth", ignoreCase = true)) {
                  authOk = true
                  recordMarketDataAuthSuccess(feed)
                  publishObservationStatus(producer, feed, "authenticated")
                  updateWsReady()
                }
              }
              is AlpacaError -> {
                authOk = false
                subscribedOk = false
                val errorClass = ReadinessClassifier.classifyAlpacaError(msg.code, msg.msg)
                recordMarketDataWsDisconnected(feed, errorClass)
                updateWsReady()
                metrics.recordWsConnectError(errorClass)
                metrics.recordMarketDataWsConnectError(feed.config.feed, errorClass)
                recordFeedError(feed, errorClass)
                publishObservationStatus(producer, feed, "degraded", errorClass, msg.msg)
                publishOptionsWsStatus(
                  producer = producer,
                  seq = feed.sequence,
                  subscribedCount = 0,
                  statusValue = optionsStatusForCode(msg.code),
                  errorCode = msg.code?.toString(),
                  errorDetail = msg.msg,
                  authOk = false,
                  subscriptionOk = false,
                  eventStarved = false,
                )
                logger.error { "alpaca auth error code=${msg.code} msg=${msg.msg} error_class=${errorClass.id}" }
                throw RuntimeException("alpaca auth error code=${msg.code} msg=${msg.msg} error_class=${errorClass.id}")
              }
              else -> {}
            }
          }
        }
        check(authOk) { "alpaca market-data session closed before authentication" }
      }

      suspend fun applySubscription(
        action: String,
        symbolsByChannel: Map<String, Collection<String>>,
      ) {
        val batchesByChannel =
          symbolsByChannel.keys.associateWith { channel ->
            symbolsByChannel[channel]
              .orEmpty()
              .map { it.trim().uppercase() }
              .filter { it.isNotEmpty() }
              .distinct()
              .chunked(config.subscribeBatchSize)
          }
        val batchCount = batchesByChannel.values.maxOfOrNull { it.size } ?: 0
        repeat(batchCount) { batchIndex ->
          val request =
            buildJsonObject {
              put("action", action)
              batchesByChannel.forEach { (channel, batches) ->
                val batch = batches.getOrNull(batchIndex) ?: return@forEach
                put(channel, buildJsonArray { batch.forEach { add(JsonPrimitive(it)) } })
              }
            }
          sendSerialized(request)
        }
      }

      suspend fun applySubscribe(symbols: List<String>) =
        applySubscription(
          "subscribe",
          shardScopedDesiredSymbolsByChannel(config, feed.config, symbols),
        )

      suspend fun applySubscribeByChannel(symbolsByChannel: Map<String, Collection<String>>) =
        applySubscription("subscribe", symbolsByChannel)

      suspend fun applyUnsubscribe(symbols: List<String>) =
        applySubscription(
          "unsubscribe",
          feed.config.channels.associateWith { symbols },
        )

      suspend fun desiredSymbols(): SymbolsRefreshResult {
        val refreshed = symbolsTracker.refresh()
        if (refreshed.hadError) {
          metrics.recordDesiredSymbolsFetchFailure(refreshed.failureReason ?: "unknown")
          logger.warn {
            "failed to poll desired symbols; keeping last-known list reason=${refreshed.failureReason ?: "unknown"}"
          }
        } else {
          metrics.recordDesiredSymbolsFetchSuccess()
        }
        return refreshed
      }

      val initial = desiredSymbols().symbols
      if (initial.isEmpty()) {
        logger.warn { "dorvud-ws received empty symbol list" }
      } else {
        logger.info { "dorvud-ws initial symbols=$initial count=${initial.size}" }
      }

      awaitAuthOrThrow()
      val initialSymbolsByChannel = shardScopedDesiredSymbolsByChannel(config, feed.config, initial)
      applySubscribeByChannel(initialSymbolsByChannel)
      val initialTradeSymbols =
        tradeBackfillSymbols(
          desiredSymbolsByChannel = initialSymbolsByChannel,
          latestMarketData = config.latestMarketData,
          symbolAllowlist = feed.config.symbolAllowlist,
          ownsSymbol = ::ownsSymbol,
        )
      val tradesBackfill =
        if (feed.config.core && config.enableTradesBackfill && initialTradeSymbols.isNotEmpty()) {
          launch {
            if (startupBackfillGraceMs > 0) {
              withTimeoutOrNull(startupBackfillGraceMs) {
                coreStartupSettled.await()
              }
            }
            var retryDelayMs = tradeBackfillRetryBaseMs
            while (isActive && !coreMarketDataFeed.tradesBackfillDone.get()) {
              maybeBackfillTrades(recoveryProducer, feed.sequence, initialTradeSymbols)
              if (coreMarketDataFeed.tradesBackfillDone.get() || retryDelayMs <= 0L) break
              delay(retryDelayMs)
              retryDelayMs = (retryDelayMs * 2L).coerceAtMost(TRADE_BACKFILL_RETRY_MAX_MS)
            }
          }
        } else {
          null
        }

      val poller =
        config.jangarSymbolsUrl?.takeIf { feed.config.core }?.let {
          launch {
            while (isActive) {
              delay(config.symbolsPollIntervalMs)
              val desired = desiredSymbols().symbols
              val updates = subscribedLock.withLock { subscriptionUpdates(desired, subscribedSymbols) }

              updates.forEach { update ->
                when (update.action) {
                  SubscriptionAction.Unsubscribe -> {
                    logger.info { "unsubscribing ${update.symbols.size} symbols symbols=${update.symbols}" }
                    applyUnsubscribe(update.symbols)
                  }
                  SubscriptionAction.Subscribe -> {
                    logger.info { "subscribing ${update.symbols.size} symbols symbols=${update.symbols}" }
                    applySubscribe(update.symbols)
                  }
                }
              }
              if (feed.config.marketType == AlpacaMarketType.OPTIONS && updates.isNotEmpty()) {
                publishOptionsWsStatus(
                  producer = producer,
                  seq = feed.sequence,
                  subscribedCount = desired.size,
                  statusValue = "ok",
                  authOk = authOk,
                  subscriptionOk = subscribedOk,
                  eventStarved = false,
                  lastEventTs = lastOptionsMarketDataEventAt.get(),
                )
              }
              if (feed.config.core) {
                maybeBackfillTrades(recoveryProducer, feed.sequence, desired)
              }
            }
          }
        }
      val starvationMonitor =
        if (feed.config.marketType == AlpacaMarketType.OPTIONS) {
          launch {
            while (isActive) {
              delay(15_000)
              val subscribedCount =
                subscribedLock.withLock {
                  subscribedSymbols.size
                }
              val eventStarved =
                optionsEventStarved(
                  now = Instant.ofEpochMilli(nowMs()),
                  lastEventAt = lastOptionsMarketDataEventAt.get(),
                  subscribedSince = subscribedSince.get(),
                  subscribedCount = subscribedCount,
                  marketType = feed.config.marketType,
                  marketHolidays = config.optionsMarketHolidays,
                )
              metrics.setOptionsEventStarvation(eventStarved)
              if (eventStarved) {
                recordFeedError(feed, ReadinessErrorClass.OptionsEventStarvation)
                setFeedWsReady(feed, false)
                if (starvationStatusPublished.compareAndSet(false, true)) {
                  publishOptionsWsStatus(
                    producer = producer,
                    seq = feed.sequence,
                    subscribedCount = subscribedCount,
                    statusValue = "degraded",
                    errorCode = ReadinessErrorClass.OptionsEventStarvation.id,
                    errorDetail = "options websocket is subscribed during regular market hours but has not received quote or trade events",
                    authOk = authOk,
                    subscriptionOk = subscribedCount > 0,
                    eventStarved = true,
                    lastEventTs = lastOptionsMarketDataEventAt.get(),
                  )
                }
              }
            }
          }
        } else {
          null
        }

      suspend fun maybeAdvanceSupplemental() {
        if (share == null || !authOk || !subscribedOk || share.pending) return
        val next = share.nextSupplementalRequest()
        if (next != null) {
          applySubscribeByChannel(next)
          return
        }
        val staleResubscribe =
          supplementalWsFreshness.staleResubscribeRequest(
            now = Instant.ofEpochMilli(nowMs()),
            marketHolidays = config.optionsMarketHolidays,
          )
        if (staleResubscribe != null && share.beginSupplementalResubscribe(staleResubscribe)) {
          logger.warn {
            "supplemental IEX websocket channels stale during RTH; issuing bounded resubscribe " +
              "channels=${staleResubscribe.mapValues { it.value.size }}"
          }
          applySubscribeByChannel(staleResubscribe)
        }
      }

      try {
        while (isActive) {
          decodeNextMessages(onMaintenanceTick = ::maybeAdvanceSupplemental).forEach { msg ->
            when (msg) {
              is AlpacaSuccess -> {
                if (msg.msg.contains("auth", ignoreCase = true)) {
                  authOk = true
                  recordMarketDataAuthSuccess(feed)
                  updateWsReady()
                }
                return@forEach
              }
              is AlpacaSubscription -> {
                val primaryAck = share?.forPrimary(msg) ?: msg
                if (share != null) {
                  supplementalWsFreshness.updateAdmitted(share.admittedSupplementalByChannel(), nowMs())
                }
                val actualSubscribedByChannel = primaryAck.subscribedSymbolsByChannel(feed.config.channels)
                val desiredSymbolsByChannel = shardScopedDesiredSymbolsByChannel(config, feed.config, symbolsTracker.current())
                if (consolidatedSip) {
                  check(
                    actualSubscribedByChannel.all { (channel, symbols) ->
                      desiredSymbolsByChannel.getValue(channel).containsAll(symbols)
                    },
                  ) { "consolidated SIP acknowledgement contains unrequested symbols" }
                }
                val actualSubscribed = actualSubscribedByChannel.values.flatten().toSet()
                val missingByChannel =
                  missingDesiredSymbolsByChannel(desiredSymbolsByChannel, actualSubscribedByChannel)
                val missing = missingByChannel.values.flatten().distinct()
                val wsStatus =
                  primaryAck.toMarketDataWebsocketStatus(
                    previous = feed.websocketStatus.get(),
                    desiredSymbolsByChannel = desiredSymbolsByChannel,
                    authOk = authOk,
                    nowMs = nowMs(),
                  )
                feed.websocketStatus.set(wsStatus)
                if (consolidatedSip || feed.config.marketType == AlpacaMarketType.CRYPTO) {
                  admittedSymbolsByChannel = actualSubscribedByChannel
                }
                subscribedLock.withLock {
                  subscribedSymbols.clear()
                  subscribedSymbols.addAll(actualSubscribed)
                }
                if (actualSubscribed.isNotEmpty()) {
                  subscribedSince.compareAndSet(null, Instant.ofEpochMilli(nowMs()))
                  feed.channelFreshness.recordSubscriptionByChannel(actualSubscribedByChannel)
                } else {
                  subscribedSince.set(null)
                  lastOptionsMarketDataEventAt.set(null)
                  feed.channelFreshness.clearSubscription()
                }
                subscribedOk = wsStatus.subscriptionOk
                updateWsReady()
                if (feed.config.core && subscribedOk) {
                  coreStartupSettled.complete(Unit)
                }
                if (subscribedOk) {
                  val additional = share?.afterPrimaryAck() ?: share?.nextSupplementalRequest()
                  additional?.let { applySubscribeByChannel(it) }
                }
                publishObservationStatus(
                  producer,
                  feed,
                  if (subscribedOk) "ready" else "degraded",
                  if (subscribedOk) null else ReadinessErrorClass.Unknown,
                  if (subscribedOk) null else "subscription acknowledgement is incomplete",
                )
                if (missingByChannel.isNotEmpty()) {
                  logger.warn {
                    val missingSummary = missingByChannel.mapValues { (_, symbols) -> symbols.size }
                    val subscribedSummary = actualSubscribedByChannel.mapValues { (_, symbols) -> symbols.size }
                    "alpaca subscription missing desired symbols channels=$missingSummary symbols=$missing " +
                      "subscribed_channels=$subscribedSummary subscribed_count=${actualSubscribed.size}"
                  }
                  applySubscribeByChannel(missingByChannel)
                }
                publishOptionsWsStatus(
                  producer = producer,
                  seq = feed.sequence,
                  subscribedCount =
                    subscribedLock.withLock {
                      subscribedSymbols.size
                    },
                  statusValue = "ok",
                  authOk = authOk,
                  subscriptionOk = subscribedOk,
                  eventStarved = false,
                  lastEventTs = lastOptionsMarketDataEventAt.get(),
                )
                return@forEach
              }
              is AlpacaError -> {
                if (share?.rejectedAddition(msg.code) == true) {
                  logger.warn { "Alpaca declined additional IEX coverage (405), retaining acknowledged subscriptions" }
                  if (subscribedOk) {
                    share.nextSupplementalRequest()?.let { applySubscribeByChannel(it) }
                  }
                  return@forEach
                }
                authOk = false
                subscribedOk = false
                val errorClass = ReadinessClassifier.classifyAlpacaError(msg.code, msg.msg)
                recordMarketDataWsDisconnected(feed, errorClass)
                updateWsReady()
                metrics.recordWsConnectError(errorClass)
                metrics.recordMarketDataWsConnectError(feed.config.feed, errorClass)
                recordFeedError(feed, errorClass)
                publishObservationStatus(producer, feed, "degraded", errorClass, msg.msg)
                publishOptionsWsStatus(
                  producer = producer,
                  seq = feed.sequence,
                  subscribedCount =
                    subscribedLock.withLock {
                      subscribedSymbols.size
                    },
                  statusValue = optionsStatusForCode(msg.code),
                  errorCode = msg.code?.toString(),
                  errorDetail = msg.msg,
                  authOk = false,
                  subscriptionOk = false,
                  eventStarved = false,
                  lastEventTs = lastOptionsMarketDataEventAt.get(),
                )
                logger.error { "alpaca error code=${msg.code} msg=${msg.msg} error_class=${errorClass.id}" }
                throw RuntimeException("alpaca error code=${msg.code} msg=${msg.msg}")
              }
              else -> {
                val observed = observedMarketDataMessage(msg)
                if (consolidatedSip && observed == null) return@forEach
                if (observed != null && (consolidatedSip || feed.config.marketType == AlpacaMarketType.CRYPTO) &&
                  (
                    !authOk || !subscribedOk ||
                      observed.symbol !in admittedSymbolsByChannel[canonicalMarketDataChannel(observed.channel)].orEmpty()
                  )
                ) {
                  return@forEach
                }
                val primaryEvent = share == null || share.isPrimaryMessage(msg)
                if (observed != null && primaryEvent) {
                  lastProviderMarketDataAt = Instant.ofEpochMilli(nowMs())
                  metrics.recordProviderMessage(feed.config.marketType, feed.config.feed, observed.channel)
                  feed.channelFreshness.recordProviderEvent(observed.channel, observed.symbol)
                  if (feed.config.marketType == AlpacaMarketType.OPTIONS && observed.isQuoteOrTrade) {
                    lastOptionsMarketDataEventAt.set(Instant.ofEpochMilli(nowMs()))
                    starvationStatusPublished.set(false)
                    metrics.setOptionsEventStarvation(false)
                    updateWsReady()
                  }
                }
                val channel =
                  handleMessage(
                    msg,
                    producer,
                    feed,
                    trackChannelFreshness = primaryEvent,
                    recordSupplementalDelivery = share != null && !primaryEvent,
                  )
                if (feed.config.marketType == AlpacaMarketType.OPTIONS && channel in setOf("trade", "trades", "quote", "quotes")) {
                  lastOptionsMarketDataEventAt.set(Instant.ofEpochMilli(nowMs()))
                  starvationStatusPublished.set(false)
                  metrics.setOptionsEventStarvation(false)
                  updateWsReady()
                }
              }
            }
          }
          maybeAdvanceSupplemental()
          if (
            providerMarketDataIdleRequiresReconnect(
              subscribedAt = subscribedSince.get(),
              lastProviderMarketDataAt = lastProviderMarketDataAt,
              now = Instant.ofEpochMilli(nowMs()),
              marketType = feed.config.marketType,
              marketHolidays = config.optionsMarketHolidays,
              equityFeed = feed.config.equityFeed,
              idleTimeoutMs = config.marketDataReadIdleTimeoutMs,
              sharedIex = share != null,
            )
          ) {
            error("alpaca websocket feed=${feed.config.feed} received no provider market data for ${config.marketDataReadIdleTimeoutMs}ms")
          }
        }
      } finally {
        if (share != null) {
          supplementalWsFreshness.reset()
        }
        tradesBackfill?.cancel()
        poller?.cancel()
        starvationMonitor?.cancel()
        recordMarketDataWsDisconnected(feed)
        publishObservationStatus(producer, feed, "disconnected", feed.errorClass.get(), "market-data session closed")
        if (feed.config.marketType == AlpacaMarketType.OPTIONS) {
          publishOptionsWsStatus(
            producer = producer,
            seq = feed.sequence,
            subscribedCount = 0,
            statusValue = "degraded",
            errorCode = "session_closed",
            errorDetail = "alpaca market-data websocket session closed",
            authOk = authOk,
            subscriptionOk = subscribedOk,
            eventStarved = false,
            lastEventTs = lastOptionsMarketDataEventAt.get(),
          )
        }
      }
    }
  }

  private suspend fun fetchDesiredSymbols(url: String): List<String> {
    val payload: String = httpClient.get(url).body()
    val element = json.parseToJsonElement(payload)
    return when (element) {
      is JsonObject ->
        extractSymbols(element["symbols"])
          .ifEmpty { extractSymbols(element["contracts"]) }
          .ifEmpty { extractSymbols(element["hot_symbols"]) }
      is JsonArray -> extractSymbols(element)
      else -> emptyList()
    }
  }

  private fun normalizeSymbols(
    symbols: List<String>,
    symbolAllowlist: Set<String>,
  ): List<String> =
    symbols
      .map { it.trim().uppercase() }
      .filter { it.isNotEmpty() }
      .filter { symbolAllowlist.isEmpty() || it in symbolAllowlist }
      .filter { ownsSymbol(it) }
      .distinct()

  private fun ownsSymbol(symbol: String): Boolean = shardOwnsSymbol(symbol, config.shardCount, config.shardIndex)

  private fun handleTradeUpdate(
    data: JsonObject,
    producer: KafkaProducer<String, String>,
    seq: SeqTracker,
    tradeUpdatesDedup: DedupCache<String>,
    topicV1: String,
    topicV2: String?,
  ) {
    val order = data["order"] as? JsonObject
    val symbol = order?.get("symbol")?.jsonPrimitive?.contentOrNull ?: "UNKNOWN"
    val eventTs =
      data["timestamp"]?.jsonPrimitive?.contentOrNull
        ?: data["t"]?.jsonPrimitive?.contentOrNull
        ?: order?.get("submitted_at")?.jsonPrimitive?.contentOrNull
        ?: Instant.now().toString()

    val orderId =
      order?.get("id")?.jsonPrimitive?.contentOrNull
        ?: order?.get("client_order_id")?.jsonPrimitive?.contentOrNull
    val eventType =
      data["event"]?.jsonPrimitive?.contentOrNull
        ?: data["event_type"]?.jsonPrimitive?.contentOrNull
    val status = order?.get("status")?.jsonPrimitive?.contentOrNull
    val eventKeyTs =
      data["timestamp"]?.jsonPrimitive?.contentOrNull
        ?: data["t"]?.jsonPrimitive?.contentOrNull
        ?: order?.get("updated_at")?.jsonPrimitive?.contentOrNull
        ?: order?.get("submitted_at")?.jsonPrimitive?.contentOrNull

    val dedupKey =
      if (orderId != null) {
        listOfNotNull(orderId, eventType, status, eventKeyTs).joinToString(":")
      } else if (eventKeyTs != null) {
        "$symbol:$eventKeyTs"
      } else {
        null
      }

    if (dedupKey != null && tradeUpdatesDedup.isDuplicate(dedupKey)) {
      metrics.recordDedup("trade_updates")
      return
    }

    val env: Envelope<JsonElement> =
      Envelope(
        ingestTs = Instant.now(),
        eventTs = runCatching { Instant.parse(eventTs) }.getOrElse { Instant.now() },
        feed = "alpaca",
        channel = "trade_updates",
        symbol = symbol,
        seq = seq.next(symbol),
        payload = data,
        isFinal = true,
        source = "ws",
      )

    recordLag(env)
    sendKafka(producer, topicV1, env)
    if (!topicV2.isNullOrBlank()) {
      val payloadV2 =
        buildJsonObject {
          data.forEach { (key, value) -> put(key, value) }
          config.torghutAccountLabel?.let { put("account_label", JsonPrimitive(it)) }
        }
      val envV2: Envelope<JsonElement> =
        Envelope(
          ingestTs = env.ingestTs,
          eventTs = env.eventTs,
          feed = env.feed,
          channel = env.channel,
          symbol = env.symbol,
          seq = env.seq,
          payload = payloadV2,
          accountLabel = config.torghutAccountLabel,
          isFinal = true,
          source = env.source,
          version = 2,
        )
      sendKafka(producer, topicV2, envV2)
    }
  }

  internal suspend fun pollLatestMarketData(producer: KafkaProducer<String, String>) {
    latestMarketData?.pollBatch(coreMarketDataFeed.sequence::next, coreMarketDataFeed.channelFreshness) { envelopes, onAcknowledged ->
      publishLatestMarketDataBatch(producer, envelopes, onAcknowledged)
    }
  }

  internal suspend fun pollLatestMarketDataChannel(
    producer: KafkaProducer<String, String>,
    channel: LatestMarketDataChannel,
  ) {
    latestMarketData?.pollChannelBatch(
      channel,
      coreMarketDataFeed.sequence::next,
      coreMarketDataFeed.channelFreshness,
    ) { envelopes, onAcknowledged ->
      publishLatestMarketDataBatch(producer, envelopes, onAcknowledged)
    }
  }

  private suspend fun publishLatestMarketDataBatch(
    producer: KafkaProducer<String, String>,
    envelopes: List<Envelope<JsonElement>>,
    onAcknowledged: (Envelope<JsonElement>) -> Unit,
  ) {
    // Enqueue all envelopes for the channel before awaiting broker acks so Kafka batches across partitions
    // in a single linger window instead of paying KAFKA_LINGER_MS serially per symbol.
    val deliveries = ArrayList<Pair<Envelope<JsonElement>, CompletableDeferred<Unit>>>(envelopes.size)
    for (envelope in envelopes) {
      currentCoroutineContext().ensureActive()
      val topic = requireNotNull(coreMarketDataFeed.config.topicFor(envelope.channel))
      recordLag(envelope, coreMarketDataFeed)
      val delivered = CompletableDeferred<Unit>()
      runInterruptible(Dispatchers.IO) {
        sendKafka(producer, topic, envelope, onCompletion = { error ->
          if (error == null) delivered.complete(Unit) else delivered.completeExceptionally(error)
        })
      }
      currentCoroutineContext().ensureActive()
      deliveries += envelope to delivered
    }
    var firstFailure: Throwable? = null
    for ((envelope, delivered) in deliveries) {
      try {
        delivered.await()
        onAcknowledged(envelope)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        if (firstFailure == null) firstFailure = error
      }
    }
    if (firstFailure != null) throw firstFailure
  }

  internal suspend fun reconcileBars(
    producer: KafkaProducer<String, String>,
    seq: SeqTracker,
    symbols: List<String>,
  ) {
    if (!config.enableBarsBackfill) return
    val barsTopic = config.topics.bars1m ?: return
    if (symbols.isEmpty()) return
    val source =
      BarRecoverySourceIdentity(
        topic = barsTopic,
        feed = config.alpacaFeed,
        equityFeed = coreMarketDataFeed.config.equityFeed,
        sipUniverse = coreMarketDataFeed.config.sipUniverse,
      )
    val result =
      withContext(backfillDispatcher) {
        barRecovery.reconcile(
          now = Instant.ofEpochMilli(nowMs()),
          symbols = symbols.toSet(),
          seed = { window, missingSymbols ->
            readRetainedBarsForRecovery(
              consumerFactory = { recoveryConsumerFactory(config, "bar-recovery") },
              source = source,
              window = window,
              symbols = missingSymbols,
              json = json,
              pollPacingMs = retainedReadPacingMs,
            ).values
          },
          fetch = { window -> fetchBackfillBars(symbols, window) },
          publish = { publication, admitPublish ->
            val bar = publication.bar
            val eventTime = Instant.parse(bar.timestamp)
            val channel = if (publication.correction) "updatedBars" else "bars"
            val payload =
              if (publication.correction) {
                json.encodeToJsonElement(AlpacaUpdatedBar.serializer(), bar.toUpdatedBar())
              } else {
                json.encodeToJsonElement(AlpacaBar.serializer(), bar)
              }
            val barValues = BarMarketPayload.from(bar)
            val delivered = CompletableDeferred<Unit>()
            val ingestTs = admitPublish(nowMs())
            if (ingestTs != null) {
              // Stay on the recovery dispatcher so undispatched batches preserve send order.
              runInterruptible {
                val env =
                  Envelope(
                    ingestTs = ingestTs,
                    eventTs = eventTime,
                    feed = config.alpacaFeed,
                    channel = channel,
                    symbol = bar.symbol,
                    seq = seq.next("bars:${bar.symbol}"),
                    payload = payload,
                    provider = "alpaca",
                    marketSession = classifyMarketSession(eventTime).id,
                    delayClass = coreMarketDataFeed.config.equityFeed?.let { marketDataDelayClass(it, channel).id },
                    isFinal = true,
                    source = "rest",
                    version = 2,
                  )
                recordLag(env, coreMarketDataFeed)
                sendBackfillKafka(
                  producer = producer,
                  topic = barsTopic,
                  env = env,
                  onCompletion = { error ->
                    if (error == null) delivered.complete(Unit) else delivered.completeExceptionally(error)
                  },
                  deliveredBarPayload = barValues,
                )
              }
              delivered.await()
            }
          },
        )
      }
    logger.info {
      "bar recovery checked=${result.observed} published=${result.published} corrections=${result.corrections} seeded=${result.seeded} " +
        "feed=${config.alpacaFeed} start=${result.window.start} end=${result.window.end}"
    }
  }

  private suspend fun maybeBackfillTrades(
    producer: KafkaProducer<String, String>,
    seq: SeqTracker,
    symbols: List<String>,
  ) {
    if (!config.enableTradesBackfill) return
    val normalizedSymbols = symbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.distinct()
    if (normalizedSymbols.isEmpty()) return
    if (coreMarketDataFeed.tradesBackfillDone.get()) return

    backfillMutex.withLock {
      if (coreMarketDataFeed.tradesBackfillDone.get()) return
      try {
        withContext(backfillDispatcher) {
          val requestNow = Instant.ofEpochMilli(nowMs())
          val lookbackStart = requestNow.minus(Duration.ofHours(config.tradesBackfillLookbackHours))
          val lookbackWindow = AlpacaBarsBackfillWindow(lookbackStart, requestNow)
          val source =
            TradeRecoverySourceIdentity(
              topic = config.topics.trades,
              feed = config.alpacaFeed,
              equityFeed = coreMarketDataFeed.config.equityFeed,
              sipUniverse = coreMarketDataFeed.config.sipUniverse,
            )
          val seed =
            try {
              readRetainedTradesForRecovery(
                consumerFactory = { recoveryConsumerFactory(config, "trade-recovery") },
                source = source,
                lookbackWindow = lookbackWindow,
                symbols = normalizedSymbols.toSet(),
                json = json,
                pollPacingMs = retainedReadPacingMs,
              )
            } catch (error: CancellationException) {
              throw error
            } catch (error: Exception) {
              logger.warn(error) { "Retained Kafka trades unavailable; continuing full bounded trades backfill" }
              RetainedTradesSeed()
            }
          // Always fetch the full bounded lookback (sort=desc) because prior live trades do not prove recovery finished.
          val trades = fetchBackfillTrades(normalizedSymbols, lookbackStart, requestNow)
          if (trades.isEmpty()) {
            coreMarketDataFeed.tradesBackfillDone.set(true)
            startupLiveTrades.clear()
            deliveredBackfillTrades.clear()
            logger.warn {
              "trades backfill returned 0 records seeded=${seed.scannedRecords} " +
                "lookback_hours=${config.tradesBackfillLookbackHours} feed=${config.alpacaFeed} " +
                "start=$lookbackStart end=$requestNow"
            }
            return@withContext
          }
          val candidates =
            trades.sortedWith(
              compareBy(
                { parseAlpacaEventInstant(it.timestamp) ?: Instant.EPOCH },
                { it.id ?: Long.MIN_VALUE },
              ),
            )
          var published = 0
          var cursor = 0
          while (cursor < candidates.size) {
            currentCoroutineContext().ensureActive()
            val chunk = ArrayList<Pair<AlpacaTrade, TradeIdentity?>>(minOf(TRADE_BACKFILL_BATCH_SIZE, candidates.size - cursor))
            while (cursor < candidates.size && chunk.size < TRADE_BACKFILL_BATCH_SIZE) {
              val trade = candidates[cursor++]
              val identity = TradeIdentity.from(trade)
              // Recheck live/delivered sets right before enqueueing so WS trades acked mid-recovery are not duplicated.
              if (!seed.isKnown(trade) &&
                (identity == null || (identity !in startupLiveTrades && identity !in deliveredBackfillTrades))
              ) {
                chunk += trade to identity
              }
            }
            if (chunk.isEmpty()) continue
            val deliveries = ArrayList<CompletableDeferred<Unit>>(chunk.size)
            for ((trade, identity) in chunk) {
              currentCoroutineContext().ensureActive()
              val eventTime = Instant.parse(trade.timestamp)
              val env =
                Envelope(
                  ingestTs = Instant.ofEpochMilli(nowMs()),
                  eventTs = eventTime,
                  feed = config.alpacaFeed,
                  channel = "trades",
                  symbol = trade.symbol,
                  seq = seq.next("trades:${trade.symbol}"),
                  payload = json.encodeToJsonElement(AlpacaTrade.serializer(), trade),
                  provider = "alpaca",
                  marketSession = classifyMarketSession(eventTime).id,
                  delayClass = coreMarketDataFeed.config.equityFeed?.let { marketDataDelayClass(it, "trades").id },
                  isFinal = true,
                  source = "rest",
                  version = 2,
                )
              recordLag(env, coreMarketDataFeed)
              val delivered = CompletableDeferred<Unit>()
              runInterruptible {
                sendBackfillKafka(
                  producer = producer,
                  topic = config.topics.trades,
                  env = env,
                  tradeIdentity = identity,
                  onCompletion = { error ->
                    if (error == null) delivered.complete(Unit) else delivered.completeExceptionally(error)
                  },
                )
              }
              deliveries += delivered
            }
            var firstFailure: Throwable? = null
            for (delivered in deliveries) {
              try {
                delivered.await()
              } catch (error: CancellationException) {
                throw error
              } catch (error: Throwable) {
                if (firstFailure == null) firstFailure = error
              }
            }
            if (firstFailure != null) throw firstFailure
            published += chunk.size
            if (backfillBatchPacingMs > 0 && cursor < candidates.size) {
              delay(backfillBatchPacingMs)
            }
          }
          coreMarketDataFeed.tradesBackfillDone.set(true)
          startupLiveTrades.clear()
          deliveredBackfillTrades.clear()
          logger.info {
            "trades backfill checked=${trades.size} published=$published seeded=${seed.scannedRecords} " +
              "lookback_hours=${config.tradesBackfillLookbackHours} feed=${config.alpacaFeed} " +
              "start=$lookbackStart end=$requestNow"
          }
        }
      } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        logger.warn(e) { "trades backfill failed; will retry with backoff" }
      }
    }
  }

  private suspend fun fetchBackfillTrades(
    symbols: List<String>,
    start: Instant,
    requestNow: Instant,
  ): List<AlpacaTrade> {
    if (symbols.isEmpty()) return emptyList()
    val trades = mutableListOf<AlpacaTrade>()
    if (coreMarketDataFeed.config.sipUniverse != null || symbols.size == 1) {
      for (chunk in symbols.chunked(config.subscribeBatchSize)) {
        if (trades.size >= config.tradesBackfillMaxRecords) break
        val remaining = config.tradesBackfillMaxRecords - trades.size
        trades += fetchBackfillTradesChunk(chunk, start, requestNow, remaining)
      }
      return trades
    }
    // Water-fill record budget per symbol on multi-symbol IEX backfill so high-volume names cannot starve peers.
    for ((index, symbol) in symbols.withIndex()) {
      val remaining = config.tradesBackfillMaxRecords - trades.size
      if (remaining <= 0) break
      val symbolsLeft = symbols.size - index
      val perSymbolBudget = maxOf(1, remaining / symbolsLeft)
      trades += fetchBackfillTradesChunk(listOf(symbol), start, requestNow, perSymbolBudget)
    }
    return trades
  }

  private suspend fun fetchBackfillTradesChunk(
    symbols: List<String>,
    start: Instant,
    requestNow: Instant,
    maxRecords: Int,
  ): List<AlpacaTrade> {
    if (symbols.isEmpty() || maxRecords <= 0) return emptyList()
    val url = alpacaTradesBackfillUrl(config)
    val trades = mutableListOf<AlpacaTrade>()
    var pageToken: String? = null
    val pages = mutableSetOf<String>()

    do {
      val remaining = maxRecords - trades.size
      val pageLimit = minOf(ALPACA_TRADES_BACKFILL_LIMIT, remaining)
      val query = alpacaTradesBackfillQuery(config, symbols, requestNow, pageToken, start, limit = pageLimit)
      val response =
        decodeAlpacaTradesResponse(
          rest
            .get(url, priority = RestRequestPriority.BACKFILL) {
              parameter("symbols", query.symbols)
              parameter("start", query.start)
              parameter("end", query.end)
              parameter("limit", query.limit)
              parameter("sort", query.sort)
              query.feed?.let { parameter("feed", it) }
              query.pageToken?.let { parameter("page_token", it) }
            },
          json,
        )

      val pageTrades =
        when (val tradesElement = response.trades) {
          null -> emptyList()
          is JsonArray -> decodeTradesArray(tradesElement, response.symbol)
          is JsonObject ->
            tradesElement.entries.flatMap { (symbol, entry) ->
              val arr = entry as? JsonArray ?: return@flatMap emptyList()
              decodeTradesArray(arr, symbol)
            }
          else -> emptyList()
        }
      if (coreMarketDataFeed.config.sipUniverse != null) {
        require(pageTrades.all { it.symbol in symbols }) { "consolidated SIP trade recovery returned an unrequested symbol" }
      }
      trades += pageTrades.take(remaining)
      pageToken = response.nextPageToken
      require(pageToken == null || pages.add(pageToken)) { "trade recovery response repeats a page token" }
    } while (pageToken != null && trades.size < maxRecords)

    return trades
  }

  private suspend fun fetchBackfillBars(
    symbols: List<String>,
    window: AlpacaBarsBackfillWindow,
  ): List<AlpacaBar> {
    if (symbols.isEmpty()) return emptyList()
    return symbols.chunked(config.subscribeBatchSize).flatMap { chunk ->
      fetchBackfillBarsChunk(chunk, window)
    }
  }

  private suspend fun fetchBackfillBarsChunk(
    symbols: List<String>,
    window: AlpacaBarsBackfillWindow,
  ): List<AlpacaBar> {
    if (symbols.isEmpty()) return emptyList()
    val url = alpacaBarsBackfillUrl(config)
    val bars = mutableListOf<AlpacaBar>()
    var pageToken: String? = null
    val pages = mutableSetOf<String>()

    do {
      val query = alpacaBarsBackfillQuery(config, symbols, window, pageToken)
      val response =
        decodeAlpacaBarsResponse(
          rest
            .get(url, priority = RestRequestPriority.BACKFILL) {
              parameter("symbols", query.symbols)
              parameter("timeframe", query.timeframe)
              parameter("start", query.start)
              parameter("end", query.end)
              parameter("limit", query.limit)
              parameter("sort", query.sort)
              query.feed?.let { parameter("feed", it) }
              query.pageToken?.let { parameter("page_token", it) }
            },
          json,
        )

      val pageBars =
        when (val barsElement = response.bars) {
          null -> error("bar recovery response lacks bars")
          is JsonArray -> decodeBarsArray(barsElement, response.symbol)
          is JsonObject ->
            barsElement.entries.flatMap { (symbol, entry) ->
              val arr = entry as? JsonArray ?: error("bar recovery response has invalid symbol bars")
              decodeBarsArray(arr, symbol)
            }
          else -> error("bar recovery response has invalid bars")
        }
      bars += pageBars
      pageToken = response.nextPageToken
      require(pageToken == null || pages.add(pageToken)) { "bar recovery response repeats a page token" }
    } while (pageToken != null)

    return bars
  }

  private fun decodeBarsArray(
    bars: JsonArray,
    symbolFallback: String?,
  ): List<AlpacaBar> =
    bars.map { barEl ->
      val obj = barEl as? JsonObject ?: error("bar recovery response has an invalid bar")
      val symbol = obj["S"]?.jsonPrimitive?.contentOrNull ?: symbolFallback
      require(!symbol.isNullOrBlank()) { "bar recovery response has an unidentified bar" }

      val withSymbol =
        if (obj.containsKey("S")) {
          obj
        } else {
          JsonObject(obj + ("S" to JsonPrimitive(symbol)))
        }

      json.decodeFromJsonElement(AlpacaBar.serializer(), withSymbol)
    }

  private fun decodeTradesArray(
    trades: JsonArray,
    symbolFallback: String?,
  ): List<AlpacaTrade> {
    return trades.mapNotNull { tradeEl ->
      val obj = tradeEl as? JsonObject ?: return@mapNotNull null
      val symbol = obj["S"]?.jsonPrimitive?.contentOrNull ?: symbolFallback
      if (symbol.isNullOrBlank()) return@mapNotNull null

      val withSymbol =
        if (obj.containsKey("S")) {
          obj
        } else {
          JsonObject(obj + ("S" to JsonPrimitive(symbol)))
        }

      runCatching { json.decodeFromJsonElement(AlpacaTrade.serializer(), withSymbol) }.getOrNull()
    }
  }

  private fun ensureKafkaReady(
    producer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
  ) {
    val topics =
      buildList {
        feed.config.channels.mapNotNullTo(this) { feed.config.topicFor(it) }
        if (feed.config.marketType != AlpacaMarketType.CRYPTO) add(feed.config.topics.status)
        if (feed.config.core && tradeUpdatesEnabled) config.topics.tradeUpdates?.let { add(it) }
      }.distinct()

    val result =
      runCatching {
        topics.forEach { producer.partitionsFor(it) }
      }
    val readyNow = result.isSuccess
    if (!readyNow) {
      val errorClass =
        ReadinessClassifier.classifyKafkaFailure(
          result.exceptionOrNull() ?: Exception("kafka_metadata_unknown"),
          KafkaFailureContext.Metadata,
        )
      metrics.recordKafkaMetadataError(errorClass)
      feed.errorClass.set(errorClass)
      if (feed.config.core) recordKafkaError(errorClass)
    }

    if (readyNow) {
      feed.kafkaFailureCount.set(0)
    }
    setFeedKafkaReady(feed, readyNow)
  }

  internal fun handleCoreMarketDataMessage(
    msg: AlpacaMessage,
    producer: KafkaProducer<String, String>,
  ): String? = handleMessage(msg, producer, coreMarketDataFeed)

  private fun handleMessage(
    msg: AlpacaMessage,
    producer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    trackChannelFreshness: Boolean = true,
    recordSupplementalDelivery: Boolean = false,
  ): String? {
    if (msg is AlpacaCryptoMessage) {
      val event = msg.event
      require(event.symbol in feed.config.symbols) { "unsubscribed crypto pair" }
      val env = cryptoEnvelope(msg, feed.config.feed, Instant.now(), feed.sequence.next(event.symbol))
      val topic = requireNotNull(feed.config.cryptoEventsTopic)
      recordLag(env, feed)
      val serializedSequence = feed.channelFreshness.recordSerializedEvent(env.channel, env.symbol)
      sendKafka(producer, topic, env, env.channel, feed, serializedSequence)
      return env.channel
    }
    var barValues: BarMarketPayload? = null
    when (msg) {
      is AlpacaError -> {
        logger.error { "alpaca error code=${msg.code} msg=${msg.msg}" }
        return null
      }
      is AlpacaUnknownMessage -> {
        logger.warn { "alpaca unknown message type=${msg.type}; dropping" }
        return null
      }
      is AlpacaTrade -> {
        val dedupKey =
          if (feed.config.marketType == AlpacaMarketType.OPTIONS) {
            "${feed.config.feed}:trades:${msg.symbol}:${msg.timestamp}:${msg.price}:${msg.size}:${msg.exchange}:" +
              msg.conditions.orEmpty().joinToString("|")
          } else {
            msg.id?.let { "${feed.config.feed}:trades:id:$it" }
              ?: "${feed.config.feed}:trades:${msg.symbol}:${msg.timestamp}:${msg.price}:${msg.size}:${msg.exchange}:" +
              msg.conditions.orEmpty().joinToString("|")
          }
        if (feed.tradesDedup.isDuplicate(dedupKey)) {
          metrics.recordMarketDataDedup(feed.config.feed, "trades")
          return null
        }
      }
      is AlpacaQuote -> {
        val dedupKey = quoteDedupKey(msg, feed.config.feed)
        if (feed.quotesDedup.isDuplicate(dedupKey)) {
          metrics.recordMarketDataDedup(feed.config.feed, "quotes")
          return null
        }
      }
      is AlpacaBar -> {
        val dedupKey = requireNotNull(barDedupKey(msg, feed.config.feed))
        if (feed.barsDedup.isDuplicate(dedupKey)) {
          metrics.recordMarketDataDedup(feed.config.feed, "bars")
          return null
        }
        barValues = BarMarketPayload.from(msg)
      }
      is AlpacaUpdatedBar -> {
        val dedupKey = requireNotNull(barDedupKey(msg, feed.config.feed))
        if (feed.barsDedup.isDuplicate(dedupKey)) {
          metrics.recordMarketDataDedup(feed.config.feed, "bars")
          return null
        }
        barValues = BarMarketPayload.from(msg)
      }
      else -> {}
    }

    val barSymbol =
      when (msg) {
        is AlpacaBar -> msg.symbol
        is AlpacaUpdatedBar -> msg.symbol
        else -> null
      }
    val liveBarEventAt =
      if (config.enableBarsBackfill && feed === coreMarketDataFeed && barValues != null) {
        alpacaEventTimestamp(msg)?.let(::parseAlpacaEventInstant)
      } else {
        null
      }
    val liveBarIngestTs =
      if (barSymbol != null && liveBarEventAt != null) {
        barRecovery.prepareLiveBarIngestTs(barSymbol, liveBarEventAt, nowMs())
      } else {
        null
      }
    return publishMarketDataEnvelope(
      msg = msg,
      producer = producer,
      feed = feed,
      barValues = barValues,
      trackChannelFreshness = trackChannelFreshness,
      recordSupplementalDelivery = recordSupplementalDelivery,
      ingestTsOverride = liveBarIngestTs,
    )
  }

  private fun publishMarketDataEnvelope(
    msg: AlpacaMessage,
    producer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    barValues: BarMarketPayload?,
    trackChannelFreshness: Boolean,
    recordSupplementalDelivery: Boolean,
    ingestTsOverride: Instant? = null,
  ): String? {
    val env =
      AlpacaMapper
        .toEnvelope(
          msg,
          feed.config.marketType,
          feed.config.feed,
          feed.config.equityFeed,
        ) { key -> feed.sequence.next(key) }
        ?.copy(ingestTs = ingestTsOverride ?: Instant.ofEpochMilli(nowMs()))
        ?: run {
          if (trackChannelFreshness) recordMarketDataEnvelopeDrop(feed, msg)
          return null
        }
    recordLag(env, feed)

    val topic = feed.config.topicFor(env.channel) ?: return null

    val startupTradeIdentity =
      if (config.enableTradesBackfill && feed === coreMarketDataFeed && !coreMarketDataFeed.tradesBackfillDone.get() &&
        msg is AlpacaTrade
      ) {
        TradeIdentity.from(msg)
      } else {
        null
      }
    val serializedSequence =
      if (trackChannelFreshness) feed.channelFreshness.recordSerializedEvent(env.channel, env.symbol) else null
    val supplementalDeliveries = if (recordSupplementalDelivery) supplementalWsFreshness.currentDeliveryMap() else null
    sendKafka(
      producer = producer,
      topic = topic,
      env = env,
      marketDataChannel = env.channel,
      feed = feed,
      serializedSequence = serializedSequence,
      deliveredBarPayload = barValues,
      startupTradeIdentity = startupTradeIdentity,
      trackChannelFreshness = trackChannelFreshness,
      supplementalDeliveries = supplementalDeliveries,
    )
    return env.channel
  }

  private fun sendKafka(
    producer: KafkaProducer<String, String>,
    topic: String,
    env: Envelope<JsonElement>,
    marketDataChannel: String? = null,
    feed: MarketDataFeedRuntimeState? = null,
    serializedSequence: Long? = null,
    deliveredBarPayload: BarMarketPayload? = null,
    startupTradeIdentity: TradeIdentity? = null,
    trackChannelFreshness: Boolean = true,
    supplementalDeliveries: ConcurrentHashMap<Pair<String, String>, Long>? = null,
    onCompletion: ((Exception?) -> Unit)? = null,
  ) {
    val delivery = kafkaDeliveryObservation(env, marketDataChannel)
    // Kafka retains callbacks until delivery completes. Capture only the acknowledgement
    // identity and market payload, never the decoded envelope/payload while the producer is backpressured.
    val barIdentity =
      if (config.enableBarsBackfill && feed === coreMarketDataFeed && deliveredBarPayload != null && env.isFinal) {
        BarIdentity(env.symbol, env.eventTs)
      } else {
        null
      }
    val ingestedAt = env.ingestTs
    val sipUniverse = feed?.config?.sipUniverse
    val payload = sipUniverse?.encodeSipKafkaEnvelope(json, env) ?: json.encodeToString(env)
    val record = ProducerRecord(topic, env.symbol, payload)
    val start = System.nanoTime()
    try {
      producer.send(record) { metadata, exception ->
        val elapsed = Duration.ofNanos(System.nanoTime() - start)
        metrics.recordKafkaLatency(elapsed)
        if (exception != null) {
          metrics.kafkaSendErrors.increment()
          recordKafkaFailure(exception, topic, feed)
        } else {
          if (barIdentity != null && deliveredBarPayload != null) {
            metadata?.barRevision(ingestedAt)?.let { revision ->
              barRecovery.recordDelivered(barIdentity.symbol, barIdentity.eventAt, deliveredBarPayload, revision)
            }
          }
          if (startupTradeIdentity != null && !coreMarketDataFeed.tradesBackfillDone.get()) {
            startupLiveTrades.add(startupTradeIdentity)
          }
          metrics.recordKafkaProduceSuccess(topic)
          if (trackChannelFreshness) {
            feed?.channelFreshness?.recordKafkaSuccess(
              delivery.channel,
              delivery.symbol,
              serializedSequence,
              delivery.eventAt,
            )
          }
          if (supplementalDeliveries != null) {
            delivery.channel?.let { channel ->
              supplementalWsFreshness.recordDelivered(
                deliveryMap = supplementalDeliveries,
                channel = channel,
                symbol = delivery.symbol,
                eventAtMs = delivery.eventAt.toEpochMilli(),
                nowMs = nowMs(),
              )
            }
          }
          recordKafkaSuccess(feed)
        }
        onCompletion?.invoke(exception)
      }
    } catch (e: Exception) {
      val elapsed = Duration.ofNanos(System.nanoTime() - start)
      metrics.recordKafkaLatency(elapsed)
      metrics.kafkaSendErrors.increment()
      recordKafkaFailure(e, topic, feed)
      onCompletion?.invoke(e)
    }
  }

  private fun sendBackfillKafka(
    producer: KafkaProducer<String, String>,
    topic: String,
    env: Envelope<JsonElement>,
    deliveredBarPayload: BarMarketPayload? = null,
    tradeIdentity: TradeIdentity? = null,
    onCompletion: ((Exception?) -> Unit)? = null,
  ) {
    // Keep live readiness isolated from backfill delivery failures while retaining only lightweight ack identity.
    val barIdentity =
      if (config.enableBarsBackfill && deliveredBarPayload != null && env.isFinal) {
        BarIdentity(env.symbol, env.eventTs)
      } else {
        null
      }
    val ingestedAt = env.ingestTs
    val sipUniverse = coreMarketDataFeed.config.sipUniverse
    val payload = sipUniverse?.encodeSipKafkaEnvelope(json, env) ?: json.encodeToString(env)
    val record = ProducerRecord(topic, env.symbol, payload)
    val start = System.nanoTime()
    try {
      producer.send(record) { metadata, exception ->
        val elapsed = Duration.ofNanos(System.nanoTime() - start)
        metrics.recordKafkaLatency(elapsed)
        if (exception != null) {
          val errorClass = ReadinessClassifier.classifyKafkaFailure(exception, KafkaFailureContext.Produce)
          metrics.kafkaSendErrors.increment()
          metrics.recordKafkaProduceError(topic, errorClass)
          logger.warn(exception) { "kafka backfill send failure topic=$topic error_class=${errorClass.id}" }
        } else {
          if (barIdentity != null && deliveredBarPayload != null) {
            metadata?.barRevision(ingestedAt)?.let { revision ->
              barRecovery.recordDelivered(barIdentity.symbol, barIdentity.eventAt, deliveredBarPayload, revision, live = false)
            }
          }
          if (tradeIdentity != null) {
            deliveredBackfillTrades.add(tradeIdentity)
          }
          metrics.recordKafkaProduceSuccess(topic)
        }
        onCompletion?.invoke(exception)
      }
    } catch (e: Exception) {
      if (e is InterruptedException) Thread.currentThread().interrupt()
      val elapsed = Duration.ofNanos(System.nanoTime() - start)
      metrics.recordKafkaLatency(elapsed)
      val errorClass = ReadinessClassifier.classifyKafkaFailure(e, KafkaFailureContext.Produce)
      metrics.kafkaSendErrors.increment()
      metrics.recordKafkaProduceError(topic, errorClass)
      logger.warn(e) { "kafka backfill enqueue failure topic=$topic error_class=${errorClass.id}" }
      onCompletion?.invoke(e)
    }
  }

  private fun RecordMetadata.barRevision(ingestedAt: Instant): BarRevision? =
    if (hasOffset()) BarRevision(ingestedAt, partition(), offset()) else null

  private fun recordLag(
    env: Envelope<*>,
    feed: MarketDataFeedRuntimeState? = null,
  ) {
    val lagMs = Duration.between(env.eventTs, env.ingestTs).toMillis()
    metrics.recordLagMs(lagMs)
    feed?.let { metrics.recordMarketDataLagMs(it.config.feed, env.channel, lagMs) }
  }

  private fun recordMarketDataEnvelopeDrop(
    feed: MarketDataFeedRuntimeState,
    msg: AlpacaMessage,
  ) {
    val observed = observedMarketDataMessage(msg) ?: return
    feed.channelFreshness.recordDeliveryFailure(observed.channel, observed.symbol)
    val reason = marketDataEnvelopeDropReason(msg)
    metrics.recordMarketDataDrop(feed.config.marketType, feed.config.feed, observed.channel, reason)
    if (feed.envelopeDropLogged.compareAndSet(false, true)) {
      logger.warn {
        "alpaca market-data frame dropped before envelope " +
          "market_type=${config.alpacaMarketType.name.lowercase()} feed=${feed.config.feed} channel=${observed.channel} " +
          "reason=$reason timestamp_shape=${timestampShape(alpacaEventTimestamp(msg))}"
      }
    }
  }

  private fun recordKafkaFailure(
    exception: Exception,
    topic: String,
    feed: MarketDataFeedRuntimeState? = null,
  ) {
    val target = feed ?: coreMarketDataFeed
    val errorClass = ReadinessClassifier.classifyKafkaFailure(exception, KafkaFailureContext.Produce)
    metrics.recordKafkaProduceError(topic, errorClass)
    target.errorClass.set(errorClass)
    if (target.config.core) recordKafkaError(errorClass)
    val failures = target.kafkaFailureCount.incrementAndGet()
    if (failures == 1) {
      logger.warn(exception) { "kafka send failure detected; count=$failures error_class=${errorClass.id}" }
    }
    if (failures >= 3) {
      if (failures == 3) {
        logger.warn(exception) { "kafka send failures reached $failures; marking not-ready error_class=${errorClass.id}" }
      }
      setFeedKafkaReady(target, false)
    }
  }

  private fun recordKafkaSuccess(feed: MarketDataFeedRuntimeState? = null) {
    val target = feed ?: coreMarketDataFeed
    target.kafkaFailureCount.set(0)
    target.errorClass.compareAndSet(ReadinessErrorClass.KafkaMetadata, null)
    target.errorClass.compareAndSet(ReadinessErrorClass.KafkaProduce, null)
    target.errorClass.compareAndSet(ReadinessErrorClass.KafkaAuth, null)
    if (!target.kafkaReady.get()) {
      setFeedKafkaReady(target, true)
      return
    }
    if (target.config.core) refreshReadinessFromMarketDataChannels()
  }

  private fun setFeedKafkaReady(
    feed: MarketDataFeedRuntimeState,
    value: Boolean,
  ) {
    feed.kafkaReady.set(value)
    if (feed.config.core) {
      setKafkaReady(value)
    } else if (feed.config.marketType == AlpacaMarketType.CRYPTO) {
      refreshReadinessFromMarketDataChannels()
    }
  }

  private fun setKafkaReady(value: Boolean) {
    if (value) {
      kafkaErrorClass.set(null)
    }
    kafkaReady.set(value)
    coreMarketDataFeed.kafkaReady.set(value)
    markReady(value && wsReady.get() && tradeUpdatesGate() && marketDataChannelsGate())
  }

  private fun setFeedWsReady(
    feed: MarketDataFeedRuntimeState,
    value: Boolean,
  ) {
    val previous = feed.websocketReady.getAndSet(value)
    if (value) feed.errorClass.set(null)
    if (value && !previous) metrics.recordMarketDataWsConnectSuccess(feed.config.feed)
    if (!feed.config.core) {
      if (feed.config.marketType == AlpacaMarketType.CRYPTO) {
        refreshReadinessFromMarketDataChannels()
      }
      return
    }
    setWsReady(value)
  }

  private fun setWsReady(value: Boolean) {
    val previous = wsReady.getAndSet(value)
    if (value) {
      alpacaErrorClass.set(null)
    }
    if (value && !previous) {
      metrics.wsConnectSuccess.increment()
    }
    markReady(value && kafkaReady.get() && tradeUpdatesGate() && marketDataChannelsGate())
  }

  private fun recordMarketDataAuthSuccess(feed: MarketDataFeedRuntimeState) {
    feed.websocketStatus.updateAndGet {
      it.copy(authOk = true, latestAuthSuccessAtMs = nowMs(), errorClass = null)
    }
  }

  private fun recordMarketDataWsDisconnected(
    feed: MarketDataFeedRuntimeState,
    errorClass: ReadinessErrorClass? = null,
  ) {
    setFeedWsReady(feed, false)
    feed.channelFreshness.clearSubscription()
    feed.websocketStatus.updateAndGet {
      it.copy(
        authOk = false,
        subscriptionOk = false,
        latestSubscriptionAckAtMs = null,
        subscribedSymbolCount = 0,
        subscribedSymbols = emptyList(),
        subscribedSymbolsByChannel = emptyMap(),
        missingSubscriptionSymbolsByChannel = emptyMap(),
        errorClass = errorClass?.id ?: it.errorClass,
      )
    }
  }

  private fun setTradeUpdatesReady(value: Boolean) {
    if (value) {
      tradeUpdatesErrorClass.set(null)
    }
    tradeUpdatesReady.set(value)
    markReady(wsReady.get() && kafkaReady.get() && tradeUpdatesGate() && marketDataChannelsGate())
  }

  private fun tradeUpdatesGate(): Boolean = if (tradeUpdatesEnabled) tradeUpdatesReady.get() else true

  private fun marketDataChannelsGate(): Boolean =
    marketDataChannelSnapshot().all { it.ready } &&
      marketDataFeeds.filter { !it.config.core && it.config.marketType == AlpacaMarketType.CRYPTO }.all { it.readiness().ready }

  private fun marketDataChannelSnapshot(): List<MarketDataChannelReadiness> {
    val snapshot = coreMarketDataFeed.channelFreshness.snapshot()
    metrics.setMarketDataChannelReadiness(coreMarketDataFeed.config.feed, snapshot)
    return snapshot
  }

  private fun refreshReadinessFromMarketDataChannels() {
    val marketDataReady = marketDataChannelsGate()
    if (!marketDataReady) {
      readinessErrorClass.set(ReadinessErrorClass.MarketDataChannelStarvation)
    } else if (readinessErrorClass.get() == ReadinessErrorClass.MarketDataChannelStarvation) {
      readinessErrorClass.set(null)
    }
    markReady(wsReady.get() && kafkaReady.get() && tradeUpdatesGate() && marketDataReady)
  }

  private fun markReady(value: Boolean) {
    val previous = ready.getAndSet(value)
    metrics.setReady(value)
    val gates = currentReadinessGates()
    metrics.setReadinessGates(gates)
    if (value) {
      notReadyLivenessGate.recordReadiness(ready = true)
      notReadyLivenessLogged.set(false)
      readinessErrorClass.set(null)
      reportedNotReadyClass.set(null)
      metrics.setReadinessErrorClass(null)
      return
    }

    val errorClass = currentReadinessErrorClass(value, gates) ?: ReadinessErrorClass.Unknown
    if (gates.alpacaWs && gates.kafka && gates.tradeUpdates && !gates.marketDataChannels) {
      readinessErrorClass.set(errorClass)
    }
    notReadyLivenessGate.recordReadiness(
      ready = false,
      livenessFailureEligible = errorClass.shouldEscalateToLivenessFailure(),
    )
    metrics.setReadinessErrorClass(errorClass)
    if (previous) {
      logger.warn {
        "readiness changed to not_ready error_class=${errorClass.id} " +
          "gates=alpaca_ws:${gates.alpacaWs} kafka:${gates.kafka} " +
          "trade_updates:${gates.tradeUpdates} market_data_channels:${gates.marketDataChannels}"
      }
      reportedNotReadyClass.set(errorClass)
      metrics.recordReadinessError(errorClass)
    } else {
      val lastReported = reportedNotReadyClass.getAndSet(errorClass)
      if (lastReported != errorClass) {
        metrics.recordReadinessError(errorClass)
      }
    }
  }

  private fun recordReadinessError(errorClass: ReadinessErrorClass) {
    readinessErrorClass.set(errorClass)
    if (!ready.get()) {
      val currentError = currentReadinessErrorClass(ready.get(), currentReadinessGates()) ?: errorClass
      metrics.setReadinessErrorClass(currentError)
      val lastReported = reportedNotReadyClass.getAndSet(currentError)
      if (lastReported != currentError) {
        metrics.recordReadinessError(currentError)
      }
    }
  }

  private fun recordFeedError(
    feed: MarketDataFeedRuntimeState,
    errorClass: ReadinessErrorClass,
  ) {
    feed.errorClass.set(errorClass)
    if (feed.config.core) {
      alpacaErrorClass.set(errorClass)
      recordReadinessError(errorClass)
    }
  }

  private fun recordTradeUpdatesError(errorClass: ReadinessErrorClass) {
    tradeUpdatesErrorClass.set(errorClass)
    recordReadinessError(errorClass)
  }

  private fun recordKafkaError(errorClass: ReadinessErrorClass) {
    kafkaErrorClass.set(errorClass)
    recordReadinessError(errorClass)
  }

  private fun currentReadinessGates(): ReadinessGates =
    ReadinessGates(
      alpacaWs = wsReady.get(),
      kafka = kafkaReady.get(),
      tradeUpdates = tradeUpdatesGate(),
      marketDataChannels = marketDataChannelsGate(),
    )

  private fun currentReadinessErrorClass(
    readyNow: Boolean,
    gates: ReadinessGates,
  ): ReadinessErrorClass? =
    ReadinessClassifier.readinessErrorClassForGates(
      ready = readyNow,
      gates = gates,
      alpacaErrorClass = alpacaErrorClass.get(),
      kafkaErrorClass = kafkaErrorClass.get(),
      tradeUpdatesErrorClass = tradeUpdatesErrorClass.get(),
      fallbackErrorClass = readinessErrorClass.get(),
      marketDataChannelErrorClass = ReadinessErrorClass.MarketDataChannelStarvation,
    )

  private suspend fun DefaultClientWebSocketSession.sendSerialized(payload: JsonObject) {
    val text = json.encodeToString(payload)
    if (config.alpacaMarketType == AlpacaMarketType.OPTIONS) {
      val jsonTree = jsonObjectMapper.readTree(text)
      send(Frame.Binary(true, msgPackMapper.writeValueAsBytes(jsonTree)))
    } else {
      send(Frame.Text(text))
    }
  }

  private fun decodeMarketDataFrame(frame: Frame): JsonElement? {
    try {
      when (frame) {
        is Frame.Text -> return parseMarketDataJson(frame.readText())
        is Frame.Binary -> {
          val bytes = frame.readBytes()
          if (config.alpacaMarketType == AlpacaMarketType.OPTIONS) {
            return jsonElementFromJacksonNode(msgPackMapper.readTree(bytes))
          }
          return parseMarketDataJson(bytes.decodeToString())
        }
        else -> return null
      }
    } catch (e: Exception) {
      logger.warn(e) { "failed to decode alpaca frame; dropping" }
      return null
    }
  }

  private fun parseMarketDataJson(text: String): JsonElement? =
    try {
      json.parseToJsonElement(text)
    } catch (e: SerializationException) {
      logger.warn(e) { "failed to parse alpaca frame as JSON; dropping" }
      null
    }

  private fun extractSymbols(element: JsonElement?): List<String> =
    when (element) {
      is JsonArray ->
        element.mapNotNull { entry ->
          when (entry) {
            is JsonPrimitive -> entry.contentOrNull
            is JsonObject ->
              entry["contract_symbol"]?.jsonPrimitive?.contentOrNull
                ?: entry["symbol"]?.jsonPrimitive?.contentOrNull
            else -> null
          }
        }
      else -> emptyList()
    }

  private fun optionsStatusForCode(code: Int?): String =
    when (code) {
      405, 406, 410, 412, 413 -> "blocked"
      else -> "degraded"
    }

  private fun publishObservationStatus(
    producer: KafkaProducer<String, String>,
    feed: MarketDataFeedRuntimeState,
    status: String,
    errorClass: ReadinessErrorClass? = null,
    detail: String? = null,
  ) {
    if (feed.config.core || feed.config.marketType == AlpacaMarketType.CRYPTO) return
    val now = Instant.ofEpochMilli(nowMs())
    val websocket = feed.websocketStatus.get()
    val payload: JsonElement =
      buildJsonObject {
        put("component", "market_data_observation")
        put("provider", "alpaca")
        put("feed", feed.config.feed)
        put("status", status)
        put("auth_ok", websocket.authOk)
        put("subscription_ok", websocket.subscriptionOk)
        put("kafka_ready", feed.kafkaReady.get())
        put("error_class", errorClass?.id?.let(::JsonPrimitive) ?: JsonNull)
        put("detail", detail?.let(::JsonPrimitive) ?: JsonNull)
        put("schema_version", 1)
      }
    val envelope =
      Envelope(
        ingestTs = now,
        eventTs = now,
        feed = feed.config.feed,
        channel = "status",
        symbol = feed.config.feed,
        seq = feed.sequence.next("status:${feed.config.feed}"),
        payload = payload,
        provider = "alpaca",
        marketSession = classifyMarketSession(now).id,
        isFinal = true,
        source = "ws",
        version = 2,
      )
    sendKafka(producer, feed.config.topics.status, envelope, feed = feed)
  }

  private fun publishOptionsWsStatus(
    producer: KafkaProducer<String, String>,
    seq: SeqTracker,
    subscribedCount: Int,
    statusValue: String,
    errorCode: String? = null,
    errorDetail: String? = null,
    authOk: Boolean? = null,
    subscriptionOk: Boolean? = null,
    eventStarved: Boolean? = null,
    lastEventTs: Instant? = null,
  ) {
    if (config.alpacaMarketType != AlpacaMarketType.OPTIONS) return
    val now = Instant.now()
    if (statusValue == "ok") {
      optionsWsLastSuccessTs.set(now)
    }
    val payload: JsonElement =
      buildJsonObject {
        put("component", "ws")
        put("status", statusValue)
        put("session_state", currentSessionState(now))
        put("watermark_lag_ms", JsonNull)
        put("active_contracts", subscribedCount)
        put("hot_contracts", subscribedCount)
        put("rest_backlog", JsonNull)
        put("auth_ok", authOk?.let(::JsonPrimitive) ?: JsonNull)
        put("subscription_ok", subscriptionOk?.let(::JsonPrimitive) ?: JsonNull)
        put("event_starved", eventStarved?.let(::JsonPrimitive) ?: JsonNull)
        put("last_event_ts", lastEventTs?.toString()?.let(::JsonPrimitive) ?: JsonNull)
        put("error_code", errorCode?.let(::JsonPrimitive) ?: JsonNull)
        put("error_detail", errorDetail?.let(::JsonPrimitive) ?: JsonNull)
        put("last_success_ts", optionsWsLastSuccessTs.get()?.toString()?.let(::JsonPrimitive) ?: JsonNull)
        put("heartbeat", true)
        put("schema_version", 1)
      }
    val env =
      Envelope(
        ingestTs = now,
        eventTs = now,
        feed = config.alpacaFeed,
        channel = "status",
        symbol = "ws",
        seq = seq.next("ws"),
        payload = payload,
        isFinal = true,
        source = "ws",
      )
    sendKafka(producer, config.topics.status, env)
  }

  private fun currentSessionState(now: Instant): String {
    val marketNow = now.atZone(marketSessionZoneId)
    if (marketNow.toLocalDate() in config.optionsMarketHolidays) return "holiday"
    if (marketNow.dayOfWeek.value >= 6) return "weekend"
    val minuteOfDay = (marketNow.hour * 60) + marketNow.minute
    return when {
      minuteOfDay in (4 * 60) until (9 * 60 + 30) -> "pre"
      minuteOfDay in (9 * 60 + 30) until (16 * 60) -> "regular"
      minuteOfDay in (16 * 60) until (20 * 60) -> "post"
      else -> "closed"
    }
  }
}

internal fun optionsEventStarved(
  now: Instant,
  lastEventAt: Instant?,
  subscribedSince: Instant?,
  subscribedCount: Int,
  marketType: AlpacaMarketType,
  marketHolidays: Set<LocalDate> = emptySet(),
  grace: Duration = Duration.ofSeconds(90),
): Boolean {
  if (marketType != AlpacaMarketType.OPTIONS || subscribedCount <= 0 || !isRegularMarketSession(now, marketHolidays)) {
    return false
  }

  val lastHealthyEvent = lastEventAt ?: subscribedSince ?: return false
  return Duration.between(lastHealthyEvent, now) >= grace
}

internal fun marketDataSessionReady(
  authOk: Boolean,
  subscribedOk: Boolean,
  eventStarved: Boolean,
): Boolean = authOk && subscribedOk && !eventStarved

internal data class ObservedMarketDataMessage(
  val channel: String,
  val symbol: String,
) {
  val isQuoteOrTrade: Boolean
    get() = channel == "trade" || channel == "trades" || channel == "quote" || channel == "quotes"
}

internal fun observedMarketDataMessage(message: AlpacaMessage): ObservedMarketDataMessage? =
  when (message) {
    is AlpacaCryptoMessage -> ObservedMarketDataMessage(message.event.channel.subscription, message.event.symbol)
    is AlpacaTrade -> ObservedMarketDataMessage("trade", message.symbol)
    is AlpacaQuote -> ObservedMarketDataMessage("quote", message.symbol)
    is AlpacaBar -> ObservedMarketDataMessage("bars", message.symbol)
    is AlpacaUpdatedBar -> ObservedMarketDataMessage("updatedBars", message.symbol)
    else -> null
  }

internal fun jsonElementFromJacksonNode(node: JsonNode): JsonElement =
  when {
    node.isObject -> {
      buildJsonObject {
        val fields = node.fields()
        while (fields.hasNext()) {
          val entry = fields.next()
          put(entry.key, jsonElementFromJacksonNode(entry.value))
        }
      }
    }
    node.isArray -> {
      buildJsonArray {
        val elements = node.elements()
        while (elements.hasNext()) {
          add(jsonElementFromJacksonNode(elements.next()))
        }
      }
    }
    node.isTextual -> JsonPrimitive(node.textValue())
    node.isNumber -> JsonPrimitive(node.numberValue())
    node.isBoolean -> JsonPrimitive(node.booleanValue())
    node.isNull || node.isMissingNode -> JsonNull
    node is POJONode -> jsonElementFromPojo(node.pojo)
    node.isBinary -> JsonPrimitive(node.asText())
    else -> JsonPrimitive(node.asText())
  }

private fun jsonElementFromPojo(pojo: Any?): JsonElement =
  when (pojo) {
    null -> JsonNull
    is Instant -> JsonPrimitive(pojo.toString())
    is MessagePackExtensionType -> messagePackTimestampInstant(pojo)?.toString()?.let(::JsonPrimitive) ?: JsonPrimitive(pojo.toString())
    else -> JsonPrimitive(pojo.toString())
  }

private fun messagePackTimestampInstant(extension: MessagePackExtensionType): Instant? {
  if (extension.type != TimestampExtensionModule.EXT_TYPE) return null
  val data = extension.data
  return runCatching {
    when (data.size) {
      4 -> Instant.ofEpochSecond(ByteBuffer.wrap(data).int.toLong() and MESSAGE_PACK_TIMESTAMP_32_UNSIGNED_MASK)
      8 -> {
        val packed = ByteBuffer.wrap(data).long
        val nanos = packed ushr MESSAGE_PACK_TIMESTAMP_64_NANO_SHIFT
        val seconds = packed and MESSAGE_PACK_TIMESTAMP_64_SECONDS_MASK
        Instant.ofEpochSecond(seconds, nanos)
      }
      12 -> {
        val buffer = ByteBuffer.wrap(data)
        val nanos = buffer.int.toLong() and MESSAGE_PACK_TIMESTAMP_32_UNSIGNED_MASK
        val seconds = buffer.long
        Instant.ofEpochSecond(seconds, nanos)
      }
      else -> null
    }
  }.getOrNull()
}

internal fun marketDataEnvelopeDropReason(message: AlpacaMessage): String {
  val timestamp = alpacaEventTimestamp(message) ?: return "unsupported_message"
  return if (parseAlpacaEventInstant(timestamp) == null) {
    "invalid_event_ts"
  } else {
    "envelope_mapping_failed"
  }
}

internal fun alpacaEventTimestamp(message: AlpacaMessage): String? =
  when (message) {
    is AlpacaCryptoMessage -> message.event.eventTs.toString()
    is AlpacaTrade -> message.timestamp
    is AlpacaQuote -> message.timestamp
    is AlpacaBar -> message.timestamp
    is AlpacaUpdatedBar -> message.timestamp
    is AlpacaStatus -> message.timestamp
    else -> null
  }

private fun timestampShape(timestamp: String?): String {
  val value = timestamp?.trim()?.takeIf { it.isNotEmpty() } ?: return "missing"
  return listOf(
    "len=${value.length}",
    "has_t=${value.contains('T')}",
    "has_space=${value.contains(' ')}",
    "has_z=${value.endsWith('Z')}",
    "has_dot=${value.contains('.')}",
    "has_offset=${Regex("[+-]\\d{2}:?\\d{2}$").containsMatchIn(value)}",
    "numeric=${value.all { it.isDigit() || it == '.' }}",
  ).joinToString(",")
}

internal fun isRegularMarketSession(
  now: Instant,
  marketHolidays: Set<LocalDate> = emptySet(),
): Boolean {
  val marketNow = now.atZone(marketSessionZoneId)
  if (marketNow.toLocalDate() in marketHolidays) return false
  if (marketNow.dayOfWeek.value >= 6) return false
  val minuteOfDay = (marketNow.hour * 60) + marketNow.minute
  return minuteOfDay in (9 * 60 + 30) until (16 * 60)
}

fun main() =
  runBlocking {
    try {
      observeJvmMetrics(Metrics.registry).use { jvmMetrics ->
        val cfg = ForwarderConfig.fromEnv()
        val app = ForwarderApp(cfg)
        val health = HealthServer(app, cfg)
        health.start()
        val job = app.start()
        Runtime.getRuntime().addShutdownHook(
          Thread {
            jvmMetrics.close()
            health.stop()
            app.stop()
          },
        )
        job.join()
      }
    } catch (e: Exception) {
      logger.error(e) { "forwarder failed to start" }
      exitProcess(1)
    }
  }
