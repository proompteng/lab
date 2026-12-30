package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import io.ktor.client.plugins.ResponseException
import io.ktor.client.request.parameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

data class LatestMarketDataConfig(
  val symbols: List<String>,
  val pollIntervalMs: Long,
  val maximumAgeMs: Long,
  val barSymbols: List<String> = emptyList(),
  val quoteSymbols: List<String> = symbols,
  val tradeSymbols: List<String> = symbols,
)

internal enum class LatestMarketDataChannel(
  val id: String,
  val type: String,
) {
  Quotes("quotes", "q"),
  Trades("trades", "t"),
  Bars("bars", "b"),
}

@Serializable
data class LatestMarketDataCoverage(
  val symbols: List<String>,
  val maximumAgeMs: Long,
  val acknowledgedEventAtMs: Map<String, Map<String, Long>>,
  val unavailableSymbols: Map<String, List<String>>,
  val lastAttemptAtMs: Long?,
  val errors: Map<String, String>,
  val barSymbols: List<String> = emptyList(),
  val quoteSymbols: List<String> = symbols,
  val tradeSymbols: List<String> = symbols,
)

private val latestMarketDataJson = Json { ignoreUnknownKeys = true }
private val utcInstantRegex = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?Z$")

internal fun latestPollDelayMs(
  pollIntervalMs: Long,
  startedAtMs: Long,
  completedAtMs: Long,
): Long {
  val elapsedMs = (completedAtMs - startedAtMs).coerceAtLeast(0L)
  return (pollIntervalMs - elapsedMs).coerceAtLeast(0L)
}

internal data class IexQuoteComparison(
  val checkedAtMs: Long,
  val expiresAtMs: Long,
  val times: Map<String, Instant>,
  val requestedAtMs: Long = checkedAtMs,
  val subscriptionEpoch: Long? = null,
)

internal data class LatestMarketDataResponse(
  val messages: List<AlpacaMessage>,
  val quoteComparison: IexQuoteComparison?,
)

internal fun decodeLatestMarketData(
  body: String,
  channel: LatestMarketDataChannel,
  symbols: Set<String>,
  observedAt: Instant,
  maximumAgeMs: Long,
  checkSymbols: Set<String> = emptySet(),
  checkRequestedAtMs: Long = observedAt.toEpochMilli(),
  checkSubscriptionEpoch: Long? = null,
): LatestMarketDataResponse {
  val root = latestMarketDataJson.parseToJsonElement(body) as? JsonObject ?: error("latest response must be an object")
  val values = root[channel.id] as? JsonObject ?: error("latest response lacks ${channel.id}")
  require(values.keys.all { it in symbols || it in checkSymbols }) { "latest response contains an unrequested symbol" }
  // Diagnostic symbols are never mapped to envelopes, even if IEX returns a brand-new quote.
  val comparison =
    if (checkSymbols.isEmpty()) {
      null
    } else {
      require(channel == LatestMarketDataChannel.Quotes && checkSymbols.none { it in symbols })
      compareIexQuotes(values, checkSymbols, observedAt, maximumAgeMs, checkRequestedAtMs, checkSubscriptionEpoch)
    }
  val messages = decodeLatestSamples(values, channel, symbols, observedAt, maximumAgeMs)
  return LatestMarketDataResponse(messages, comparison)
}

private fun compareIexQuotes(
  values: JsonObject,
  symbols: Set<String>,
  observedAt: Instant,
  maximumAgeMs: Long,
  requestedAtMs: Long,
  subscriptionEpoch: Long?,
): IexQuoteComparison? {
  val observedAtMs = observedAt.toEpochMilli()
  if (requestedAtMs > observedAtMs) return null
  val times =
    symbols.associateWith { symbol ->
      val quote = values[symbol] as? JsonObject ?: return null
      if (quote["S"] != null && quote["S"] != JsonPrimitive(symbol)) return null
      if (quote["T"] != null && quote["T"] != JsonPrimitive("q")) return null
      val normalized = JsonObject(quote + ("S" to JsonPrimitive(symbol)))
      val sample =
        try {
          latestMarketDataJson.decodeFromJsonElement(AlpacaQuote.serializer(), normalized)
        } catch (_: IllegalArgumentException) {
          return null
        }
      if (!utcInstantRegex.matches(sample.timestamp) || !sample.validQuoteValues()) return null
      parseAlpacaEventInstant(sample.timestamp)?.takeUnless { it.isAfter(observedAt) } ?: return null
    }
  return IexQuoteComparison(observedAtMs, requestedAtMs + maximumAgeMs, times, requestedAtMs, subscriptionEpoch)
}

private fun AlpacaQuote.validQuoteValues(): Boolean = listOf(bidPrice, askPrice, bidSize, askSize).all { it.isFinite() && it >= 0 }

private fun decodeLatestSamples(
  values: JsonObject,
  channel: LatestMarketDataChannel,
  symbols: Set<String>,
  observedAt: Instant,
  maximumAgeMs: Long,
): List<AlpacaMessage> {
  return values.mapNotNull { (symbol, value) ->
    if (symbol !in symbols) return@mapNotNull null
    val payload = value as? JsonObject ?: error("latest response has an invalid observation")
    require(payload["S"] == null || payload["S"] == JsonPrimitive(symbol)) { "latest response symbol mismatch" }
    require(payload["T"] == null || payload["T"] == JsonPrimitive(channel.type)) { "latest response channel mismatch" }
    val normalized = JsonObject(payload + mapOf("S" to JsonPrimitive(symbol), "T" to JsonPrimitive(channel.type)))
    val message: AlpacaMessage
    val timestamp: String
    when (channel) {
      LatestMarketDataChannel.Quotes -> {
        val quote = latestMarketDataJson.decodeFromJsonElement(AlpacaQuote.serializer(), normalized)
        require(quote.validQuoteValues()) {
          "latest response has invalid quote prices or sizes"
        }
        message = quote
        timestamp = quote.timestamp
      }
      LatestMarketDataChannel.Trades -> {
        val trade = latestMarketDataJson.decodeFromJsonElement(AlpacaTrade.serializer(), normalized)
        require(trade.price.isFinite() && trade.price > 0 && trade.size.isFinite() && trade.size > 0) {
          "latest response has an invalid trade"
        }
        message = trade
        timestamp = trade.timestamp
      }
      LatestMarketDataChannel.Bars -> {
        val bar = latestMarketDataJson.decodeFromJsonElement(AlpacaBar.serializer(), normalized)
        require(
          listOf(bar.open, bar.high, bar.low, bar.close).all { it.isFinite() && it > 0 } &&
            bar.volume.isFinite() && bar.volume >= 0 && bar.low <= minOf(bar.open, bar.close) &&
            bar.high >= maxOf(bar.open, bar.close) && bar.low <= bar.high &&
            (bar.vwap == null || bar.vwap.isFinite() && bar.vwap > 0) &&
            (bar.tradeCount == null || bar.tradeCount >= 0),
        ) { "latest response has an invalid completed minute bar" }
        message = bar
        timestamp = bar.timestamp
      }
    }
    require(utcInstantRegex.matches(timestamp)) {
      "latest timestamp must be a UTC instant"
    }
    val eventAt = Instant.parse(timestamp)
    if (channel == LatestMarketDataChannel.Bars) {
      require(eventAt.nano == 0 && eventAt.epochSecond % 60 == 0L) { "latest bar must have an exact minute start" }
    }
    val availableAt = if (channel == LatestMarketDataChannel.Bars) eventAt.plusSeconds(60) else eventAt
    if (availableAt.isAfter(observedAt) ||
      Duration.between(availableAt, observedAt) > Duration.ofMillis(maximumAgeMs)
    ) {
      return@mapNotNull null
    }
    if (message is AlpacaQuote) {
      require((message.bidPrice > 0 || message.bidSize == 0.0) && (message.askPrice > 0 || message.askSize == 0.0)) {
        "latest response has a zero quote price with non-zero size"
      }
      require(message.bidPrice == 0.0 || message.askPrice == 0.0 || message.bidPrice <= message.askPrice) {
        "latest response has a crossed quote"
      }
    }
    message
  }
}

internal class LatestMarketDataPoller(
  private val config: LatestMarketDataConfig,
  private val baseUrl: String,
  private val rest: AlpacaRestClient,
  private val nowMs: () -> Long,
  private val liveWebsocketEventAtMsByChannel: () -> Map<String, Map<String, Long>>,
) {
  constructor(
    config: LatestMarketDataConfig,
    baseUrl: String,
    rest: AlpacaRestClient,
    nowMs: () -> Long,
  ) : this(config, baseUrl, rest, nowMs, { emptyMap() })

  private val acknowledged = ConcurrentHashMap<Pair<String, String>, Envelope<JsonElement>>()

  private fun symbols(channel: LatestMarketDataChannel): List<String> =
    when (channel) {
      LatestMarketDataChannel.Quotes -> config.quoteSymbols
      LatestMarketDataChannel.Trades -> config.tradeSymbols
      LatestMarketDataChannel.Bars -> config.barSymbols
    }

  private val channels = LatestMarketDataChannel.entries.filter { symbols(it).isNotEmpty() }

  private fun isFreshEventAt(
    channel: LatestMarketDataChannel,
    eventAt: Long?,
    now: Long,
  ): Boolean {
    val availableAt = eventAt?.let { if (channel == LatestMarketDataChannel.Bars) it + 60_000 else it }
    return availableAt != null && now >= availableAt && now - availableAt <= config.maximumAgeMs
  }

  private fun freshWebsocketSymbols(
    channel: LatestMarketDataChannel,
    now: Long,
  ): Set<String> =
    liveWebsocketEventAtMsByChannel()[channel.id]
      .orEmpty()
      .filterValues { eventAt -> isFreshEventAt(channel, eventAt, now) }
      .keys

  private val status =
    AtomicReference(
      LatestMarketDataCoverage(
        symbols = config.symbols,
        maximumAgeMs = config.maximumAgeMs,
        acknowledgedEventAtMs = emptyMap(),
        unavailableSymbols = emptyMap(),
        lastAttemptAtMs = null,
        errors = emptyMap(),
        barSymbols = config.barSymbols,
        quoteSymbols = config.quoteSymbols,
        tradeSymbols = config.tradeSymbols,
      ),
    )

  fun coverage(): LatestMarketDataCoverage {
    val snapshot = status.get()
    val now = nowMs()
    val wsEvents = liveWebsocketEventAtMsByChannel()
    return snapshot.copy(
      unavailableSymbols =
        channels.associate { channel ->
          val wsEventsOnChannel = wsEvents[channel.id].orEmpty()
          val restEventsOnChannel = snapshot.acknowledgedEventAtMs[channel.id].orEmpty()
          channel.id to
            symbols(channel).filter { symbol ->
              !isFreshEventAt(channel, wsEventsOnChannel[symbol], now) &&
                !isFreshEventAt(channel, restEventsOnChannel[symbol], now)
            }
        },
    )
  }

  suspend fun poll(
    sequence: (String) -> Long,
    publish: suspend (Envelope<JsonElement>) -> Unit,
  ) = pollBatch(sequence) { envelopes, onAcknowledged ->
    for (envelope in envelopes) {
      publish(envelope)
      onAcknowledged(envelope)
    }
  }

  suspend fun pollBatch(
    sequence: (String) -> Long,
    channelFreshness: MarketDataChannelFreshnessTracker? = null,
    publishBatch: suspend (List<Envelope<JsonElement>>, (Envelope<JsonElement>) -> Unit) -> Unit,
  ) {
    val errors = ConcurrentHashMap<String, String>()
    coroutineScope {
      channels
        .map { channel ->
          async {
            val coveredBeforePoll = freshWebsocketSymbols(channel, nowMs())
            val samples = symbols(channel).filterNot { it in coveredBeforePoll }.toSet()
            val checkRequest =
              if (channel == LatestMarketDataChannel.Quotes) {
                channelFreshness
                  ?.iexQuoteCheckRequest(config.maximumAgeMs)
                  ?.takeIf { samples.size + it.symbols.size <= 100 }
              } else {
                null
              }
            val checks = checkRequest?.symbols.orEmpty()
            if (samples.isEmpty() && checks.isEmpty()) return@async
            var comparison: IexQuoteComparison? = null
            try {
              val completed =
                withTimeoutOrNull(5_000) {
                  val body =
                    rest.get("${baseUrl.trimEnd('/')}/v2/stocks/${channel.id}/latest") {
                      parameter("feed", "iex")
                      parameter("symbols", (samples + checks).joinToString(","))
                    }
                  val observedAt = Instant.ofEpochMilli(nowMs())
                  val (messages, checked) =
                    decodeLatestMarketData(
                      body,
                      channel,
                      samples,
                      observedAt,
                      config.maximumAgeMs,
                      checks,
                      checkRequestedAtMs = checkRequest?.requestedAtMs ?: observedAt.toEpochMilli(),
                      checkSubscriptionEpoch = checkRequest?.subscriptionEpoch,
                    )
                  val coveredAfterPoll = freshWebsocketSymbols(channel, nowMs())
                  val pending =
                    messages.mapNotNull { message ->
                      val envelope =
                        requireNotNull(AlpacaMapper.toEnvelope(message, AlpacaMarketType.EQUITY, "iex", EquityFeed.Iex, sequence))
                          .copy(ingestTs = observedAt, source = LATEST_REST_SOURCE)
                      if (envelope.symbol in coveredAfterPoll) return@mapNotNull null
                      val key = channel.id to envelope.symbol
                      val previous = acknowledged[key]
                      if (previous != null && (envelope.eventTs.isBefore(previous.eventTs) || envelope.payload == previous.payload)) {
                        null
                      } else {
                        envelope
                      }
                    }
                  if (pending.isNotEmpty()) {
                    publishBatch(pending) { envelope ->
                      acknowledged[channel.id to envelope.symbol] = envelope
                    }
                  }
                  comparison = checked
                  true
                }
              if (completed == null) errors[channel.id] = "timeout"
            } catch (error: CancellationException) {
              throw error
            } catch (error: ResponseException) {
              errors[channel.id] = "http_${error.response.status.value}"
            } catch (error: Exception) {
              errors[channel.id] = error.javaClass.simpleName
            } finally {
              if (channel == LatestMarketDataChannel.Quotes) {
                channelFreshness?.recordQuoteCheck(comparison, checkRequest?.subscriptionEpoch)
              }
            }
          }
        }.awaitAll()
    }
    status.set(
      LatestMarketDataCoverage(
        symbols = config.symbols,
        maximumAgeMs = config.maximumAgeMs,
        acknowledgedEventAtMs =
          acknowledged.entries.groupBy { it.key.first }.mapValues { (_, rows) ->
            rows.associate {
              it.key.second to
                it.value.eventTs.toEpochMilli()
            }
          },
        unavailableSymbols = emptyMap(),
        lastAttemptAtMs = nowMs(),
        errors = errors.toMap(),
        barSymbols = config.barSymbols,
        quoteSymbols = config.quoteSymbols,
        tradeSymbols = config.tradeSymbols,
      ),
    )
  }
}
